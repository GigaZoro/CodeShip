import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import { ChildProcessSpawner } from "effect/process";

import {
  type VcsError,
  type VcsProcessErrorContext,
  VcsProcessExitError,
  type VcsProcessExitFailureKind,
  VcsProcessMissingExitCodeError,
  VcsProcessOutputLimitError,
  VcsProcessOutputReadError,
  VcsProcessSpawnError,
  VcsProcessStdinWriteError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { retryWhileOsBusy } from "@t3tools/shared/osWait";
import type { SourceControlProcessInput } from "@t3tools/source-control-core/server/SourceControlHost";

import { gitCommandDuration, gitCommandsTotal, withMetrics } from "../observability/Metrics.ts";
import * as ProcessRunner from "../processRunner.ts";

export interface VcsProcessInput {
  readonly operation: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly shellCommand?: string;
  readonly cwd: string;
  readonly spawnCwd?: string;
  readonly stdin?: string;
  readonly onStdoutChunk?: (chunk: Uint8Array) => void;
  readonly onSpawn?: () => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly allowNonZeroExit?: boolean;
  readonly timeoutMs?: number;
  readonly totalTimeoutMs?: SourceControlProcessInput["totalTimeoutMs"];
  readonly maxOutputBytes?: number;
  readonly outputMode?: ProcessRunner.ProcessRunInput["outputMode"];
  readonly appendTruncationMarker?: boolean;
  readonly classifyFailure?: SourceControlProcessInput["classifyFailure"];
  readonly notFoundDetail?: string;
  readonly concurrency?: SourceControlProcessInput["concurrency"];
}

export interface VcsProcessOutput {
  readonly exitCode: ChildProcessSpawner.ExitCode;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly stdoutInvalidUtf8?: boolean;
  readonly stderrInvalidUtf8?: boolean;
}

export class VcsProcess extends Context.Service<
  VcsProcess,
  {
    readonly run: (input: VcsProcessInput) => Effect.Effect<VcsProcessOutput, VcsError>;
  }
>()("t3/vcs/VcsProcess") {}

const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const OUTPUT_TRUNCATED_MARKER = "\n\n[truncated]";
const VCS_PROCESS_CONCURRENCY = 8;
const SLOW_QUEUE_WAIT_MS = 5_000;
// Forge CLIs can take seconds per call; cap them together so git, checkpoints included, keeps slots.
const NON_GIT_PROCESS_CONCURRENCY = VCS_PROCESS_CONCURRENCY / 2;

/**
 * Set by work nobody waits on, such as the pull request and settlement sweeps. Its Git commands
 * run in their own small lane, and its other calls leave one slot of each shared bound for the rest.
 */
export const Background = Context.Reference<boolean>("t3/vcs/VcsProcess/Background", {
  defaultValue: () => false,
});

/** Shown to users when a Git command fails because another process holds the index lock. */
export const GIT_INDEX_LOCKED_DETAIL =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";

export const CHECKPOINT_CAPTURE_OPERATION = "GitVcsDriver.checkpoints.captureCheckpoint";

// Caller operations are diagnostic strings; only known labels may become metric attributes.
const gitMetricOperations = new Set([
  CHECKPOINT_CAPTURE_OPERATION,
  "GitVcsDriver.checkpoints.deleteCheckpointRefs",
  "GitVcsDriver.checkpoints.diffCheckpoints",
  "GitVcsDriver.checkpoints.hasHeadCommit",
  "GitVcsDriver.checkpoints.listAuthoredPaths",
  "GitVcsDriver.checkpoints.resolveCheckpointCommit",
  "GitVcsDriver.checkpoints.resolveGitCommonDir",
  "GitVcsDriver.checkpoints.resolveHeadCommit",
  "GitVcsDriver.checkpoints.restoreCheckpoint",
  "GitVcsDriver.detectRepository",
  "GitVcsDriver.filterIgnoredPaths",
  "GitVcsDriver.initRepository",
  "GitVcsDriver.isInsideWorkTree",
  "GitVcsDriver.listRemotes",
  "GitVcsDriver.listWorkspaceFiles",
  "GitVcsDriver.resolveGitCommonDir",
]);

/**
 * Append after inherited entries without changing argv or the user's config.
 * Windows env keys ignore case: read the last spelling of the count so command overrides win,
 * then update every spelling because Node may keep any one.
 * Leave invalid counts untouched so Git reports them.
 */
export const gitConfigEnv = (
  env: NodeJS.ProcessEnv,
  key: string,
  value: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const countKeys = Object.keys(env).filter((name) =>
    platform === "win32" ? name.toUpperCase() === "GIT_CONFIG_COUNT" : name === "GIT_CONFIG_COUNT",
  );
  const countKey = countKeys.at(-1) ?? "GIT_CONFIG_COUNT";
  const inherited = env[countKey];
  if (
    inherited !== undefined &&
    inherited !== "" &&
    // Match Git's strtoul count syntax, including whitespace, signs and non-negative -0.
    /^[ \t\r\n\v\f]*(?:\+?\d+|-0+)/.exec(inherited)?.[0] !== inherited
  ) {
    return {};
  }
  const count = inherited === undefined || inherited === "" ? 0 : Number.parseInt(inherited, 10);
  return {
    ...Object.fromEntries([...countKeys, countKey].map((name) => [name, String(count + 1)])),
    [`GIT_CONFIG_KEY_${count}`]: key,
    [`GIT_CONFIG_VALUE_${count}`]: value,
  };
};

/**
 * A project can contain a fake bare repository whose config runs commands such as `core.fsmonitor`.
 * Require `--git-dir` or `GIT_DIR` to open bare repositories; Git before 2.38 ignores this setting.
 */
export const explicitBareRepositoryEnv = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) =>
  gitConfigEnv(env, "safe.bareRepository", "explicit", platform);

