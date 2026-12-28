import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { linkOriginIsFenced } from "@t3tools/contracts/orchestrationV2";
import type { ProjectScript } from "@t3tools/contracts/project";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import {
  buildProjectScript,
  nextProjectScriptId,
  projectScriptInputFromT3File,
  projectScriptRuntimeEnv,
  projectScriptTerminalInput,
  resolveProjectScripts,
  settleProjectScript,
  setupProjectScript,
} from "@t3tools/shared/projectScripts";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { SETUP_ATTEMPT_ENV_VAR } from "../workspace/setupClaimProof.ts";
import { BRACKETED_PASTE_ON, lineEditorReading } from "../terminal/lineEditor.ts";
import * as ProjectService from "./ProjectService.ts";
import * as T3ProjectFileLoader from "./T3ProjectFileLoader.ts";

export interface ProjectSetupScriptRunnerResultNoScript {
  readonly status: "no-script";
}

export interface ProjectSetupScriptRunnerResultStarted {
  readonly status: "started";
  readonly scriptId: string;
  readonly scriptName: string;
  readonly scriptCommand: string;
  readonly terminalId: string;
  readonly cwd: string;
  readonly async: boolean;
  /** Null exit code means the terminal exited or closed before the sentinel. */
  readonly completion?: Effect.Effect<ProjectSetupScriptCompletion>;
  /** Stops the setup writer and terminal; returns true only when termination is confirmed. */
  readonly cancel?: Effect.Effect<boolean>;
}

export interface ProjectSetupScriptCompletion {
  readonly exitCode: number | null;
  readonly durationMs: number;
}

export interface ProjectSetupScriptOutputLine {
  readonly line: string;
}

/**
 * A thread a link below full access started does not run this project's setup
 * script: the script is the user's own code, and such a link only grants T3's
 * tools (see `mcp/linkOrigin.ts`).
 */
export interface ProjectSetupScriptRunnerResultSkippedForLink {
  readonly status: "skipped-for-link";
}

export type ProjectSetupScriptRunnerResult =
  | ProjectSetupScriptRunnerResultNoScript
  | ProjectSetupScriptRunnerResultSkippedForLink
  | ProjectSetupScriptRunnerResultStarted;

export interface ProjectSetupScriptRunnerInput {
  readonly threadId: string;
  readonly projectId?: string;
  readonly projectCwd?: string;
  readonly worktreePath: string;
  readonly beforeDispatch?: (
    id: string,
    command: string,
    terminal: string,
  ) => Effect.Effect<boolean>;
  readonly beforeWrite?: (
    pid: number | null,
    meta?: {
      readonly jobControlSafe: boolean;
      readonly lockFile: string | null;
      readonly envMarker: boolean;
    },
  ) => Effect.Effect<boolean>;
  readonly setupLockFile?: string;
  readonly setupAttemptToken?: string;
  readonly trigger?: "setup" | "settle";
  readonly project?: {
    readonly id: ProjectId;
    readonly workspaceRoot: string;
    readonly scripts: ReadonlyArray<ProjectScript>;
  };
  /** Resolve the configured action even when the caller cannot run it. No action needs no permission. */
  readonly reviewSetupAllowed?: Effect.Effect<boolean>;
  readonly observeCompletion?: {
    readonly onOutputLine?: (line: string) => Effect.Effect<void>;
  };
}