// A failing `gc --auto` (say, missing objects) reruns after every fetch and strands a full-size
// `tmp_pack_*` each time, so T3's frequent background Git calls could fill the disk.
const SERVER_GIT_CONFIG = [
  ["safe.bareRepository", "explicit"],
  ["maintenance.auto", "false"],
  ["gc.auto", "0"],
] as const;

export const serverGitConfigEnv = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => {
  const added: NodeJS.ProcessEnv = {};
  for (const [key, value] of SERVER_GIT_CONFIG) {
    Object.assign(added, gitConfigEnv({ ...env, ...added }, key, value, platform));
  }
  return added;
};

const INHERITED_GIT_OVERRIDES = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
]);

/**
 * Unsets repository selectors the server inherited, such as a Git hook's `GIT_DIR`, so Git finds
 * the repository from cwd, and pathspec modes, which would change how the pathspecs the server
 * writes match. Spread it before a command's own env, which may still set them.
 */
export const unsetInheritedRepositoryEnv = (
  inherited: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.keys(inherited)
      .filter((name) =>
        INHERITED_GIT_OVERRIDES.has(platform === "win32" ? name.toUpperCase() : name),
      )
      .map((name) => [name, undefined]),
  );

const classifyNonZeroExit = (
  stderr: string,
  classifyFailure: VcsProcessInput["classifyFailure"],
): VcsProcessExitFailureKind => {
  const normalized = stderr.toLowerCase();
  const commandKind = classifyFailure?.(stderr) ?? null;

  if (
    commandKind === "authentication" ||
    normalized.includes("authentication failed") ||
    normalized.includes("not logged in") ||
    normalized.includes("no oauth token") ||
    normalized.includes("unauthorized")
  ) {
    return "authentication";
  }

  if (
    commandKind === "rate-limited" ||
    normalized.includes("api rate limit") ||
    normalized.includes("rate limit exceeded") ||
    normalized.includes("secondary rate limit") ||
    normalized.includes("too many requests") ||
    normalized.includes("http 429")
  ) {
    return "rate-limited";
  }

  return commandKind ?? "command-failed";
};

// Git 2.56+ and Git for Windows report a `.git` file pointing nowhere as "... does not point to a
// valid repository"; older releases said "not a git repository". Both mean the cwd is not a repository.
const NON_REPOSITORY_STDERR_PHRASES = [
  "not a git repository",
  "does not point to a valid repository",
] as const;

export function isNonRepositoryGitStderr(stderr: string): boolean {
  const normalized = stderr.toLowerCase();
  return (
    NON_REPOSITORY_STDERR_PHRASES.some((phrase) => normalized.includes(phrase)) ||
    // `git -C <dir>` on a folder that is gone, such as a removed worktree a turn still names.
    (normalized.includes("cannot change to") && normalized.includes("no such file or directory"))
  );
}

const HOST_EXHAUSTED_LINE =
  /^(?:error|fatal|warning): (?!remote )(?:[^\r\n]*(?:fork\(\)|fork failed|(?:start|create) (?:\w+ )?thread)[^\r\n]*: (Resource temporarily unavailable)|(?:[^\r\n]*: )?(out of memory)\b[^\r\n]*|[^\r\n]*: (Too many open files(?: in system)?|Cannot allocate memory))$/gim;

/**
 * The system refused Git a process, file or memory; the cause can sit in a warning above the fatal
 * line. Left out: a bare "Resource temporarily unavailable" (a network read), "cannot fork to run"
 * (also a missing filter program), remote errors, and words the caller sent, which Git repeats.
 */
export function isHostExhaustedGitExit(
  input: Pick<VcsProcessInput, "args" | "stdin">,
  result: { readonly code: number | null; readonly stderr: string },
): boolean {
  if (result.code === 0) return false;
  return [...result.stderr.matchAll(HOST_EXHAUSTED_LINE)].some((line) => {
    const shortage = (line[1] ?? line[2] ?? line[3] ?? "").toLowerCase();
    return ![...input.args, input.stdin ?? ""].some((text) =>
      text.toLowerCase().includes(shortage),
    );
  });
}