export class ProjectSetupScriptOperationError extends Schema.TaggedError<ProjectSetupScriptOperationError>()(
  "ProjectSetupScriptOperationError",
  {
    threadId: Schema.String,
    projectId: Schema.optional(Schema.String),
    projectCwd: Schema.optional(Schema.String),
    worktreePath: Schema.String,
    operation: Schema.Literals(["readThread", "resolveProject", "readSettings", "openTerminal"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Project setup script operation '${this.operation}' failed for thread '${this.threadId}' in '${this.worktreePath}'.`;
  }
}

export class ProjectSetupScriptProjectNotFoundError extends Schema.TaggedError<ProjectSetupScriptProjectNotFoundError>()(
  "ProjectSetupScriptProjectNotFoundError",
  {
    threadId: Schema.String,
    projectId: Schema.optional(Schema.String),
    projectCwd: Schema.optional(Schema.String),
    worktreePath: Schema.String,
  },
) {
  override get message(): string {
    return `Project was not found for setup script execution for thread '${this.threadId}' in '${this.worktreePath}'.`;
  }
}

export class ProjectSetupScriptUnsupportedShellError extends Schema.TaggedError<ProjectSetupScriptUnsupportedShellError>()(
  "ProjectSetupScriptUnsupportedShellError",
  { shell: Schema.String },
) {
  override get message(): string {
    return "Project script completion is not supported in cmd.exe. Install PowerShell and retry.";
  }
}

export class ProjectSetupDiskFullError extends Schema.TaggedError<ProjectSetupDiskFullError>()(
  "ProjectSetupDiskFullError",
  { reason: Schema.Literal("disk_full"), freeBytes: Schema.Number, detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export const ProjectSetupScriptRunnerError = Schema.Union([
  ProjectSetupDiskFullError,
  ProjectSetupScriptOperationError,
  ProjectSetupScriptProjectNotFoundError,
  ProjectSetupScriptUnsupportedShellError,
]);
export type ProjectSetupScriptRunnerError = typeof ProjectSetupScriptRunnerError.Type;

export class ProjectSetupScriptRunner extends Context.Service<
  ProjectSetupScriptRunner,
  {
    readonly runForThread: (
      input: ProjectSetupScriptRunnerInput,
    ) => Effect.Effect<ProjectSetupScriptRunnerResult, ProjectSetupScriptRunnerError>;
  }
>()("t3/project/ProjectSetupScriptRunner") {}

/** @public */
// Random per-run tokens prevent script output from spoofing completion.
const COMPLETION_SENTINEL_PREFIX = "__T3_SETUP_DONE__";
const OUTPUT_LINE_MAX_LENGTH = 400;
const PARTIAL_LINE_MAX_LENGTH = 4_096;

function completionSentinel(token: string): string {
  return `${COMPLETION_SENTINEL_PREFIX}_${token}:`;
}

function completionSentinelPattern(token: string): RegExp {
  return new RegExp(`${COMPLETION_SENTINEL_PREFIX}_${token}:(-?\\d+)`);
}

// ECMA-48: CSI, OSC, then any other escape as intermediates (0x20-0x2F) and one final byte.
function stripTerminalControl(text: string): string {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

// Longer than one subprocess poll plus its ps timeout, so a startup prompt is seen as busy first.
const SHELL_QUIET_FALLBACK = "3 seconds";

type CompletionShell = "posix" | "fish" | "nushell" | "powershell";

function resolveCompletionShell(shell: string): CompletionShell | null {
  const name = (shell.split(/[/\\]/).at(-1) ?? shell).toLowerCase().replace(/\.exe$/, "");
  if (name === "cmd") return null;
  if (name === "fish") return "fish";
  if (name === "nu") return "nushell";
  if (name === "pwsh" || name === "powershell") return "powershell";
  return "posix";
}

const utf8 = new TextEncoder();
// Canonical TTY input (before a line editor starts reading) caps a line below 1 KiB on Linux.
const POSIX_MAX_LINE_BYTES = 1_023;
const POSIX_APPEND = '__t3_command="$__t3_command"';

function encodePosixScript(text: string): string {
  let encoded = "";
  for (const character of text) {
    const code = character.charCodeAt(0);
    if (character === "'") {
      encoded += "'\\''";
    } else if (character === "\\" || code <= 0x1f || code === 0x7f) {
      encoded += `\\0${code.toString(8).padStart(3, "0")}`;
    } else {
      encoded += character;
    }
  }
  return encoded;
}

const SAFE_ATTEMPT_TOKEN = /^[a-zA-Z0-9_-]+$/;

// Line editors run each submitted line on its own, so every line must be a complete command.
function wrapPosixCommand(
  command: string,
  sentinel: string,
  lockFile?: string,
  attemptToken?: string,
): string {
  const normalized = command.replace(/\r\n/g, "\n");
  const lockRedirect = lockFile ? ` 9>'${lockFile.replaceAll("'", "'\\''")}'` : "";
  const envExport =
    attemptToken && SAFE_ATTEMPT_TOKEN.test(attemptToken)
      ? `export ${SETUP_ATTEMPT_ENV_VAR}='${attemptToken}'; `
      : "";
  // Disable job control for the setup subshell, export the per-attempt marker inherited by
  // detached descendants by default, and redirect FD 9 onto the attempt lockfile as defense in
  // depth for shell-spawned binaries whose environments are restricted on macOS.
  const evaluate = (payload: string) =>
    `case $- in *m*) __t3_m=1; set +m;; *) __t3_m=;; esac; ( ${envExport}__t3_command=$(printf '%b_' ${payload}); eval "\${__t3_command%_}" )${lockRedirect}; __t3_rc=$?; [ -n "$__t3_m" ] && set -m; unset __t3_m; printf '\\n${sentinel}%s\\n' "$__t3_rc"`;
  const inline = evaluate(`'${encodePosixScript(normalized)}'`);
  if (utf8.encode(` ${inline}\r`).byteLength <= POSIX_MAX_LINE_BYTES) return inline;

  const maxChunkBytes = POSIX_MAX_LINE_BYTES - utf8.encode(` ${POSIX_APPEND}''\r`).byteLength;
  const lines: string[] = [];
  let prefix = "__t3_command=";
  let chunk = "";
  let chunkBytes = 0;
  for (const character of normalized) {
    const encoded = encodePosixScript(character);
    const bytes = utf8.encode(encoded).byteLength;
    if (chunkBytes + bytes > maxChunkBytes) {
      lines.push(`${prefix}'${chunk}'`);
      prefix = POSIX_APPEND;
      chunk = "";
      chunkBytes = 0;
    }
    chunk += encoded;
    chunkBytes += bytes;
  }
  lines.push(`${prefix}'${chunk}'`, `${evaluate('"$__t3_command"')}; unset __t3_command`);
  // The leading space gives every line the history suppression a short command gets.
  return lines.join("\r ");
}

function wrapCommandForCompletion(
  command: string,
  shell: CompletionShell,
  sentinel: string,
  lockFile?: string,
  attemptToken?: string,
): string {
  const safeToken = attemptToken && SAFE_ATTEMPT_TOKEN.test(attemptToken) ? attemptToken : null;
  const body = command.replace(/\r?\n/g, "\r");
  switch (shell) {
    case "powershell":
      if (safeToken) {
        return `$__t3_prev = $env:${SETUP_ATTEMPT_ENV_VAR}; $env:${SETUP_ATTEMPT_ENV_VAR} = '${safeToken}'; $global:LASTEXITCODE = $null; try { & {\r${body}\r} } finally { if ($null -eq $__t3_prev) { Remove-Item Env:${SETUP_ATTEMPT_ENV_VAR} -ErrorAction SilentlyContinue } else { $env:${SETUP_ATTEMPT_ENV_VAR} = $__t3_prev } }; if ($null -ne $LASTEXITCODE) { $__t3c = $LASTEXITCODE } elseif ($?) { $__t3c = 0 } else { $__t3c = 1 }; Write-Host "${sentinel}$__t3c"`;
      }
      return `$global:LASTEXITCODE = $null; & {\r${body}\r}; if ($null -ne $LASTEXITCODE) { $__t3c = $LASTEXITCODE } elseif ($?) { $__t3c = 0 } else { $__t3c = 1 }; Write-Host "${sentinel}$__t3c"`;
    case "fish":
      return safeToken
        ? `begin\rset -lx ${SETUP_ATTEMPT_ENV_VAR} '${safeToken}'\r${body}\rend; printf '\\n${sentinel}%s\\n' $status`
        : `begin\r${body}\rend; printf '\\n${sentinel}%s\\n' $status`;
    case "nushell": {
      const escaped = command.replace(/["\\\x00-\x1f]/g, (char) =>
        char === '"' || char === "\\" ? `\\${char}` : `\\u{${char.charCodeAt(0).toString(16)}}`,
      );
      const envPrefix = safeToken ? `$env.${SETUP_ATTEMPT_ENV_VAR} = '${safeToken}'; ` : "";
      // Nu resolves imports before running cd; source a file rooted in the worktree.
      return [
        "$env.LAST_EXIT_CODE = 0",
        "let __t3f = try { mktemp --tmpdir-path $env.T3CODE_WORKTREE_PATH --suffix .nu .t3-setup-XXXXXXXX } catch {|e| print -e $e.msg; null }",
        `if $__t3f == null { $env.LAST_EXIT_CODE = 1 } else { try { [$"rm --permanent ($__t3f | to nuon)" "${escaped}"] | str join (char newline) | save --force --raw $__t3f; ^$nu.current-exe --login --commands $"${envPrefix}cd $env.T3CODE_WORKTREE_PATH; source ($__t3f | to nuon)" } catch {|e| if $e != null and $e.exit_code? == null { print -e $e.msg }; if $env.LAST_EXIT_CODE == 0 { $env.LAST_EXIT_CODE = 1 } } }`,
        "let __t3c = $env.LAST_EXIT_CODE",
        "try { if $__t3f != null and ($__t3f | path exists) { rm --permanent $__t3f } } catch {|e| print -e $e.msg }",
        `print $"\\n${sentinel}($__t3c)"`,
      ].join("; ");
    }
    case "posix":
      return wrapPosixCommand(command, sentinel, lockFile, safeToken ?? undefined);
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const terminalManager = yield* TerminalManager.TerminalManager;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const projectFileLoader = yield* T3ProjectFileLoader.T3ProjectFileLoader;
  const random = yield* SecureRandom.SecureRandom;
  const serviceScope = yield* Effect.scope;
  const checkWorkspaceDisk = yield* HostResources.makeWorkspaceDiskCheck;

  const observeTerminalCompletion = Effect.fn("ProjectSetupScriptRunner.observeTerminalCompletion")(
    function* (input: {
      readonly threadId: string;
      readonly terminalId: string;
      readonly sentinel: string;
      readonly sentinelPattern: RegExp;
      /** The shell echoes typed input; lines ending with these are the wrapper, not output. */
      readonly echoedWrapperLines: ReadonlyArray<string>;
      readonly onOutputLine: ((line: string) => Effect.Effect<void>) | undefined;
    }) {
      const startedAtMs = yield* Clock.currentTimeMillis;
      const done = yield* Deferred.make<ProjectSetupScriptCompletion>();
      // Wait for the prompt redraw; closing earlier mistakes it for activity and preserves an idle shell.
      const promptReturned = yield* Deferred.make<void>();
      let lineBuffer = "";
      let settled = false;

      const settle = (exitCode: number | null) =>
        Effect.suspend(() => {
          if (settled) return Effect.void;
          settled = true;
          return Clock.currentTimeMillis.pipe(
            Effect.flatMap((nowMs) =>
              Deferred.succeed(done, { exitCode, durationMs: nowMs - startedAtMs }),
            ),
            Effect.asVoid,
          );
        });

      const handleLine = (rawLine: string) =>
        Effect.suspend(() => {
          const sentinel = input.sentinelPattern.exec(rawLine);
          if (sentinel) {
            const parsed = Number(sentinel[1]);
            return settle(Number.isFinite(parsed) ? parsed : null);
          }
          const cleaned = stripTerminalControl(rawLine).trimEnd();
          if (
            cleaned.length === 0 ||
            cleaned.includes(input.sentinel) ||
            input.echoedWrapperLines.some((echoed) => cleaned.endsWith(echoed)) ||
            input.onOutputLine === undefined
          ) {
            return Effect.void;
          }
          return input.onOutputLine(
            cleaned.slice(
              0,
              splitsSurrogatePair(cleaned, OUTPUT_LINE_MAX_LENGTH)
                ? OUTPUT_LINE_MAX_LENGTH - 1
                : OUTPUT_LINE_MAX_LENGTH,
            ),
          );
        });

      const unsubscribe = yield* terminalManager.subscribe((event) => {
        if (event.threadId !== input.threadId || event.terminalId !== input.terminalId) {
          return Effect.void;
        }
        if (event.type === "output") {
          lineBuffer += event.data;
          // Bare CR redraws progress in place; split redraws instead of growing one line.
          const lines = lineBuffer.split(/\r\n|\r|\n/);
          lineBuffer = lines.pop() ?? "";
          // Bound newline-free output; the sentinel has its own line, so retaining the tail is safe.
          if (lineBuffer.length > PARTIAL_LINE_MAX_LENGTH) {
            const start = lineBuffer.length - PARTIAL_LINE_MAX_LENGTH;
            lineBuffer = lineBuffer.slice(
              splitsSurrogatePair(lineBuffer, start) ? start + 1 : start,
            );
          }
          return Effect.forEach(lines, handleLine, { discard: true }).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                settled && lineBuffer.length > 0
                  ? Deferred.succeed(promptReturned, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            ),
          );
        }
        if (event.type === "exited" || event.type === "closed") {
          return settle(null).pipe(Effect.andThen(Deferred.succeed(promptReturned, undefined)));
        }
        return Effect.void;
      });

      const awaitDone = Deferred.await(done);
      const completion = awaitDone.pipe(
        // A shell with an empty prompt never prints one; do not wait forever.
        Effect.tap(() => Deferred.await(promptReturned).pipe(Effect.timeoutOption("1 second"))),
        Effect.ensuring(Effect.sync(() => unsubscribe())),
      );
      // A startup prompt waits for input on a line that has no newline yet.
      const flushPartialLine = Effect.suspend(() => {
        const partial = lineBuffer;
        lineBuffer = "";
        return handleLine(partial);
      });
      const abandon = settle(null).pipe(
        Effect.andThen(Deferred.succeed(promptReturned, undefined)),
      );
      return { completion, awaitDone, unsubscribe, flushPartialLine, abandon };
    },
  );

  // Input typed during shell startup can be read by an rc-file prompt (fnm, nvm) instead of the
  // shell, which loses the command. Subscribe before the terminal opens so no activity is missed.
  const watchShellReadiness = Effect.fn("ProjectSetupScriptRunner.watchShellReadiness")(
    function* (input: {
      readonly threadId: string;
      readonly terminalId: string;
      readonly onStartupPrompt: Effect.Effect<void>;
    }) {
      const outcome = yield* Deferred.make<"ready" | "exited">();
      let reading = false;
      let carry = "";
      let busy = false;
      let activity = 0;
      const unsubscribe = yield* terminalManager.subscribe((event) => {
        if (event.threadId !== input.threadId || event.terminalId !== input.terminalId) {
          return Effect.void;
        }
        activity += 1;
        // A new shell process starts idle; the manager resets its subprocess state without an event.
        if (event.type === "started" || event.type === "restarted") {
          busy = false;
          reading = false;
          carry = "";
        }
        if (event.type === "activity") busy = event.hasRunningSubprocess;
        if (event.type === "output") {
          const text = carry + event.data;
          carry = text.slice(-(BRACKETED_PASTE_ON.length - 1));
          reading = lineEditorReading(text, reading);
        }
        if (event.type === "exited" || event.type === "closed") {
          return Deferred.succeed(outcome, "exited").pipe(Effect.asVoid);
        }
        return reading ? Deferred.succeed(outcome, "ready").pipe(Effect.asVoid) : Effect.void;
      });
      // A startup prompt runs as a child process, so a busy shell keeps waiting for the user.
      const quiet = Effect.gen(function* () {
        while (true) {
          const seen = activity;
          yield* Effect.sleep(SHELL_QUIET_FALLBACK);
          if (activity !== seen) continue;
          if (!busy) return "quiet" as const;
          yield* input.onStartupPrompt;
        }
      });
      // Restored history can hold a previous shell's line editor state, so only live output counts.
      const wait = Deferred.await(outcome).pipe(Effect.raceFirst(quiet));
      return { wait, unsubscribe };
    },
  );

  const runForThread: ProjectSetupScriptRunner["Service"]["runForThread"] = Effect.fn(
    "ProjectSetupScriptRunner.runForThread",
  )(function* (input) {
    const errorContext = {
      threadId: input.threadId,
      worktreePath: input.worktreePath,
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      ...(input.projectCwd === undefined ? {} : { projectCwd: input.projectCwd }),
    };
    // A thread whose origin cannot be read might be a link's: run nothing.
    const thread = yield* threads.getThreadShell(ThreadId.make(input.threadId)).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectSetupScriptOperationError({
            ...errorContext,
            operation: "readThread",
            cause,
          }),
      ),
    );
    const fenced = thread?.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin);
    if (fenced && !input.reviewSetupAllowed) return { status: "skipped-for-link" } as const;
    const suppliedProject = input.project;
    const projectById =
      suppliedProject ??
      (input.projectId
        ? yield* projects.getById(ProjectId.make(input.projectId)).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.mapError(
              (cause) =>
                new ProjectSetupScriptOperationError({
                  ...errorContext,
                  operation: "resolveProject",
                  cause,
                }),
            ),
          )
        : null);
    const project =
      suppliedProject ??
      projectById ??
      (input.projectCwd
        ? yield* projects.getByWorkspaceRoot(input.projectCwd).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.mapError(
              (cause) =>
                new ProjectSetupScriptOperationError({
                  ...errorContext,
                  operation: "resolveProject",
                  cause,
                }),
            ),
          )
        : null);

    if (!project) {
      return yield* new ProjectSetupScriptProjectNotFoundError(errorContext);
    }

    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectSetupScriptOperationError({
            ...errorContext,
            operation: "readSettings",
            cause,
          }),
      ),
    );
    const trigger = input.trigger ?? "setup";
    const scripts = resolveProjectScripts(settings, project);
    // Agent, scheduled and MCP launches have no one to import t3.json's setup action, so a
    // project with no action list of its own runs the repository's declared setup.
    const fileSetup = Effect.gen(function* () {
      if (settings.projectSettingsOverrides[project.id]?.defaultProjectScripts !== undefined)
        return undefined;
      const file = yield* projectFileLoader.load(project.workspaceRoot);
      const declared = Option.getOrUndefined(file)?.scripts?.find(
        (candidate) => candidate.runOnWorktreeCreate === true,
      );
      return declared === undefined
        ? undefined
        : buildProjectScript(
            nextProjectScriptId(
              declared.name,
              scripts.map((existing) => existing.id),
            ),
            projectScriptInputFromT3File(declared),
          );
    });
    const script =
      trigger === "settle"
        ? settleProjectScript(scripts)
        : (setupProjectScript(scripts) ?? (yield* fileSetup));
    if (!script) {
      return {
        status: "no-script",
      } as const;
    }
    const permitted = input.reviewSetupAllowed;
    if (fenced || (permitted && !(yield* permitted)))
      return { status: "skipped-for-link" } as const;
    if (trigger === "setup") {
      const shortage = yield* checkWorkspaceDisk([], input.worktreePath);
      if (shortage) {
        return yield* new ProjectSetupDiskFullError({
          reason: "disk_full",
          freeBytes: shortage.freeBytes,
          detail: HostResources.describeDiskShortage(shortage),
        });
      }
    }

    // Earlier settle shells may still run foreground programs; do not type resumed settles into them.
    const terminalId =
      trigger === "settle" || permitted
        ? `${trigger}-${script.id}-${(yield* random.uuidV4()).slice(0, 8)}`
        : `setup-${script.id}`;
    if (
      input.beforeDispatch &&
      !(yield* input.beforeDispatch(script.id, script.command, terminalId))
    ) {
      return yield* new ProjectSetupScriptOperationError({
        ...errorContext,
        operation: "openTerminal",
        cause: "Setup already started or the checkout changed.",
      });
    }
    // A surviving setup shell may still hold a deleted worktree directory or run an earlier setup.
    if (trigger === "setup" && !permitted) {
      const stopped = yield* terminalManager
        .closeAndConfirmStopped({ threadId: input.threadId, terminalId })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectSetupScriptOperationError({
                ...errorContext,
                operation: "openTerminal",
                cause,
              }),
          ),
        );
      if (!stopped) {
        return yield* new ProjectSetupScriptOperationError({
          ...errorContext,
          operation: "openTerminal",
          cause: "An earlier setup terminal could not be confirmed stopped.",
        });
      }
    }
    const cwd = input.worktreePath;
    const env = {
      ...projectScriptRuntimeEnv({
        project: { cwd: project.workspaceRoot },
        worktreePath: input.worktreePath,
      }),
      // Before client attachment, truecolor probes wait for terminal replies nobody can send.
      COLORTERM: "",
      // Project scripts keep the default shell; the preference is for interactive terminals only.
      T3CODE_TERMINAL_SHELL: "",
    };
    const observe: ProjectSetupScriptRunnerInput["observeCompletion"] =
      input.observeCompletion ?? (trigger === "setup" ? {} : undefined);
    const completionToken = observe ? (yield* random.uuidV4()).replaceAll("-", "") : null;
    const echoedWrapperLines: string[] = [];
    // Subscribe before opening so neither startup activity nor the sentinel can race the listeners.
    const observed =
      observe && completionToken
        ? yield* observeTerminalCompletion({
            threadId: input.threadId,
            terminalId,
            sentinel: completionSentinel(completionToken),
            sentinelPattern: completionSentinelPattern(completionToken),
            echoedWrapperLines,
            onOutputLine: observe.onOutputLine,
          })
        : undefined;
    const readiness = yield* watchShellReadiness({
      threadId: input.threadId,
      terminalId,
      onStartupPrompt: observed?.flushPartialLine ?? Effect.void,
    });
    const { completionShell, commandLine, pid, lockFile, envMarker } = yield* Effect.gen(
      function* () {
        const opened = yield* terminalManager
          .open({
            threadId: input.threadId,
            terminalId,
            stopOnSettle: script.stopOnSettle ?? false,
            cwd,
            worktreePath: input.worktreePath,
            env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0" },
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectSetupScriptOperationError({
                  ...errorContext,
                  operation: "openTerminal",
                  cause,
                }),
            ),
          );
        const shell = yield* terminalManager
          .getShell({ threadId: input.threadId, terminalId })
          .pipe(
            Effect.catchTags({ TerminalNotRunningError: () => Effect.succeed(null) }),
            Effect.mapError(
              (cause) =>
                new ProjectSetupScriptOperationError({
                  ...errorContext,
                  operation: "openTerminal",
                  cause,
                }),
            ),
          );
        if (shell === null) {
          yield* observed?.abandon ?? Effect.void;
          return {
            completionShell: null,
            commandLine: null,
            pid: opened.pid,
            lockFile: null,
            envMarker: false,
          };
        }
        const completionShell = resolveCompletionShell(shell);
        let commandLine = script.command;
        let usedLockFile: string | null = null;
        let usedEnvMarker = false;
        if (observe && completionToken && (completionShell !== null || input.observeCompletion)) {
          if (completionShell === null) {
            yield* terminalManager.closeIdle({ threadId: input.threadId, terminalId });
            return yield* new ProjectSetupScriptUnsupportedShellError({ shell });
          }
          usedLockFile = completionShell === "posix" ? (input.setupLockFile ?? null) : null;
          const validToken =
            input.setupAttemptToken && SAFE_ATTEMPT_TOKEN.test(input.setupAttemptToken)
              ? input.setupAttemptToken
              : undefined;
          usedEnvMarker = validToken !== undefined;
          commandLine = wrapCommandForCompletion(
            script.command,
            completionShell,
            completionSentinel(completionToken),
            usedLockFile ?? undefined,
            validToken,
          );
        }
        echoedWrapperLines.push(...commandLine.split("\r").filter((line) => line.length > 0));
        return {
          completionShell,
          commandLine,
          pid: opened.pid,
          lockFile: usedLockFile,
          envMarker: usedEnvMarker,
        };
      },
    ).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          observed?.unsubscribe();
          readiness.unsubscribe();
        }),
      ),
    );

    // Return once the terminal exists so callers can show it while a startup prompt waits.
    // PowerShell and cmd have no line-editor signal.
    const commandWriter = yield* (
      completionShell === "powershell" || completionShell === null
        ? Effect.succeed("ready" as const)
        : readiness.wait
    ).pipe(
      Effect.flatMap((shell) =>
        Effect.gen(function* () {
          if (shell === "exited" || commandLine === null) return;
          if (permitted && !(yield* permitted)) {
            // Closing or abandoning settles the observer, and the completion then interrupts this writer.
            yield* terminalManager
              .closeIdle({ threadId: input.threadId, terminalId })
              .pipe(Effect.andThen(observed?.abandon ?? Effect.void), Effect.uninterruptible);
            return;
          }
          if (
            input.beforeWrite &&
            !(yield* input.beforeWrite(pid, {
              jobControlSafe: completionShell === "posix",
              lockFile,
              envMarker,
            }))
          ) {
            yield* observed?.abandon ?? Effect.void;
            return;
          }
          yield* terminalManager.write({
            threadId: input.threadId,
            terminalId,
            // macOS zsh garbles long typed-ahead multiline input; a live line editor takes it as one paste.
            data: projectScriptTerminalInput(
              shell === "ready" && completionShell === "posix" && commandLine.includes("\r")
                ? `\x1b[200~${commandLine.replaceAll("\r", "\n")}\x1b[201~`
                : commandLine,
            ),
          });
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("project script command was not written", {
          ...errorContext,
          terminalId,
          cause,
        }).pipe(Effect.andThen(observed?.abandon ?? Effect.void)),
      ),
      Effect.ensuring(Effect.sync(() => readiness.unsubscribe())),
      Effect.forkIn(serviceScope),
    );

    // Always observe in serviceScope so an early launch failure cannot leak the terminal listener.
    const completionFiber = observed
      ? yield* observed.completion.pipe(Effect.forkIn(serviceScope, { startImmediately: true }))
      : undefined;
    // Setup can outlive both the launch and its caller. Release the shared disk claims on timeout
    // so a hung terminal frees budget.reserved even while an outer launch holder awaits completion.
    const installReservation =
      trigger === "setup" && observed
        ? yield* observed.awaitDone.pipe(
            Effect.tap(({ exitCode }) =>
              exitCode === 0 ? HostResources.recordWorkspaceInstall : Effect.void,
            ),
            Effect.timeoutOption("15 minutes"),
            Effect.tap((outcome) =>
              Option.isNone(outcome) ? HostResources.releaseWorkspaceDiskReservation : Effect.void,
            ),
            HostResources.withWorkspaceDiskReservation,
            Effect.forkIn(serviceScope, { startImmediately: true }),
          )
        : undefined;
    // Interrupting the writer waits out a running beforeWrite, so the caller's claim is final.
    const stopWriter = Fiber.interrupt(commandWriter).pipe(
      Effect.andThen(Effect.sync(() => readiness.unsubscribe())),
    );
    const stop = stopWriter.pipe(
      Effect.andThen(installReservation ? Fiber.interrupt(installReservation) : Effect.void),
      Effect.andThen(completionFiber ? Fiber.interrupt(completionFiber) : Effect.void),
      Effect.andThen(
        terminalManager.closeAndConfirmStopped({ threadId: input.threadId, terminalId }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not confirm setup terminal stopped", {
              ...errorContext,
              terminalId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        ),
      ),
    );
    const completion = completionFiber
      ? Fiber.join(completionFiber).pipe(
          Effect.tap(() => (installReservation ? Fiber.join(installReservation) : Effect.void)),
          Effect.onInterrupt(() => stop.pipe(Effect.asVoid)),
          Effect.ensuring(stopWriter),
          Effect.tap(({ exitCode }) =>
            exitCode === 0
              ? terminalManager.closeIdle({ threadId: input.threadId, terminalId })
              : Effect.void,
          ),
        )
      : undefined;

    return {
      status: "started",
      scriptId: script.id,
      scriptName: script.name,
      scriptCommand: script.command,
      terminalId,
      cwd,
      async: script.async !== false,
      ...(completion && input.observeCompletion
        ? {
            completion,
            cancel: stop,
          }
        : {}),
    } as const;
  });

  return ProjectSetupScriptRunner.of({
    runForThread: Effect.fn("ProjectSetupScriptRunner.runForThread")((input) =>
      HostResources.withWorkspaceDiskReservation(runForThread(input)),
    ),
  });
});

export const layer = Layer.effect(ProjectSetupScriptRunner, make);