// Classify before discarding stderr; keep paths and process output out of errors.
const isTransientGitExit = (stderr: string) =>
  /unable to create [^\n]*\.lock['"]?: file exists/i.test(stderr) ||
  /(?:unable to stat|lstat\(|error: open\()[^\n]+: no such file or directory/i.test(stderr);

// On macOS, Git's fsync uses F_FULLFSYNC; writeout-only still uses fsync(2).
// Network mounts can reject F_FULLFSYNC. Ref writes omit errno, so retry their
// bare write error too; explicit unrelated errors remain failures.
// Linux writeout-only only starts writeback, so it must not use this fallback.
const FULL_FSYNC_ARG = "core.fsyncMethod=fsync";
const BATCH_FSYNC_ARG = "core.fsyncMethod=batch";
const WRITEOUT_ONLY_FSYNC_ARG = "core.fsyncMethod=writeout-only";
const canRetryFullFsync = (stderr: string) =>
  /fsync error on [^\r\n]+: operation not supported\r?$/im.test(stderr) ||
  /cannot update ref [^\r\n]+: couldn't write '[^\r\n]+\.lock'\r?$/im.test(stderr);

const errorContext = (input: VcsProcessInput): VcsProcessErrorContext => ({
  operation: input.operation,
  command: input.command,
  cwd: input.cwd,
  argumentCount: input.args.length,
});

export const make = Effect.gen(function* () {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const hostPlatform = yield* HostProcess.Platform;
  const vcsProcesses = yield* Semaphore.make(VCS_PROCESS_CONCURRENCY);
  const nonGitProcesses = yield* Semaphore.make(NON_GIT_PROCESS_CONCURRENCY);
  const backgroundProcesses = yield* Semaphore.make(NON_GIT_PROCESS_CONCURRENCY - 1);
  const keyedProcesses = new Map<
    string,
    { readonly all: Semaphore.Semaphore; readonly background: Semaphore.Semaphore }
  >();
  const keyedPermits = (concurrency: NonNullable<VcsProcessInput["concurrency"]>) => {
    let permits = keyedProcesses.get(concurrency.key);
    if (permits === undefined) {
      permits = {
        all: Semaphore.makeUnsafe(concurrency.limit),
        background: Semaphore.makeUnsafe(Math.max(1, concurrency.limit - 1)),
      };
      keyedProcesses.set(concurrency.key, permits);
    }
    return permits;
  };

  const spawn = Effect.fn("VcsProcess.spawn")(function* (
    input: VcsProcessInput,
    baseError: VcsProcessErrorContext,
  ) {
    let failedExit = false;
    const execution = processRunner
      .run({
        command: input.command,
        args: input.args,
        shellCommand: input.shellCommand,
        cwd: input.cwd,
        ...(input.spawnCwd !== undefined ? { spawnCwd: input.spawnCwd } : {}),
        ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
        ...(input.onStdoutChunk !== undefined ? { onStdoutChunk: input.onStdoutChunk } : {}),
        ...(input.onSpawn !== undefined ? { onSpawn: input.onSpawn } : {}),
        env: {
          ...(input.command === "git"
            ? unsetInheritedRepositoryEnv(process.env, hostPlatform)
            : {}),
          // Failures are read by English patterns; without LANG, macOS Git follows the system language.
          // LANGUAGE leaves LC_CTYPE, which hooks inherit, alone.
          ...(input.command === "git" ? { LANGUAGE: "C" } : {}),
          ...input.env,
          ...serverGitConfigEnv({ ...process.env, ...input.env }, hostPlatform),
        },
        timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxOutputBytes: input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
        outputMode: input.outputMode ?? "truncate",
        truncatedMarker: input.appendTruncationMarker ? OUTPUT_TRUNCATED_MARKER : "",
        timeoutBehavior: "error",
      })
      .pipe(
        Effect.tap((result) => {
          failedExit =
            result.code === null ||
            (!input.allowNonZeroExit && result.code !== 0) ||
            (input.command === "git" && isHostExhaustedGitExit(input, result));
          return Effect.void;
        }),
        Effect.mapError(
          Match.valueTags({
            ProcessSpawnError: (error) =>
              VcsProcessSpawnError.fromProcessSpawnError(baseError, error),
            ProcessOutputLimitError: (error) =>
              new VcsProcessOutputLimitError({
                ...baseError,
                stream: error.stream,
                maxBytes: error.maxBytes,
                observedBytes: error.observedBytes,
              }),
            ProcessTimeoutError: (error) =>
              VcsProcessTimeoutError.fromProcessTimeoutError(baseError, error),
            ProcessStdinError: (error) =>
              new VcsProcessStdinWriteError({
                ...baseError,
                stdinBytes: error.stdinBytes,
                cause: error.cause,
              }),
            ProcessReadError: (error) =>
              new VcsProcessOutputReadError({
                ...baseError,
                stream: error.stream,
                cause: error.cause,
              }),
          }),
        ),
      );

    return yield* input.command === "git"
      ? execution.pipe(
          withMetrics({
            counter: gitCommandsTotal,
            timer: gitCommandDuration,
            attributes: {
              operation: gitMetricOperations.has(input.operation) ? input.operation : "other",
            },
            outcomeAttributes: (outcome) => ({
              outcome: outcome === "success" && failedExit ? "failure" : outcome,
            }),
          }),
        )
      : execution;
  });

  const runUnbounded = Effect.fn("VcsProcess.runUnbounded")(function* (input: VcsProcessInput) {
    const baseError = errorContext(input);
    let result = yield* spawn(input, baseError);

    if (
      hostPlatform === "darwin" &&
      input.operation === CHECKPOINT_CAPTURE_OPERATION &&
      !input.allowNonZeroExit &&
      result.code !== null &&
      result.code !== 0 &&
      input.command === "git" &&
      (input.args.includes(FULL_FSYNC_ARG) || input.args.includes(BATCH_FSYNC_ARG)) &&
      canRetryFullFsync(result.stderr)
    ) {
      result = yield* spawn(
        {
          ...input,
          args: input.args.map((arg) =>
            arg === FULL_FSYNC_ARG || arg === BATCH_FSYNC_ARG ? WRITEOUT_ONLY_FSYNC_ARG : arg,
          ),
        },
        baseError,
      );
    }

    if (result.code === null) {
      return yield* new VcsProcessMissingExitCodeError(baseError);
    }

    const hostExhausted = input.command === "git" && isHostExhaustedGitExit(input, result);
    if (hostExhausted || (!input.allowNonZeroExit && result.code !== 0)) {
      const failureKind = classifyNonZeroExit(result.stderr, input.classifyFailure);
      const error = VcsProcessExitError.fromProcessExit(
        baseError,
        {
          exitCode: result.code,
          stderr: result.stderr,
          stderrTruncated: result.stderrTruncated,
        },
        failureKind,
        {
          retryable:
            input.command === "git" &&
            failureKind === "command-failed" &&
            isTransientGitExit(result.stderr),
          hostExhausted,
          ...(input.notFoundDetail === undefined ? {} : { notFoundDetail: input.notFoundDetail }),
        },
      );
      if (
        input.command === "git" &&
        /^fatal: unable to create ['"][^\r\n]*[/\\]index\.lock['"]: file exists\.?$/im.test(
          result.stderr,
        )
      ) {
        return yield* new VcsProcessExitError({
          ...error,
          detail: GIT_INDEX_LOCKED_DETAIL,
        });
      }
      return yield* error;
    }

    return {
      exitCode: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      stdoutTruncated: result.stdoutTruncated,
      stderrTruncated: result.stderrTruncated,
      stdoutInvalidUtf8: result.stdoutInvalidUtf8 ?? false,
      stderrInvalidUtf8: result.stderrInvalidUtf8 ?? false,
    } satisfies VcsProcessOutput;
  });

  /** One run inside `permits`, reporting how long it waited for them even when it never started. */
  const runQueued = Effect.fnUntraced(function* (
    input: VcsProcessInput,
    permits: (
      execution: Effect.Effect<VcsProcessOutput, VcsError>,
    ) => Effect.Effect<VcsProcessOutput, VcsError>,
  ) {
    const queuedAt = yield* Clock.monotonicTimeNanos;
    let waiting = true;
    const endWait = Effect.fnUntraced(function* (admitted: boolean) {
      if (!waiting) return;
      waiting = false;
      const waitMs = Number((yield* Clock.monotonicTimeNanos) - queuedAt) / 1_000_000;
      yield* Effect.annotateCurrentSpan({ "vcs.queue_wait_ms": waitMs });
      if (waitMs > SLOW_QUEUE_WAIT_MS) {
        yield* Effect.logWarning("process waited long for a free slot", {
          operation: input.operation,
          command: input.command.replace(/^.*[\\/]/, ""),
          waitMs,
          admitted,
        });
      }
    });
    return yield* permits(Effect.andThen(endWait(true), runUnbounded(input))).pipe(
      Effect.ensuring(endWait(false)),
    );
  });

  const run = Effect.fn("VcsProcess.run")(function* (input: VcsProcessInput) {
    const isGit = input.command === "git";
    const background = !isGit && (yield* Background);
    const queued = runQueued(input, (execution) => {
      const bounded = vcsProcesses.withPermits(1)(execution);
      const shared = isGit ? bounded : nonGitProcesses.withPermits(1)(bounded);
      const permits = input.concurrency === undefined ? undefined : keyedPermits(input.concurrency);
      const keyed = permits === undefined ? shared : permits.all.withPermits(1)(shared);
      if (!background) return keyed;
      // Taken first, so a background call still waiting holds no permit another call needs.
      const laned = backgroundProcesses.withPermits(1)(keyed);
      return permits === undefined ? laned : permits.background.withPermits(1)(laned);
    });
    const execution =
      isGit && input.operation === CHECKPOINT_CAPTURE_OPERATION && input.onStdoutChunk === undefined
        ? queued.pipe(
            Effect.tapError((error) =>
              Effect.logDebug("checkpoint Git command failed", {
                operation: input.operation,
                errorTag: error._tag,
              }),
            ),
            retryWhileOsBusy({
              times: 2,
              while: (error) => error._tag === "VcsProcessExitError" && error.retryable === true,
              schedule: Schedule.spaced(Duration.millis(75)),
            }),
          )
        : queued;
    const { totalTimeoutMs } = input;
    if (totalTimeoutMs === undefined) return yield* execution;
    return yield* execution.pipe(
      Effect.timeoutOrElse({
        duration: totalTimeoutMs,
        orElse: () =>
          Effect.fail(
            VcsProcessTimeoutError.fromProcessTimeoutError(errorContext(input), {
              timeoutMs: totalTimeoutMs,
            }),
          ),
      }),
    );
  });

  return VcsProcess.of({ run });
});

export const layer = Layer.effect(VcsProcess, make).pipe(Layer.provide(ProcessRunner.layer));
