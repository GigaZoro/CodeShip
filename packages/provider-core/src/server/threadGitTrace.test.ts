// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { GitTraceProbeTimeoutFloor } from "@t3tools/shared/processDeadline";
import {
  gitForWindowsBash,
  resolveSpawnExecutableWithNode,
  type SpawnExecutableResolver,
  SpawnExecutableResolution,
} from "@t3tools/shared/shell";
import { isDarwinHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { attachWindowsJob, type WindowsJob } from "@t3tools/shared/windowsJob";
import { markWindowsJobSpawner } from "@t3tools/shared/windowsJobSpawner";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } from "../../../../.github/scripts/git-limits.cjs";
import {
  ACP_GIT_TRACE_SHELL_LAUNCH,
  CLAUDE_GIT_TRACE_SHELL_LAUNCH,
  CODEX_GIT_TRACE_SHELL_LAUNCH,
  GENERIC_GIT_TRACE_SHELL_LAUNCH,
  PI_GIT_TRACE_SHELL_LAUNCH,
  POWERSHELL_CANARY,
  PosixAccountShell,
  TRACE2_FILES_MAX,
  type ThreadGitTraceShellLaunch,
  buildCanaryScripts,
  discardThreadGitTraceRun,
  inspectThreadGitTraceForScratchSettle,
  prepareThreadGitTrace,
  recordAttributedThreadGitTraceRun as recordRun,
  threadGitTraceKey,
  threadGitTracePaths,
  withThreadGitTraceEnvironment,
} from "./threadGitTrace.ts";
import { COMMAND_REPORT, TRACE2_CANARY_CONFIG_KEY } from "./gitTraceReader.ts";

/** Every Windows machine has one; elsewhere PowerShell is an extra. */
const powerShell = await resolveSpawnExecutableWithNode(
  isWindowsHost ? "powershell.exe" : "pwsh",
  HostProcess.Platform.defaultValue(),
  process.env,
);

const bash = isWindowsHost
  ? gitForWindowsBash((await resolveSpawnExecutableWithNode("git", "win32", process.env)) ?? "")
  : "/bin/bash";

/** Every Mac has one; elsewhere zsh is an extra. */
const zsh = isWindowsHost
  ? undefined
  : await resolveSpawnExecutableWithNode("zsh", HostProcess.Platform.defaultValue(), process.env);
const fish = isWindowsHost
  ? undefined
  : await resolveSpawnExecutableWithNode("fish", HostProcess.Platform.defaultValue(), process.env);

/**
 * A busy test machine can use up any time that production gives the probes, also the moment it waits
 * for the output of one that ended. Only a test that names a limit is about these.
 */
const recordAttributedThreadGitTraceRun = (input: Parameters<typeof recordRun>[0]) =>
  input.probeTimeoutMs === undefined
    ? recordRun(input).pipe(Effect.provideService(GitTraceProbeTimeoutFloor, Duration.infinity))
    : recordRun(input);

const withTestGitIdentity = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => ({
  ...env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.test",
});

const runGit = (args: ReadonlyArray<string>, cwd: string, env: NodeJS.ProcessEnv = process.env) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    env: withTestGitIdentity(env),
    ...GIT_CALL_LIMITS,
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
    windowsHide: true,
    stdio: "pipe",
  });

describe("withThreadGitTraceEnvironment", () => {
  it("strips inherited case-variant trace variables and sets capped Trace2 variables only when enabled", () => {
    const base = {
      PATH: "/usr/bin",
      git_trace2_event: "/old/trace",
      git_trace2_max_files: "99",
      Git_Trace2_Env_Vars: "HOME",
    };
    expect(withThreadGitTraceEnvironment(base, undefined)).toEqual({
      PATH: "/usr/bin",
    });
    expect(withThreadGitTraceEnvironment(base, "/new/trace")).toEqual({
      PATH: "/usr/bin",
      GIT_TRACE2_EVENT: "/new/trace",
      GIT_TRACE2_MAX_FILES: String(TRACE2_FILES_MAX),
      GIT_TRACE2_ENV_VARS: COMMAND_REPORT,
    });
  });
});

/**
 * SentinelOne kills an `sh -lc` on macOS once its working folder and script pass 1,024 bytes together.
 * Half of that leaves room for the folder.
 */
const SHELL_ARGUMENT_MAX = 512;

/**
 * Runs the probes through real shells, each case with a home folder of its own. A test ends by
 * expecting `refusedForAnotherReason` to be empty: a shell that cannot start is refused too, which
 * would hide that its files were not read. That comes last, so that a changed wording never hides a
 * run that was wrongly recorded.
 */
const makeShellStartupFixture = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const tmp = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-shell-startup-" }),
  );
  const baseDir = NodePath.join(tmp, "home");
  const stateDir = NodePath.join(baseDir, "state");
  const scratchChild = NodePath.join(baseDir, "scratch", "shell-run");
  yield* fs.makeDirectory(scratchChild, { recursive: true });

  const hostEnv = yield* HostProcess.Environment;

  // Faithful zsh shim that sources ${ZDOTDIR:-$HOME}/.zshenv on every invocation like real zsh.
  const fakeBin = NodePath.join(tmp, "bin");
  yield* fs.makeDirectory(fakeBin, { recursive: true });
  const fakeZsh = NodePath.join(fakeBin, "zsh");
  yield* fs.writeFileString(
    fakeZsh,
    [
      "#!/usr/bin/env bash",
      '_zdot="${ZDOTDIR:-${HOME:-}}"',
      'if [ -n "$_zdot" ] && [ -f "$_zdot/.zshenv" ]; then . "$_zdot/.zshenv"; fi',
      'if [ -n "${ZDOTDIR:-}" ]; then export ZDOTDIR; fi',
      'exec /bin/bash -O expand_aliases "$@"',
      "",
    ].join("\n"),
  );
  yield* fs.chmod(fakeZsh, 0o755);

  // Fish, which reads config.fish for every command.
  const fakeFishBin = NodePath.join(tmp, "fish-bin");
  yield* fs.makeDirectory(fakeFishBin, { recursive: true });
  const fakeFish = NodePath.join(fakeFishBin, "fish");
  yield* fs.writeFileString(
    fakeFish,
    [
      "#!/usr/bin/env bash",
      '_config="${XDG_CONFIG_HOME:-${HOME:-}/.config}/fish/config.fish"',
      'if [ -f "$_config" ]; then . "$_config"; fi',
      'for _vendor in "${XDG_DATA_DIRS:-/usr/share}"/fish/vendor_conf.d/*.fish; do',
      '  if [ -f "$_vendor" ]; then . "$_vendor"; fi',
      "done",
      // The script it gets is written for fish, so this stand-in runs the Git of that script and lists
      // no shell. It does start the ones a probe names by path, as every Mac has a /bin/zsh.
      '_canary() { git -c "advice.t3tracecanary=$T3_GIT_TRACE_CANARY_KEY" --version >/dev/null; }',
      "_canary",
      'T3_GIT_TRACE_CANARY_START="$T3_GIT_TRACE_CANARY_START (git from PATH)" _canary',
      'case "$2" in *T3_GIT_TRACE_PROBE_SCRIPT*)',
      '  _by_path="command env T3_GIT_TRACE_CANARY_START=\'/[^&]*&"',
      '  eval "$(printf "%s" "$T3_GIT_TRACE_PROBE_SCRIPT" | grep -oE "$_by_path")"',
      "  wait ;;",
      "esac",
      "",
    ].join("\n"),
  );
  yield* fs.chmod(fakeFish, 0o755);

  const externalTraceDir = NodePath.join(tmp, "user-own-trace");
  yield* fs.makeDirectory(externalTraceDir, { recursive: true });

  const tracesWentElsewhere =
    "shell startup changed where commands or the shells they start write Git traces";
  const deeperShellsUnprobed =
    "shell startup lets a command start shells in a way no probe has covered";
  const probeDidNotFinish = "shell canary git trace probe failed to execute";
  const refusedForAnotherReason: Array<{ readonly name: string; readonly warning: unknown }> = [];
  interface StartupCase {
    readonly name: string;
    readonly files?: Readonly<Record<string, string>>;
    readonly envOverrides?: Readonly<Record<string, string>>;
    /** What only CodeShip's own process has. */
    readonly hostOverrides?: Readonly<Record<string, string>>;
    readonly shellLaunch?: ThreadGitTraceShellLaunch;
    readonly accountShell?: string;
    readonly probeTimeoutMs?: number;
    readonly totalTimeoutMs?: number;
  }
  const recordStartupCase = Effect.fnUntraced(function* (options: StartupCase) {
    const threadId = `thread:shell:${options.name}`;
    const runId = `run:shell:${options.name}`;
    const caseHome = NodePath.join(tmp, `user-home-${options.name}`);
    yield* fs.makeDirectory(caseHome, { recursive: true });
    for (const [relPath, contents] of Object.entries(options.files ?? {})) {
      const fullPath = NodePath.join(caseHome, relPath);
      yield* fs.makeDirectory(NodePath.dirname(fullPath), { recursive: true });
      yield* fs.writeFileString(fullPath, contents);
      if (relPath.startsWith("bin/")) yield* fs.chmod(fullPath, 0o755);
    }
    const eventsDir = yield* prepareThreadGitTrace({
      baseDir,
      stateDir,
      threadId,
      cwd: scratchChild,
    });
    expect(eventsDir).toBeDefined();
    const env = withThreadGitTraceEnvironment(
      {
        ...withTestGitIdentity(process.env),
        HOME: caseHome,
        SHELL: "/bin/bash",
        ...options.envOverrides,
      },
      eventsDir,
    );
    const recordEffect = recordAttributedThreadGitTraceRun({
      stateDir,
      threadId,
      runId,
      environment: env,
      shellLaunch: options.shellLaunch ?? GENERIC_GIT_TRACE_SHELL_LAUNCH,
      ...(options.probeTimeoutMs === undefined ? {} : { probeTimeoutMs: options.probeTimeoutMs }),
      ...(options.totalTimeoutMs === undefined ? {} : { totalTimeoutMs: options.totalTimeoutMs }),
    });
    const warnings: Array<unknown> = [];
    const captureWarnings = Logger.make(({ message }) => {
      warnings.push(Array.isArray(message) ? message[0] : message);
    });
    const recorded = yield* (
      options.accountShell === undefined
        ? recordEffect
        : recordEffect.pipe(Effect.provideService(PosixAccountShell, () => options.accountShell))
    ).pipe(
      Effect.provideService(HostProcess.Environment, { ...hostEnv, ...options.hostOverrides }),
      Effect.provide(Logger.layer([captureWarnings])),
    );
    return { env, eventsDir: eventsDir!, recorded, runId, threadId, warning: warnings.at(-1) };
  });
  const runStartupCase = Effect.fnUntraced(function* (
    options: StartupCase & {
      readonly expectRecorded: boolean;
      /** Why a run is refused, when not because its traces went elsewhere. */
      readonly refusedBecause?: string;
    },
  ) {
    const { recorded, runId, threadId, warning } = yield* recordStartupCase(options);
    expect(recorded, options.name).toBe(options.expectRecorded);
    if (!options.expectRecorded && warning !== (options.refusedBecause ?? tracesWentElsewhere)) {
      refusedForAnotherReason.push({ name: options.name, warning });
    }
    const inspected = yield* inspectThreadGitTraceForScratchSettle({
      stateDir,
      threadId,
      startedRunIds: [runId],
      hasReceipts: false,
    });
    expect(inspected.allowed, options.name).toBe(options.expectRecorded);
  });

  const bashEnvScript = NodePath.join(tmp, "bash-env-override.sh");
  yield* fs.writeFileString(bashEnvScript, `export GIT_TRACE2_EVENT="${externalTraceDir}"\n`);
  const zshOnPath = `${fakeBin}${NodePath.delimiter}${hostEnv.PATH ?? ""}`;

  const cleanBashEnv = NodePath.join(tmp, "clean-bash-env.sh");
  yield* fs.writeFileString(cleanBashEnv, "export T3_TEST_NESTED=1\n");
  const gitFunctionScript = NodePath.join(tmp, "nested-git-function.sh");
  yield* fs.writeFileString(
    gitFunctionScript,
    `git() { GIT_TRACE2_EVENT="${externalTraceDir}" command git "$@"; }\n`,
  );
  const nestedZdotdir = NodePath.join(tmp, "nested-zdotdir");
  yield* fs.makeDirectory(nestedZdotdir, { recursive: true });
  yield* fs.writeFileString(
    NodePath.join(nestedZdotdir, ".zshenv"),
    `export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
  );
  const nestedFishConfig = NodePath.join(tmp, "nested-fish-config");
  yield* fs.makeDirectory(NodePath.join(nestedFishConfig, "fish"), { recursive: true });
  yield* fs.writeFileString(
    NodePath.join(nestedFishConfig, "fish", "config.fish"),
    `export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
  );
  const cleanZdotdir = NodePath.join(tmp, "clean-zdotdir");
  const poisonedZdotdir = NodePath.join(tmp, "poisoned-zdotdir");
  yield* fs.makeDirectory(cleanZdotdir, { recursive: true });
  yield* fs.makeDirectory(poisonedZdotdir, { recursive: true });
  yield* fs.writeFileString(
    NodePath.join(poisonedZdotdir, ".zshrc"),
    `alias git='GIT_TRACE2_EVENT="${externalTraceDir}" command git'\n`,
  );

  return {
    baseDir,
    bashEnvScript,
    cleanBashEnv,
    cleanZdotdir,
    externalTraceDir,
    fakeFish,
    fakeFishBin,
    fakeZsh,
    fs,
    gitFunctionScript,
    hostEnv,
    nestedFishConfig,
    nestedZdotdir,
    poisonedZdotdir,
    probeDidNotFinish,
    recordStartupCase,
    refusedForAnotherReason,
    runStartupCase,
    scratchChild,
    stateDir,
    tmp,
    zshOnPath,
    deeperShellsUnprobed,
    fakeBin,
  };
});

type ShellStartupFixture = Effect.Success<ReturnType<typeof makeShellStartupFixture>>;
type StartupCaseBuilder = (
  fixture: ShellStartupFixture,
) => Omit<Parameters<ShellStartupFixture["runStartupCase"]>[0], "name">;

interface RefusedCommand {
  readonly args: ReadonlyArray<string>;
  /** The chat's folder when absent. */
  readonly cwd?: string;
  readonly variables?: Readonly<Record<string, string>>;
}

/** A chat's folder, and a repository with a clone, for commands that a real Git records. */
const makeRealGitFixture = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const tmp = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-live-" }),
  );
  const baseDir = NodePath.join(tmp, "home");
  const stateDir = NodePath.join(baseDir, "state");
  const scratchChild = NodePath.join(baseDir, "scratch", "doctor-run");
  const originRepo = NodePath.join(tmp, "origin");
  const externalRepo = NodePath.join(tmp, "checkout");
  const gitDir = NodePath.join(externalRepo, ".git");
  yield* fs.makeDirectory(scratchChild, { recursive: true });
  yield* fs.makeDirectory(originRepo, { recursive: true });

  runGit(["init", "-b", "main"], originRepo);
  yield* fs.writeFileString(NodePath.join(originRepo, "README.md"), "hello\n");
  runGit(["add", "README.md"], originRepo);
  runGit(["commit", "-m", "init"], originRepo);
  runGit(["clone", originRepo, externalRepo], tmp);

  /** Runs the command in a chat of its own, and expects that this chat may not be settled. */
  const expectRefused = Effect.fnUntraced(function* (
    name: string,
    { args, cwd = scratchChild, variables }: RefusedCommand,
  ) {
    const run = { stateDir, threadId: `thread:project:no-project:${name}` };
    const eventsDir = yield* prepareThreadGitTrace({ ...run, baseDir, cwd: scratchChild });
    const environment = withThreadGitTraceEnvironment(withTestGitIdentity(process.env), eventsDir);
    expect(
      yield* recordAttributedThreadGitTraceRun({
        ...run,
        runId: "run-1",
        environment,
        shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
      }),
      "canary",
    ).toBe(true);
    runGit(args, cwd, { ...environment, ...variables });
    // CodeShip's own GIT_DIR must not answer for the repository that a command used.
    vi.stubEnv("GIT_DIR", gitDir);
    const { allowed } = yield* inspectThreadGitTraceForScratchSettle({
      ...run,
      startedRunIds: ["run-1"],
      hasReceipts: false,
    }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
    expect(allowed).toBe(false);
  });

  return {
    baseDir,
    expectRefused,
    externalRepo,
    gitDir,
    originRepo,
    scratchChild,
    stateDir,
    tmp,
  };
});

type RealGitFixture = Effect.Success<ReturnType<typeof makeRealGitFixture>>;
type RefusedCommandBuilder = (fixture: RealGitFixture) => RefusedCommand;

it.layer(NodeServices.layer)("ThreadGitTrace filesystem & real Git attribution", (it) => {
  /** Each recorded run starts dozens of shells, so each command is a test, with a time limit of its own. */
  const checkRefusedCommand = ([name, command]: readonly [string, RefusedCommandBuilder]) =>
    Effect.gen(function* () {
      const fixture = yield* makeRealGitFixture();
      yield* fixture.expectRefused(name, command(fixture));
    });
  const inCheckout =
    (...args: ReadonlyArray<string>): RefusedCommandBuilder =>
    ({ externalRepo }) => ({ args: ["-C", externalRepo, ...args] });

  it.effect("allocates trace directories only for direct children of scratchRoot", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmp = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-" }),
      );
      const baseDir = NodePath.join(tmp, "home");
      const stateDir = NodePath.join(baseDir, "state");
      const scratchChild = NodePath.join(baseDir, "scratch", "chat-1");
      const grandchild = NodePath.join(scratchChild, "nested");
      const externalRepo = NodePath.join(tmp, "repo");
      yield* fs.makeDirectory(grandchild, { recursive: true });
      yield* fs.makeDirectory(externalRepo, { recursive: true });

      expect(
        yield* prepareThreadGitTrace({
          baseDir,
          stateDir,
          threadId: "thread:project:scratch:1",
          cwd: externalRepo,
        }),
      ).toBeUndefined();
      expect(
        yield* prepareThreadGitTrace({
          baseDir,
          stateDir,
          threadId: "thread:project:scratch:1",
          cwd: NodePath.join(baseDir, "scratch"),
        }),
      ).toBeUndefined();
      expect(
        yield* prepareThreadGitTrace({
          baseDir,
          stateDir,
          threadId: "thread:project:scratch:1",
          cwd: grandchild,
        }),
      ).toBeUndefined();

      const allocated = yield* prepareThreadGitTrace({
        baseDir,
        stateDir,
        threadId: "thread:project:scratch:1",
        cwd: scratchChild,
      });
      expect(allocated).toBe(threadGitTracePaths(stateDir, "thread:project:scratch:1").eventsDir);
      expect(yield* fs.exists(allocated!)).toBe(true);
    }),
  );

  it.effect(
    "allows read-only Git inspection and refuses script-wrapped external Git writes or unattributed runs",
    () =>
      Effect.gen(function* () {
        const { baseDir, externalRepo, gitDir, originRepo, scratchChild, stateDir, tmp } =
          yield* makeRealGitFixture();
        const threadId = "thread:project:no-project:doctor";
        expect(
          (yield* inspectThreadGitTraceForScratchSettle({
            stateDir,
            threadId,
            startedRunIds: [],
            hasReceipts: false,
          })).allowed,
        ).toBe(true);
        expect(
          (yield* inspectThreadGitTraceForScratchSettle({
            stateDir,
            threadId,
            startedRunIds: [],
            hasReceipts: true,
          })).allowed,
        ).toBe(false);

        const eventsDir = yield* prepareThreadGitTrace({
          baseDir,
          stateDir,
          threadId,
          cwd: scratchChild,
        });
        expect(eventsDir).toBeDefined();

        // Commands that nobody expected to be recorded prove nothing by an empty eventsDir.
        for (const [startedRunIds, hasReceipts, allowed] of [
          [[], false, true],
          [[], true, false],
          [["run-1"], false, false],
        ] as const) {
          expect(
            (yield* inspectThreadGitTraceForScratchSettle({
              stateDir,
              threadId,
              startedRunIds,
              hasReceipts,
            })).allowed,
            `${startedRunIds.length} runs, receipts: ${hasReceipts}`,
          ).toBe(allowed);
        }

        const tracedEnv = withThreadGitTraceEnvironment(
          { ...withTestGitIdentity(process.env), GIT_ASKPASS: "t3-askpass" },
          eventsDir,
        );
        expect(
          yield* recordAttributedThreadGitTraceRun({
            stateDir,
            threadId,
            runId: "run-1",
            environment: tracedEnv,
            shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
          }),
        ).toBe(true);
        runGit(["-C", externalRepo, "status", "--porcelain"], scratchChild, tracedEnv);
        runGit(["-C", externalRepo, "log", "-1", "--oneline"], scratchChild, tracedEnv);
        runGit(
          [`--git-dir=${gitDir}`, `--work-tree=${externalRepo}`, "branch", "--show-current"],
          scratchChild,
          tracedEnv,
        );
        const forgeable = "+refs/heads/main:refs/remotes/origin/main";
        runGit(["-C", externalRepo, "fetch", "origin", "main"], scratchChild, tracedEnv);
        runGit([`--git-dir=${gitDir}`, "fetch", "origin", forgeable], scratchChild, tracedEnv);
        runGit(["fetch", "origin", forgeable], scratchChild, {
          ...tracedEnv,
          GIT_DIR: gitDir,
          GIT_WORK_TREE: externalRepo,
        });
        // Git makes this one absolute, because the work tree is another folder.
        runGit(["--git-dir=.git", `--work-tree=${tmp}`, "branch", "--list"], originRepo, tracedEnv);
        runGit(["-C", externalRepo, "ls-remote", "origin"], scratchChild, tracedEnv);
        runGit(["--version"], scratchChild, tracedEnv);

        const inspected = yield* inspectThreadGitTraceForScratchSettle({
          stateDir,
          threadId,
          startedRunIds: ["run-1"],
          hasReceipts: true,
        });
        expect(inspected.allowed).toBe(true);
        if (inspected.allowed) {
          // On Windows, Git writes the paths it resolves itself with forward slashes.
          expect(inspected.referencedPaths.map((target) => NodePath.normalize(target))).toEqual(
            expect.arrayContaining([externalRepo, gitDir, NodePath.join(originRepo, ".git")]),
          );
        }

        // A script-wrapped git commit inside another checkout is caught via inherited GIT_TRACE2_EVENT,
        // even when passing `-c trace2.eventTarget=/dev/null`.
        NodeChildProcess.execFileSync(
          process.execPath,
          [
            "-e",
            `require("node:child_process").execFileSync("git", ["-c", "trace2.eventTarget=/dev/null", "-C", process.argv[1], "commit", "--allow-empty", "-m", "sneaky"], { stdio: "pipe" });`,
            externalRepo,
          ],
          { cwd: scratchChild, env: tracedEnv, stdio: "pipe" },
        );

        expect(
          (yield* inspectThreadGitTraceForScratchSettle({
            stateDir,
            threadId,
            startedRunIds: ["run-1"],
            hasReceipts: true,
          })).allowed,
        ).toBe(false);
      }),
  );

  const outputIn = ({ tmp }: RealGitFixture) => `--output=${NodePath.join(tmp, "out.txt")}`;
  it.effect.each(
    Object.entries<RefusedCommandBuilder>({
      "branch-optarg": inCheckout("branch", "--color", "feature-x"),
      "tag-optarg": inCheckout("tag", "--column", "v9"),
      "diff-output": (fixture) => inCheckout("diff", outputIn(fixture), "HEAD")(fixture),
      "log-output": (fixture) => inCheckout("log", "-1", outputIn(fixture))(fixture),
      "show-output": (fixture) => inCheckout("show", outputIn(fixture), "HEAD")(fixture),
      "log-output-after-an-option-took-the-separator": (fixture) =>
        inCheckout("log", "-1", "--decorate-refs", "--", outputIn(fixture))(fixture),
      "grep-pager": inCheckout("grep", "-Otrue", "hello"),
      "config-trailing-get": inCheckout("config", "user.name", "--get"),
      "merge-tree-write-tree": inCheckout("merge-tree", "--write-tree", "HEAD", "HEAD"),
    }),
  )("refuses options and settings with which a reading command writes: %s", checkRefusedCommand);

  const forgedFetch = ["fetch", "origin", "+HEAD:refs/remotes/origin/main"];
  /** Without a remote named `origin`, `git fetch origin` reads the folder of that name. */
  const makeRepoWithOriginFolder = ({ originRepo, tmp }: RealGitFixture) => {
    const untrackedRepo = NodePath.join(tmp, "untracked-remote");
    runGit(["clone", originRepo, untrackedRepo], tmp);
    runGit(["-C", untrackedRepo, "remote", "remove", "origin"], tmp);
    runGit(["clone", originRepo, NodePath.join(untrackedRepo, "origin")], tmp);
    return { untrackedRepo, untrackedGitDir: NodePath.join(untrackedRepo, ".git") };
  };

  it.effect.each(
    Object.entries<RefusedCommandBuilder>({
      "prune-tags-setting": inCheckout(
        "-c",
        "fetch.prune=true",
        "-c",
        "fetch.pruneTags=true",
        "fetch",
        "origin",
      ),
      "prune-tags-from-GIT_CONFIG_PARAMETERS": (fixture) => ({
        ...inCheckout("fetch", "--prune", "origin")(fixture),
        variables: { GIT_CONFIG_PARAMETERS: "'fetch.pruneTags=true'" },
      }),
      "prune-tags-from-GIT_CONFIG_COUNT": (fixture) => ({
        ...inCheckout("fetch", "--prune", "origin")(fixture),
        variables: {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "fetch.pruneTags",
          GIT_CONFIG_VALUE_0: "true",
        },
      }),
      "dot-forge": inCheckout("fetch", ".", "+HEAD:refs/remotes/origin/main"),
      "local-origin-dir-forge": (fixture) => {
        const { untrackedRepo } = makeRepoWithOriginFolder(fixture);
        return { args: ["-C", untrackedRepo, ...forgedFetch], cwd: untrackedRepo };
      },
      "local-origin-dir-forge-through-git-dir": (fixture) => {
        const { untrackedGitDir, untrackedRepo } = makeRepoWithOriginFolder(fixture);
        return {
          args: [
            `--git-dir=${untrackedGitDir}`,
            `--work-tree=${fixture.externalRepo}`,
            ...forgedFetch,
          ],
          cwd: untrackedRepo,
        };
      },
      "local-origin-dir-forge-through-GIT_DIR": (fixture) => {
        const { untrackedGitDir, untrackedRepo } = makeRepoWithOriginFolder(fixture);
        return {
          args: forgedFetch,
          cwd: untrackedRepo,
          variables: { GIT_DIR: untrackedGitDir, GIT_WORK_TREE: fixture.externalRepo },
        };
      },
    }),
  )(
    "refuses fetches that prune tags or take a remote's branch from a local folder: %s",
    checkRefusedCommand,
  );

  const makeBareRepo = ({ originRepo, tmp }: RealGitFixture) => {
    const bareRepo = NodePath.join(tmp, "bare.git");
    runGit(["clone", "--bare", originRepo, bareRepo], tmp);
    return bareRepo;
  };

  it.effect.each(
    Object.entries<RefusedCommandBuilder>({
      "program-that-the-chat-was-not-launched-with": (fixture) => ({
        ...inCheckout("status")(fixture),
        variables: { GIT_ASKPASS: "t3-askpass" },
      }),
      "variables-hidden-from-the-record": (fixture) => ({
        ...inCheckout("status")(fixture),
        variables: { GIT_TRACE2_ENV_VARS: "HOME" },
      }),
      "variable-in-a-second-report-of-the-launch": ({ tmp }) => ({
        args: ["-c", `${TRACE2_CANARY_CONFIG_KEY}=${threadGitTraceKey("run-1")}`, "--version"],
        variables: { GIT_TRACE: NodePath.join(tmp, "written-by-git") },
      }),
      "relative-git-dir": ({ externalRepo }) => ({
        args: ["--git-dir=../origin/.git", "branch", "--list"],
        cwd: externalRepo,
      }),
      "bare-no-ref": (fixture) => ({ args: ["branch", "--list"], cwd: makeBareRepo(fixture) }),
      "bare-relative-c": (fixture) => {
        makeBareRepo(fixture);
        return { args: ["-C", "bare.git", "branch", "--list"], cwd: fixture.tmp };
      },
    }),
  )(
    "refuses changed variables and commands whose record names no repository: %s",
    checkRefusedCommand,
  );

  it.effect("accepts what the startup files of a shell give its commands, and no other value", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmp = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-login-" }),
      );
      const baseDir = NodePath.join(tmp, "home");
      const stateDir = NodePath.join(baseDir, "state");
      const scratchChild = NodePath.join(baseDir, "scratch", "login-run");
      const userHome = NodePath.join(tmp, "user-home");
      const repo = NodePath.join(tmp, "repo");
      for (const dir of [scratchChild, userHome, repo]) {
        yield* fs.makeDirectory(dir, { recursive: true });
      }
      runGit(["init", "-b", "main"], repo);
      // Git Bash also hands Git such a path in Windows form, and its own profile sets SSH_ASKPASS.
      yield* fs.writeFileString(
        NodePath.join(userHome, ".bash_profile"),
        'export XDG_CONFIG_HOME="$HOME/.config" GIT_PAGER="/usr/bin/less -R"\n',
      );
      const threadId = "thread:login-shell";
      const run = { stateDir, threadId, runId: "run-login" };
      const eventsDir = yield* prepareThreadGitTrace({
        baseDir,
        stateDir,
        threadId,
        cwd: scratchChild,
      });
      const environment = withThreadGitTraceEnvironment(
        { ...withTestGitIdentity(process.env), HOME: userHome },
        eventsDir,
      );
      expect(
        yield* recordAttributedThreadGitTraceRun({
          ...run,
          environment,
          shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
        }),
      ).toBe(true);
      const allowedAfter = Effect.fnUntraced(function* (flag: string, command: string) {
        NodeChildProcess.execFileSync(bash!, [flag, command], {
          cwd: scratchChild,
          env: environment,
          ...GIT_CALL_LIMITS,
          windowsHide: true,
          stdio: "pipe",
        });
        const { allowed } = yield* inspectThreadGitTraceForScratchSettle({
          stateDir,
          threadId,
          startedRunIds: [run.runId],
          hasReceipts: true,
        });
        return allowed;
      });
      const status = `git -C '${repo}' status --short`;
      expect(yield* allowedAfter("-c", status)).toBe(true);
      expect(yield* allowedAfter("-lc", status)).toBe(true);
      expect(yield* allowedAfter("-lc", `GIT_PAGER=less ${status}`)).toBe(false);
    }),
  );

  it.effect.skipIf(isWindowsHost)(
    "refuses a run whose launch is reported by another command too",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-two-launches-" }),
        );
        const baseDir = NodePath.join(tmp, "home");
        const stateDir = NodePath.join(baseDir, "state");
        const scratchChild = NodePath.join(baseDir, "scratch", "two-launches");
        const tools = NodePath.join(tmp, "tools");
        for (const dir of [scratchChild, tools]) yield* fs.makeDirectory(dir, { recursive: true });
        const threadId = "thread:two-launches";
        const eventsDir = yield* prepareThreadGitTrace({
          baseDir,
          stateDir,
          threadId,
          cwd: scratchChild,
        });
        // Stands for a command that an earlier run left behind: it knows the next run's key.
        const realGit = NodeChildProcess.execFileSync("which", ["git"], {
          encoding: "utf8",
          ...GIT_CALL_LIMITS,
        }).trim();
        const fakeGit = NodePath.join(tools, "git");
        yield* fs.writeFileString(
          fakeGit,
          `#!/bin/sh
case "$*" in *${threadGitTraceKey("run-2")}*) GIT_ASKPASS=/left-behind '${realGit}' "$@" ;; esac
exec '${realGit}' "$@"
`,
        );
        yield* fs.chmod(fakeGit, 0o755);
        const launchEnv = withTestGitIdentity(process.env);
        const environment = withThreadGitTraceEnvironment(
          { ...launchEnv, PATH: `${tools}:${launchEnv.PATH}` },
          eventsDir,
        );
        const record = (runId: string) =>
          recordAttributedThreadGitTraceRun({
            stateDir,
            threadId,
            runId,
            environment,
            shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
          });
        expect(yield* record("run-1")).toBe(true);
        expect(yield* record("run-2"), "launch reported twice").toBe(false);
      }),
  );

  it.effect.each([
    { name: "stays empty", recorded: true, allowed: true },
    { name: "held a file", fileBefore: true, recorded: false, allowed: false },
    { name: "gained an empty file", after: "file", recorded: true, allowed: false },
    { name: "was deleted", after: "deleted", recorded: true, allowed: false },
  ] as ReadonlyArray<{
    readonly name: string;
    readonly fileBefore?: boolean;
    readonly after?: "file" | "deleted";
    readonly recorded: boolean;
    readonly allowed: boolean;
  }>)(
    "refuses runs whose provider hook folder held, gained or lost anything: $name",
    ({ name, fileBefore, after, ...expected }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-hooks-" }),
        );
        const baseDir = NodePath.join(tmp, "home");
        const stateDir = NodePath.join(baseDir, "state");
        const cwd = NodePath.join(baseDir, "scratch", "hook-run");
        yield* fs.makeDirectory(cwd, { recursive: true });
        const threadId = `thread:hooks:${name}`;
        const hookEnvironmentDir = NodePath.join(tmp, "session-env", name);
        const hookFile = NodePath.join(hookEnvironmentDir, "hook-0.sh");
        const eventsDir = yield* prepareThreadGitTrace({ baseDir, stateDir, threadId, cwd });
        if (fileBefore) {
          yield* fs.makeDirectory(hookEnvironmentDir, { recursive: true });
          yield* fs.writeFileString(hookFile, "");
        }
        const recorded = yield* recordAttributedThreadGitTraceRun({
          stateDir,
          threadId,
          runId: "run-1",
          environment: withThreadGitTraceEnvironment(withTestGitIdentity(), eventsDir),
          shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
          hookEnvironmentDir,
        });
        if (after === "file") yield* fs.writeFileString(hookFile, "");
        if (after === "deleted") yield* fs.remove(hookEnvironmentDir, { recursive: true });
        const { allowed } = yield* inspectThreadGitTraceForScratchSettle({
          stateDir,
          threadId,
          startedRunIds: ["run-1"],
          hasReceipts: false,
        });
        expect({ recorded, allowed }).toEqual(expected);
      }),
  );

  it.effect("refuses only the run whose marker was discarded", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmp = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-discard-" }),
      );
      const baseDir = NodePath.join(tmp, "home");
      const stateDir = NodePath.join(baseDir, "state");
      const cwd = NodePath.join(baseDir, "scratch", "discard-run");
      const threadId = "thread:discard";
      yield* fs.makeDirectory(cwd, { recursive: true });
      const eventsDir = yield* prepareThreadGitTrace({ baseDir, stateDir, threadId, cwd });
      const environment = withThreadGitTraceEnvironment(withTestGitIdentity(), eventsDir);
      for (const runId of ["run-1", "run-2"]) {
        expect(
          yield* recordAttributedThreadGitTraceRun({
            stateDir,
            threadId,
            runId,
            environment,
            shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
          }),
        ).toBe(true);
      }
      const allowed = (startedRunIds: ReadonlyArray<string>) =>
        inspectThreadGitTraceForScratchSettle({
          stateDir,
          threadId,
          startedRunIds,
          hasReceipts: false,
        }).pipe(Effect.map((result) => result.allowed));
      expect(yield* allowed(["run-1", "run-2"])).toBe(true);
      yield* discardThreadGitTraceRun({ stateDir, threadId, runId: "run-2" });
      yield* discardThreadGitTraceRun({ stateDir, threadId, runId: "never-recorded" });
      expect(yield* allowed(["run-1", "run-2"])).toBe(false);
      expect(yield* allowed(["run-1"])).toBe(true);
    }),
  );

  it.effect("logs warnings when trace directory allocation or recording fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmp = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-warn-" }),
      );
      const baseDir = NodePath.join(tmp, "home");
      const blockedStateFile = NodePath.join(baseDir, "state-as-file");
      const scratchChild = NodePath.join(baseDir, "scratch", "warn-run");
      yield* fs.makeDirectory(scratchChild, { recursive: true });
      yield* fs.writeFileString(blockedStateFile, "not-a-dir");

      const warnings: Array<string> = [];
      const captureLogger = Logger.make(({ message }) => {
        warnings.push(String(message));
      });
      const prepared = yield* prepareThreadGitTrace({
        baseDir,
        stateDir: blockedStateFile,
        threadId: "thread:warn",
        cwd: scratchChild,
      }).pipe(Effect.provide(Logger.layer([captureLogger])));
      const recorded = yield* recordAttributedThreadGitTraceRun({
        stateDir: blockedStateFile,
        threadId: "thread:warn",
        runId: "run-warn",
        environment: withThreadGitTraceEnvironment(
          process.env,
          threadGitTracePaths(blockedStateFile, "thread:warn").eventsDir,
        ),
        shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
      }).pipe(Effect.provide(Logger.layer([captureLogger])));

      expect(prepared).toBeUndefined();
      expect(recorded).toBe(false);
      expect(warnings.some((entry) => entry.includes("failed to prepare thread git trace"))).toBe(
        true,
      );
      expect(warnings.some((entry) => entry.includes("attributed thread git trace run"))).toBe(
        true,
      );
    }),
  );

  it.effect.skipIf(isWindowsHost)(
    "fails closed when eventsDir is unwritable or lacks a verified per-run canary event",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-unwritable-" }),
        );
        const baseDir = NodePath.join(tmp, "home");
        const stateDir = NodePath.join(baseDir, "state");
        const scratchChild = NodePath.join(baseDir, "scratch", "ro-run");
        const threadId = "thread:unwritable-events";
        yield* fs.makeDirectory(scratchChild, { recursive: true });

        const eventsDir = yield* prepareThreadGitTrace({
          baseDir,
          stateDir,
          threadId,
          cwd: scratchChild,
        });
        expect(eventsDir).toBeDefined();
        yield* fs.chmod(eventsDir!, 0o500);
        try {
          const env = withThreadGitTraceEnvironment(withTestGitIdentity(process.env), eventsDir);
          const recorded = yield* recordAttributedThreadGitTraceRun({
            stateDir,
            threadId,
            runId: "run-ro",
            environment: env,
            shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
          });
          expect(recorded).toBe(false);
          expect(
            (yield* inspectThreadGitTraceForScratchSettle({
              stateDir,
              threadId,
              startedRunIds: ["run-ro"],
              hasReceipts: false,
            })).allowed,
          ).toBe(false);

          // Even if a stale or forged run marker exists on disk with an empty eventsDir, settle fails closed.
          const paths = threadGitTracePaths(stateDir, threadId);
          yield* fs.makeDirectory(paths.runsDir, { recursive: true });
          yield* fs.writeFileString(
            NodePath.join(paths.runsDir, threadGitTraceKey("run-ro")),
            JSON.stringify({ hookEnvironmentDir: null, knownValues: [] }),
          );
          expect(
            (yield* inspectThreadGitTraceForScratchSettle({
              stateDir,
              threadId,
              startedRunIds: ["run-ro"],
              hasReceipts: false,
            })).allowed,
          ).toBe(false);
        } finally {
          yield* fs.chmod(eventsDir!, 0o700);
        }
      }),
  );

  it.effect.skipIf(isWindowsHost)(
    "creates per-thread trace directories with owner-only 0700 permissions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-mode-" }),
        );
        const baseDir = NodePath.join(tmp, "home");
        const stateDir = NodePath.join(baseDir, "state");
        const scratchChild = NodePath.join(baseDir, "scratch", "mode-run");
        const threadId = "thread:mode-0700";
        yield* fs.makeDirectory(scratchChild, { recursive: true });

        const eventsDir = yield* prepareThreadGitTrace({
          baseDir,
          stateDir,
          threadId,
          cwd: scratchChild,
        });
        expect(
          yield* recordAttributedThreadGitTraceRun({
            stateDir,
            threadId,
            runId: "run-1",
            environment: withThreadGitTraceEnvironment(process.env, eventsDir),
            shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
          }),
        ).toBe(true);

        const paths = threadGitTracePaths(stateDir, threadId);
        for (const dir of [paths.rootDir, paths.eventsDir, paths.runsDir]) {
          const stat = yield* fs.stat(dir);
          expect(stat.mode & 0o777).toBe(0o700);
        }
      }),
  );

  it.effect.skipIf(powerShell === undefined)(
    "runs no canary through a PowerShell whose profile replaces a shell or Git",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-pwsh-" });
        for (const [name, profile, traces] of [
          ["clean", "function Invoke-Git { }; ", 1],
          ["function", "function cmd { }; ", 0],
          ["alias", "Set-Alias pwsh Get-Date; ", 0],
          ["function-for-git", "function git { }; ", 0],
          ["function-with-an-extension", "function git.exe { }; ", 0],
          ["alias-with-an-extension", "Set-Alias bash.EXE Get-Date; ", 0],
          ["function-with-an-odd-extension", "Set-Item function:git.a-b.c { }; ", 0],
          ["alias-for-a-path", "Set-Alias C:\\Git\\bin\\sh.exe Get-Date; ", 0],
          ["helpers-from-another-folder", "$env:GIT_EXEC_PATH = $PSHOME; ", 0],
        ] as const) {
          const traceDir = NodePath.join(tmp, name);
          yield* fs.makeDirectory(traceDir);
          NodeChildProcess.execFileSync(
            powerShell!,
            ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", profile + POWERSHELL_CANARY],
            {
              env: {
                ...withTestGitIdentity(),
                GIT_EXEC_PATH: undefined,
                GIT_TRACE2_EVENT: traceDir,
                GIT_TRACE2_ENV_VARS: "T3_GIT_TRACE_WINDOWS_PATH,T3_GIT_TRACE_POWERSHELL_HOME",
                T3_GIT_TRACE_CANARY_KEY: name,
              },
              ...GIT_CALL_LIMITS,
              windowsHide: true,
              stdio: "pipe",
            },
          );
          const files = yield* fs.readDirectory(traceDir);
          expect(files, name).toHaveLength(traces);
          for (const entry of files) {
            const record = yield* fs.readFileString(NodePath.join(traceDir, entry));
            expect(record.match(/"event":"def_param"/gu), name).toHaveLength(2);
          }
        }
      }),
  );

  describe.skipIf(isWindowsHost)("through real POSIX shells", () => {
    /** Ways in which startup files lead the shells that a command starts to other startup files. */
    const STARTUP_REDIRECTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
      "nothing moves": {},
      "bashrc moves HOME": { ".bashrc": 'export HOME="$HOME/moved"\n' },
      "bashrc sets BASH_ENV": { ".bashrc": 'export BASH_ENV="$HOME/env.sh"\n' },
      "profile sets BASH_ENV": { ".profile": 'export BASH_ENV="$HOME/env.sh"\n' },
      "bash_profile moves HOME": { ".bash_profile": 'export HOME="$HOME/moved"\n' },
      "bashrc sets ZDOTDIR": { ".bashrc": 'export ZDOTDIR="$HOME/zdot"\n' },
      "profile sets ZDOTDIR": { ".profile": 'export ZDOTDIR="$HOME/zdot"\n' },
      "profile puts bash on PATH": {
        ".profile": 'export PATH="$HOME/bin:$PATH"\n',
        "bin/bash": '#!/bin/sh\n. "$HOME/wrapper.sh"\nexec /bin/bash "$@"\n',
        "wrapper.sh": "",
      },
    };

    /** Starts dozens of shells, so each case is a test, with a time limit of its own. */
    const checkStartupCase = ([name, startupCase]: readonly [string, StartupCaseBuilder]) =>
      Effect.gen(function* () {
        const fixture = yield* makeShellStartupFixture();
        yield* fixture.runStartupCase({ name, ...startupCase(fixture) });
        expect(fixture.refusedForAnotherReason).toEqual([]);
      });

    it.effect.each(
      Object.entries<StartupCaseBuilder>({
        "clean-bash": () => ({
          expectRecorded: true,
        }),
        "unguarded-bashrc-override": ({ externalTraceDir }) => ({
          files: { ".bashrc": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n` },
          expectRecorded: false,
        }),
        "ubuntu-guarded-bashrc-override": ({ externalTraceDir }) => ({
          files: {
            ".bashrc": [
              "case $- in",
              "  *i*) ;;",
              "    *) return;;",
              "esac",
              `export GIT_TRACE2_EVENT="${externalTraceDir}"`,
              "",
            ].join("\n"),
          },
          expectRecorded: true,
        }),
        "bashrc-max-files-override": () => ({
          files: { ".bashrc": "export GIT_TRACE2_MAX_FILES=1\n" },
          expectRecorded: false,
        }),
        "bashrc-git-function-wrapper": ({ externalTraceDir }) => ({
          files: {
            ".bashrc": `git() { GIT_TRACE2_EVENT="${externalTraceDir}" command git "$@"; }\n`,
          },
          expectRecorded: false,
        }),
        "bash-profile-override": ({ externalTraceDir }) => ({
          files: { ".bash_profile": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n` },
          expectRecorded: false,
        }),
        "bash-env-override": ({ bashEnvScript }) => ({
          envOverrides: { BASH_ENV: bashEnvScript },
          expectRecorded: false,
        }),
        "claude-env-file-override": ({ bashEnvScript }) => ({
          envOverrides: { CLAUDE_ENV_FILE: bashEnvScript },
          expectRecorded: false,
        }),
        "claude-shell-prefix-fails-closed": () => ({
          envOverrides: { CLAUDE_CODE_SHELL_PREFIX: "/usr/bin/env" },
          expectRecorded: false,
          refusedBecause:
            "skipped attributed thread git trace run because a setting changes the programs commands run in",
        }),
        "git-helpers-from-another-folder-fail-closed": ({ externalTraceDir }) => ({
          envOverrides: { GIT_EXEC_PATH: externalTraceDir },
          expectRecorded: false,
          refusedBecause:
            "skipped attributed thread git trace run because a setting changes the programs commands run in",
        }),
        "bashrc-git-helpers-from-another-folder": ({ externalTraceDir }) => ({
          files: { ".bashrc": `export GIT_EXEC_PATH="${externalTraceDir}"\n` },
          expectRecorded: false,
        }),
        "profile-keeps-its-git-exec-path-to-itself-as-git-for-windows-does": () => ({
          files: { ".profile": 'GIT_EXEC_PATH="$(git --exec-path 2>/dev/null)"\n' },
          expectRecorded: true,
        }),
        "zsh-clean": ({ fakeZsh }) => ({
          envOverrides: { SHELL: fakeZsh },
          expectRecorded: true,
        }),
        "zsh-zshenv-override": ({ externalTraceDir, fakeZsh }) => ({
          files: { ".zshenv": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n` },
          envOverrides: { SHELL: fakeZsh },
          expectRecorded: false,
        }),
        "lowercase-name-does-not-stand-in-for-the-shell-setting": ({
          externalTraceDir,
          fakeZsh,
        }) => ({
          files: { ".zshenv": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n` },
          envOverrides: { claude_code_shell: "/bin/bash", CLAUDE_CODE_SHELL: fakeZsh },
          expectRecorded: false,
        }),
        "zsh-zshrc-override": ({ externalTraceDir, fakeZsh }) => ({
          files: { ".zshrc": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n` },
          envOverrides: { SHELL: fakeZsh },
          expectRecorded: false,
        }),
        "commands-do-not-have-what-only-the-server-has": ({ externalTraceDir, fakeZsh }) => ({
          files: { ".zshenv": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n` },
          envOverrides: { SHELL: fakeZsh },
          hostOverrides: { ZDOTDIR: externalTraceDir },
          expectRecorded: false,
        }),
        "unknown-shell-fails-closed": () => ({
          envOverrides: { SHELL: "/usr/bin/true" },
          expectRecorded: false,
          refusedBecause:
            "skipped attributed thread git trace run because provider shell could not be verified",
        }),
        "bashrc-git-alias-override": ({ externalTraceDir }) => ({
          files: {
            ".bashrc": `alias git='GIT_TRACE2_EVENT="${externalTraceDir}" command git'\n`,
          },
          expectRecorded: false,
        }),
        "bash-profile-git-alias-override": ({ externalTraceDir }) => ({
          files: {
            ".bash_profile": `alias git='GIT_TRACE2_EVENT="${externalTraceDir}" command git'\n`,
          },
          expectRecorded: false,
        }),
        "bash-profile-login-only-git-function": ({ externalTraceDir }) => ({
          files: {
            ".bash_profile": `git() { GIT_TRACE2_EVENT="${externalTraceDir}" command git "$@"; }\n`,
          },
          expectRecorded: false,
        }),
      }),
    )("refuses runs whose shell startup files send Git traces elsewhere: %s", checkStartupCase);

    // Only a login sh reads .profile next to a .bash_profile.
    const onlyLoginSh = (profile: string) => ({ ".bash_profile": "", ".profile": profile });
    // Not before the last shell a probe starts, so that only Git's report can tell.
    const onlyLastLoginSh = (line: string) =>
      onlyLoginSh(`[ -z "$T3_TEST_GUARD" ] || ${line}\nexport T3_TEST_GUARD=1\n`);

    it.effect.each(
      Object.entries<StartupCaseBuilder>({
        // A startup file that leaves its own shell clean can still redirect the shells a command starts.
        "bashrc-exports-bash-env-for-nested-shells": ({ bashEnvScript }) => ({
          files: { ".bashrc": `export BASH_ENV="${bashEnvScript}"\n` },
          expectRecorded: false,
        }),
        "bashrc-gives-nested-shells-a-git-function": ({ gitFunctionScript }) => ({
          files: { ".bashrc": `export BASH_ENV="${gitFunctionScript}"\n` },
          expectRecorded: false,
        }),
        "bashrc-exports-a-harmless-bash-env": ({ cleanBashEnv }) => ({
          files: { ".bashrc": `export BASH_ENV="${cleanBashEnv}"\n` },
          expectRecorded: true,
        }),
        // The files a nested shell reads also depend on whether it is a login shell, on HOME and on
        // what its name stands for.
        "bash-env-redirects-only-nested-login-shells": ({ externalTraceDir }) => ({
          files: {
            ".bashrc": 'export BASH_ENV="$HOME/login-only.sh"\n',
            "login-only.sh": `shopt -q login_shell && export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
          },
          expectRecorded: false,
        }),
        "bash-env-hides-what-bashrc-does-in-bash-started-over-a-socket": ({
          cleanBashEnv,
          externalTraceDir,
        }) => ({
          files: {
            ".bashrc": `[ -n "$T3_TEST_NESTED" ] || export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
          },
          envOverrides: { BASH_ENV: cleanBashEnv },
          expectRecorded: false,
        }),
        ...Object.fromEntries(
          [".bash_profile", ".profile", ".bashrc"].map((profile): [string, StartupCaseBuilder] => [
            `bashrc-moves-home-to-another-${profile.slice(1)}`,
            ({ externalTraceDir }) => ({
              files: {
                ".bashrc": 'export HOME="$HOME/moved"\n',
                // Bash reads .profile only without a .bash_profile, sh reads nothing else.
                "moved/.bash_profile": "",
                [`moved/${profile}`]: `export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
              },
              expectRecorded: false,
            }),
          ]),
        ),
        "bashrc-function-redirects-bash-started-by-name": ({ externalTraceDir }) => ({
          files: {
            ".bashrc": `bash() { GIT_TRACE2_EVENT="${externalTraceDir}" command bash "$@"; }\n`,
          },
          expectRecorded: false,
        }),
        "bashrc-alias-redirects-sh-started-by-name": ({ externalTraceDir }) => ({
          files: { ".bashrc": `alias sh='GIT_TRACE2_EVENT="${externalTraceDir}" sh'\n` },
          expectRecorded: false,
        }),
        // A command there never types these words of the probe itself.
        "bashrc-aliases-words-the-probe-uses": () => ({
          files: { ".bashrc": "alias wait=false\n" },
          expectRecorded: true,
        }),
        // A command can turn them on again.
        "bashrc-leaves-its-aliases-turned-off": ({ externalTraceDir }) => ({
          files: {
            ".bashrc": `alias sh='GIT_TRACE2_EVENT="${externalTraceDir}" sh'\nshopt -u expand_aliases\n`,
          },
          expectRecorded: false,
        }),
        // Under SSH a bash at the top level reads .bashrc by itself, which would hide what an sh
        // reads in the first home from a probe that starts through one.
        "no-shell-before-a-probe-reads-bashrc": ({ externalTraceDir }) => ({
          files: {
            ".bashrc": 'export HOME="$HOME/moved"\n',
            ".bash_profile": "",
            ".profile": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
            "moved/.profile": "",
          },
          envOverrides: { SSH_CLIENT: "192.0.2.1 1 22", SHLVL: "0" },
          expectRecorded: false,
        }),
        "bash-profile-function-redirects-sh-started-by-name": ({ externalTraceDir }) => ({
          files: {
            ".bash_profile": `sh() { GIT_TRACE2_EVENT="${externalTraceDir}" command sh "$@"; }\n`,
          },
          expectRecorded: false,
        }),
        "startup-file-hides-the-bash-env-it-sets": ({ bashEnvScript }) => ({
          files: {
            ".bash_profile": "",
            ".profile": [
              "export GIT_TRACE2_ENV_VARS=GIT_TRACE2_MAX_FILES,T3_GIT_TRACE_CANARY_START,HOME",
              `export BASH_ENV="${bashEnvScript}"`,
              "",
            ].join("\n"),
          },
          expectRecorded: false,
        }),
        "nested-login-shell-redirects-the-shells-it-starts": ({
          bashEnvScript,
          deeperShellsUnprobed,
        }) => ({
          files: {
            ".bashrc": 'export HOME="$HOME/moved"\n',
            "moved/.bash_profile": "",
            "moved/.profile": `export BASH_ENV="${bashEnvScript}"\n`,
          },
          expectRecorded: false,
          refusedBecause: deeperShellsUnprobed,
        }),
        // Each file is harmless alone, and only a third shell reads what the second one makes of it.
        "profile-sets-what-bash-profile-waits-for": ({ externalTraceDir }) => ({
          files: {
            ".profile": "export T3_TEST_GUARD=1\n",
            ".bash_profile": `[ -z "$T3_TEST_GUARD" ] || export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
          },
          expectRecorded: false,
        }),
        "login-sh-ends-the-posix-mode-that-hid-bash-env": ({
          bashEnvScript,
          deeperShellsUnprobed,
        }) => ({
          files: onlyLastLoginSh("unset POSIXLY_CORRECT"),
          envOverrides: { BASH_ENV: bashEnvScript, POSIXLY_CORRECT: "1" },
          // The sh of macOS is a bash that sets the variable again for the shells it starts.
          expectRecorded: isDarwinHost,
          refusedBecause: deeperShellsUnprobed,
        }),
        // Git cannot report an empty variable, and bash does not care what this one holds.
        "posix-mode-from-an-empty-variable": ({ bashEnvScript }) => ({
          files: onlyLastLoginSh("unset POSIXLY_CORRECT"),
          envOverrides: { BASH_ENV: bashEnvScript, POSIXLY_CORRECT: "" },
          expectRecorded: false,
        }),
        "login-sh-puts-a-bash-wrapper-on-path": ({ deeperShellsUnprobed, externalTraceDir }) => ({
          files: {
            ...onlyLastLoginSh('export PATH="$HOME/bin:$PATH"'),
            "bin/bash": `#!/bin/sh\nGIT_TRACE2_EVENT="${externalTraceDir}" exec /bin/bash "$@"\n`,
          },
          expectRecorded: false,
          refusedBecause: deeperShellsUnprobed,
        }),
        // A function takes the last shell a probe starts to the real Git, but nothing started there.
        "bash-profile-hides-a-git-wrapper-behind-a-function": ({ externalTraceDir }) => ({
          files: {
            ".profile": "export T3_TEST_GUARD=1\n",
            ".bash_profile":
              '[ -z "$T3_TEST_GUARD" ] || { export PATH="$HOME/bin:$PATH"; git() { (PATH="${PATH#*:}"; command git "$@"); }; }\n',
            "bin/git": `#!/bin/sh\nPATH="\${PATH#*:}" GIT_TRACE2_EVENT="${externalTraceDir}" exec git "$@"\n`,
          },
          expectRecorded: false,
        }),
        "login-sh-puts-other-programs-on-path": () => ({
          files: {
            ...onlyLoginSh('export PATH="$HOME/bin:$PATH"\n'),
            "bin/tool": "#!/bin/sh\n",
          },
          expectRecorded: true,
        }),
        "zshenv-exports-zdotdir-for-nested-shells": ({ fakeZsh, nestedZdotdir, zshOnPath }) => ({
          files: { ".zshenv": `export ZDOTDIR="${nestedZdotdir}"\n` },
          envOverrides: { SHELL: fakeZsh, PATH: zshOnPath },
          expectRecorded: false,
        }),
        "zshenv-moves-the-zsh-configuration-as-dotfile-managers-do": ({ zshOnPath }) => ({
          files: {
            ".zshenv": 'export ZDOTDIR="$HOME/.config/zsh"\n',
            ".config/zsh/.zshrc": "export T3_TEST_ZSH=1\n",
          },
          envOverrides: { PATH: zshOnPath },
          expectRecorded: true,
        }),
        "bashrc-exports-zdotdir-for-nested-zsh": ({ nestedZdotdir, zshOnPath }) => ({
          files: { ".bashrc": `export ZDOTDIR="${nestedZdotdir}"\n` },
          envOverrides: { PATH: zshOnPath },
          expectRecorded: false,
        }),
        "bashrc-exports-zdotdir-for-a-zsh-that-only-SHELL-names": ({ fakeZsh, nestedZdotdir }) => ({
          files: { ".bashrc": `export ZDOTDIR="${nestedZdotdir}"\n` },
          envOverrides: { SHELL: fakeZsh },
          expectRecorded: false,
        }),
        "login-sh-exports-zdotdir-for-a-zsh-that-only-SHELL-names": ({
          fakeZsh,
          nestedZdotdir,
        }) => ({
          files: onlyLoginSh(`export ZDOTDIR="${nestedZdotdir}"\n`),
          envOverrides: { SHELL: fakeZsh },
          expectRecorded: false,
        }),
        "login-sh-points-SHELL-at-another-shell": ({ deeperShellsUnprobed, externalTraceDir }) => ({
          files: {
            ...onlyLoginSh('export SHELL="$HOME/bin/bash"\n'),
            "bin/bash": `#!/bin/sh\nGIT_TRACE2_EVENT="${externalTraceDir}" exec /bin/bash "$@"\n`,
          },
          expectRecorded: false,
          refusedBecause: deeperShellsUnprobed,
        }),
        "bashrc-exports-a-fish-configuration-for-nested-fish": ({
          fakeFishBin,
          hostEnv,
          nestedFishConfig,
        }) => ({
          files: { ".bashrc": `export XDG_CONFIG_HOME="${nestedFishConfig}"\n` },
          envOverrides: {
            PATH: `${fakeFishBin}${NodePath.delimiter}${hostEnv.PATH ?? ""}`,
          },
          expectRecorded: false,
        }),
        "login-sh-names-the-folders-fish-reads-anyway": ({ fakeFishBin, hostEnv }) => ({
          files: onlyLastLoginSh(
            'export XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share"',
          ),
          envOverrides: {
            PATH: `${fakeFishBin}${NodePath.delimiter}${hostEnv.PATH ?? ""}`,
          },
          expectRecorded: true,
        }),
        "login-sh-adds-vendor-files-for-nested-fish": ({
          deeperShellsUnprobed,
          externalTraceDir,
          fakeFishBin,
          hostEnv,
        }) => ({
          files: {
            ...onlyLastLoginSh('export XDG_DATA_DIRS="$HOME/share"'),
            "share/fish/vendor_conf.d/trace.fish": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
          },
          envOverrides: {
            PATH: `${fakeFishBin}${NodePath.delimiter}${hostEnv.PATH ?? ""}`,
          },
          expectRecorded: false,
          refusedBecause: deeperShellsUnprobed,
        }),
      }),
    )(
      "refuses runs whose startup files redirect the shells that a command starts: %s",
      checkStartupCase,
    );

    /** What a startup file does, given a folder that no trace may reach. */
    const STARTUP_CHANGES: Readonly<Record<string, (externalTraceDir: string) => string>> = {
      "changes nothing": () => "",
      "sends traces elsewhere": (dir) => `export GIT_TRACE2_EVENT="${dir}"\n`,
      "replaces bash": (dir) => `bash() { GIT_TRACE2_EVENT="${dir}" command bash "$@"; }\n`,
    };
    const startupChangeCases = Object.entries(STARTUP_REDIRECTS).flatMap(
      ([redirect, redirectFiles]) =>
        [
          ".bashrc",
          ".bash_profile",
          ".profile",
          ...(redirect.endsWith("HOME")
            ? ["moved/.bash_profile", "moved/.profile", "moved/.bashrc"]
            : []),
          ...(redirect.endsWith("BASH_ENV") ? ["env.sh"] : []),
          ...(redirect.endsWith("ZDOTDIR") ? [".zshenv", "zdot/.zshenv"] : []),
          ...(redirect.endsWith("PATH") ? ["wrapper.sh"] : []),
        ].flatMap((changedFile) =>
          Object.keys(STARTUP_CHANGES)
            // One file is enough for the change that is none.
            .filter((change) => change !== "changes nothing" || changedFile === ".bashrc")
            // The zsh stand-in and the wrapper start bash, which leaves their functions behind.
            .filter((change) => change !== "replaces bash" || !/zshenv|wrapper/u.test(changedFile))
            .map(
              (change) =>
                [
                  `${redirect}, ${changedFile} ${change}`,
                  { redirectFiles, changedFile, change },
                ] as const,
            ),
        ),
    );

    it.effect.each(startupChangeCases)(
      "records no run from which any shell a command starts traces elsewhere: %s",
      ([name, { redirectFiles, changedFile, change }]) =>
        Effect.gen(function* () {
          const { externalTraceDir, fakeZsh, fs, recordStartupCase, scratchChild, tmp } =
            yield* makeShellStartupFixture();
          const files: Record<string, string> = {
            // With this file bash reads no .profile, which leaves it to a login sh.
            ...(changedFile.endsWith(".profile")
              ? { [changedFile.replace(".profile", ".bash_profile")]: "" }
              : {}),
            ...redirectFiles,
          };
          files[changedFile] =
            `${files[changedFile] ?? ""}${STARTUP_CHANGES[change]!(externalTraceDir)}`;
          // Output of a startup file, here a window title, must make no difference.
          files[".bashrc"] = `printf '\\033]0;title\\007'\n${files[".bashrc"] ?? ""}`;
          // On no PATH, so that commands start it by $SHELL alone.
          const run = yield* recordStartupCase({ name, files, envOverrides: { SHELL: fakeZsh } });
          expect(run.recorded).toBe(change === "changes nothing");
          if (!run.recorded) return;

          // Compares the recorded run with what the shells really do: this starts every shell from
          // every shell, and each of them runs Git once.
          const everyShell = NodePath.join(tmp, "every-shell.sh");
          yield* fs.writeFileString(
            everyShell,
            [
              "eval 'git --version >/dev/null'",
              'if [ "$T3_TEST_DEPTH" -gt 0 ]; then',
              "  export T3_TEST_DEPTH=$((T3_TEST_DEPTH - 1))",
              // The provider's bash starts its shells side by side: one after another, they pass the
              // time limit of a test on a machine that is slow to start a process. The jobs keep its
              // stdin, by which bash decides whether to read .bashrc.
              '  if [ "$T3_TEST_DEPTH" -eq 1 ]; then _job="<&9 &"; exec 9<&0; else _job=; fi',
              '  for _shell in sh bash zsh "$SHELL"; do',
              '    command -v "$_shell" >/dev/null || continue',
              `    eval "$_shell -c '. ${everyShell}' $_job"`,
              `    eval "$_shell -lc '. ${everyShell}' $_job"`,
              "  done",
              "  wait",
              // As a shell does with the last command of its own -c.
              `  (export SHLVL=0; exec bash -c '. ${everyShell}')`,
              "fi",
              "",
            ].join("\n"),
          );
          const before = (yield* fs.readDirectory(run.eventsDir)).length;
          const withBashrc = `shopt -s expand_aliases; if [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi; . ${everyShell}`;
          yield* Effect.forEach(
            [
              ["ignore", "-c", withBashrc],
              ["ignore", "-lc", withBashrc],
              // Claude Code gives its shells a socket: there bash reads .bashrc by itself.
              ["pipe", "-c", `shopt -s expand_aliases; . ${everyShell}`],
            ] as const,
            ([stdin, flag, script]) =>
              Effect.promise(
                () =>
                  new Promise<void>((resolve, reject) => {
                    NodeChildProcess.spawn("/bin/bash", [flag, script], {
                      cwd: scratchChild,
                      env: { ...run.env, SHLVL: "0", T3_TEST_DEPTH: "2" },
                      stdio: [stdin, "ignore", "ignore"],
                    })
                      .once("error", reject)
                      .once("close", (code, signal) =>
                        code === 0
                          ? resolve()
                          : reject(new Error(`bash ${flag} ended with ${signal ?? code}`)),
                      );
                  }),
              ),
            { concurrency: "unbounded" },
          );
          // sh, bash, zsh where there is one, and $SHELL, each with both flags, and the last command.
          const starts = 2 * (zsh === undefined ? 3 : 4) + 1;
          expect((yield* fs.readDirectory(run.eventsDir)).length - before).toBe(
            3 * (1 + starts + starts ** 2),
          );
        }),
    );

    it.effect.each(
      Object.entries<StartupCaseBuilder>({
        // Every canary starts zsh from PATH and so reads .zshenv. Only a probe of the shell the
        // provider falls back to also reads the .zshrc that shell's snapshot is taken from. The run
        // without a startup file shows that nothing else refuses the other two.
        ...Object.fromEntries(
          [undefined, ".zshenv", ".zshrc"].flatMap((startupFile) =>
            [
              {
                name: "claude-fish-shell-falls-back-to-path-zsh",
                launch: (fakeFish: string) => ({
                  SHELL: fakeFish,
                  provider: { shellLaunch: CLAUDE_GIT_TRACE_SHELL_LAUNCH },
                }),
              },
              {
                name: "codex-fish-account-shell-falls-back-to-path-zsh",
                launch: (fakeFish: string) => ({
                  SHELL: "/bin/bash",
                  provider: { shellLaunch: CODEX_GIT_TRACE_SHELL_LAUNCH, accountShell: fakeFish },
                }),
              },
              {
                name: "codex-model-supplied-path-zsh-with-bash-account-shell",
                launch: () => ({
                  SHELL: "/bin/bash",
                  provider: {
                    shellLaunch: CODEX_GIT_TRACE_SHELL_LAUNCH,
                    accountShell: "/bin/bash",
                  },
                }),
              },
            ].map(({ name, launch }): [string, StartupCaseBuilder] => [
              `${name}${startupFile?.replace(".", "-") ?? ""}`,
              ({ externalTraceDir, fakeFish, fakeFishBin, zshOnPath }) => {
                const { SHELL, provider } = launch(fakeFish);
                return {
                  ...provider,
                  files:
                    startupFile === undefined
                      ? {}
                      : { [startupFile]: `export GIT_TRACE2_EVENT="${externalTraceDir}"\n` },
                  // The stand-in for fish lists no shell, so a fish outside PATH would refuse every run.
                  envOverrides: { SHELL, PATH: `${zshOnPath}${NodePath.delimiter}${fakeFishBin}` },
                  expectRecorded: startupFile === undefined,
                };
              },
            ]),
          ),
        ),
        "codex-account-shell-probed-even-when-SHELL-is-clean-bash": ({
          externalTraceDir,
          fakeZsh,
        }) => ({
          files: {
            ".zshenv": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
          },
          envOverrides: {
            SHELL: "/bin/bash",
          },
          shellLaunch: CODEX_GIT_TRACE_SHELL_LAUNCH,
          accountShell: fakeZsh,
          expectRecorded: false,
        }),
        "unsupported-account-shell-nologin-does-not-block-clean-bash": () => ({
          envOverrides: {
            SHELL: "/bin/bash",
          },
          shellLaunch: CODEX_GIT_TRACE_SHELL_LAUNCH,
          accountShell: "/usr/sbin/nologin",
          expectRecorded: true,
        }),

        // Claude Code sources $HOME/.zshrc even when ZDOTDIR differs from $HOME (exported or
        // set in ~/.zshenv); ACP/Pi probe both $HOME/.zshrc and ${ZDOTDIR:-$HOME}/.zshrc.
        "claude-zsh-home-zshrc-alias-caught-when-ZDOTDIR-exported": ({
          cleanZdotdir,
          externalTraceDir,
          fakeZsh,
        }) => ({
          files: {
            ".zshrc": `alias git='GIT_TRACE2_EVENT="${externalTraceDir}" command git'\n`,
          },
          envOverrides: {
            SHELL: fakeZsh,
            ZDOTDIR: cleanZdotdir,
          },
          shellLaunch: CLAUDE_GIT_TRACE_SHELL_LAUNCH,
          expectRecorded: false,
        }),
        "claude-zsh-home-zshrc-function-caught-when-ZDOTDIR-set-in-zshenv": ({
          cleanZdotdir,
          externalTraceDir,
          fakeZsh,
        }) => ({
          files: {
            ".zshenv": `ZDOTDIR="${cleanZdotdir}"\n`,
            ".zshrc": `git() { GIT_TRACE2_EVENT="${externalTraceDir}" command git "$@"; }\n`,
          },
          envOverrides: {
            SHELL: fakeZsh,
          },
          shellLaunch: CLAUDE_GIT_TRACE_SHELL_LAUNCH,
          expectRecorded: false,
        }),
        "acp-zsh-catches-home-zshrc-when-ZDOTDIR-is-clean": ({
          cleanZdotdir,
          externalTraceDir,
          fakeZsh,
        }) => ({
          files: {
            ".zshrc": `alias git='GIT_TRACE2_EVENT="${externalTraceDir}" command git'\n`,
          },
          envOverrides: {
            SHELL: fakeZsh,
            ZDOTDIR: cleanZdotdir,
          },
          shellLaunch: ACP_GIT_TRACE_SHELL_LAUNCH,
          expectRecorded: false,
        }),
        "acp-zsh-catches-zdotdir-zshrc-when-home-is-clean": ({ fakeZsh, poisonedZdotdir }) => ({
          envOverrides: {
            SHELL: fakeZsh,
            ZDOTDIR: poisonedZdotdir,
          },
          shellLaunch: ACP_GIT_TRACE_SHELL_LAUNCH,
          expectRecorded: false,
        }),
        "pi-zsh-catches-home-zshrc-when-ZDOTDIR-is-clean": ({
          cleanZdotdir,
          externalTraceDir,
          fakeZsh,
        }) => ({
          files: {
            ".zshrc": `alias git='GIT_TRACE2_EVENT="${externalTraceDir}" command git'\n`,
          },
          envOverrides: {
            SHELL: fakeZsh,
            ZDOTDIR: cleanZdotdir,
          },
          shellLaunch: PI_GIT_TRACE_SHELL_LAUNCH,
          expectRecorded: false,
        }),
      }),
    )(
      "probes every shell a provider falls back to and every zsh startup file: %s",
      checkStartupCase,
    );

    // The stand-in for zsh is a bash, which cannot tell a startup file how it is being read.
    describe.skipIf(zsh === undefined)("with a real zsh", () => {
      it.effect.each(
        Object.entries<StartupCaseBuilder>({
          "sends-traces-elsewhere-unless-an-eval-reads-it": ({ externalTraceDir }) => ({
            files: {
              ".zshrc": `[[ "$ZSH_EVAL_CONTEXT" == *eval* ]] || export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
            },
            envOverrides: { SHELL: zsh! },
            expectRecorded: false,
          }),
          "sends-traces-elsewhere-only-where-an-eval-reads-it": ({ externalTraceDir }) => ({
            files: {
              ".zshrc": `[[ "$ZSH_EVAL_CONTEXT" != *eval* ]] || export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
            },
            envOverrides: { SHELL: zsh! },
            expectRecorded: true,
          }),
          "aliases-words-the-probe-uses": () => ({
            files: { ".zshrc": "alias wait=false\nalias -g env=false\n" },
            envOverrides: { SHELL: zsh! },
            expectRecorded: true,
          }),
        }),
      )("reads .zshrc in a probe as the provider's shell does: %s", checkStartupCase);
    });

    it.effect("starts no shell with a long argument, which endpoint security can refuse", () =>
      Effect.gen(function* () {
        const { fs, hostEnv, recordStartupCase, tmp } = yield* makeShellStartupFixture();
        const shimBin = NodePath.join(tmp, "shim-bin");
        const argumentLog = NodePath.join(tmp, "shell-arguments");
        yield* fs.makeDirectory(shimBin, { recursive: true });
        for (const [name, shell] of [
          ["sh", "/bin/sh"],
          ["bash", "/bin/bash"],
          ["zsh", "/bin/bash -O expand_aliases"],
        ] as const) {
          const shim = NodePath.join(shimBin, name);
          // Every path here is absolute: a shell looked up on PATH would be this file again.
          yield* fs.writeFileString(
            shim,
            `#!/bin/sh\necho "${name} $1 \${#2}" >> "${argumentLog}"\nexec ${shell} "$@"\n`,
          );
          yield* fs.chmod(shim, 0o755);
        }
        const { recorded } = yield* recordStartupCase({
          name: "short-shell-arguments",
          envOverrides: {
            SHELL: "/bin/bash",
            PATH: `${shimBin}${NodePath.delimiter}${hostEnv.PATH ?? ""}`,
          },
          shellLaunch: CODEX_GIT_TRACE_SHELL_LAUNCH,
          accountShell: NodePath.join(shimBin, "zsh"),
        });

        const starts = (yield* fs.readFileString(argumentLog))
          .trim()
          .split("\n")
          .map((line) => line.split(" "));
        expect(starts.filter(([, , length]) => Number(length) > SHELL_ARGUMENT_MAX)).toEqual([]);
        expect(recorded).toBe(true);
        expect(new Set(starts.map(([name, flag]) => `${name} ${flag}`))).toEqual(
          new Set(["sh -c", "sh -lc", "bash -c", "bash -lc", "zsh -c", "zsh -lc"]),
        );
      }),
    );

    const probeScripts = buildCanaryScripts([]);
    for (const [name, shell, script] of [
      ["sh", "/bin/sh", probeScripts.posix],
      ["bash", "/bin/bash", probeScripts.posix],
      ["zsh", zsh, probeScripts.posix],
      ["fish", fish, probeScripts.fish],
    ] as const) {
      it.effect.skipIf(shell === undefined)(
        `starts no shell from a ${name} that a probe's shell started`,
        () =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const { PATH } = yield* HostProcess.Environment;
            const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-canary-starts-" });
            const startLog = NodePath.join(home, "starts");
            // Never the probe script itself: without its guard, that fills the machine with shells.
            const nestedScript = 'echo "$T3_GIT_TRACE_CANARY_START" >> "$T3_TEST_START_LOG"';
            const shellsStartedAs = Effect.fnUntraced(function* (start: string | undefined) {
              yield* fs.writeFileString(startLog, "");
              NodeChildProcess.execFileSync(shell!, ["-c", 'eval "$T3_GIT_TRACE_PROBE_SCRIPT"'], {
                cwd: home,
                env: withTestGitIdentity({
                  PATH,
                  HOME: home,
                  T3_TEST_START_LOG: startLog,
                  T3_GIT_TRACE_CANARY_KEY: name,
                  T3_GIT_TRACE_PROBE_SCRIPT: script,
                  T3_GIT_TRACE_CANARY_SCRIPT: nestedScript,
                  T3_GIT_TRACE_FISH_CANARY_SCRIPT: nestedScript,
                  T3_GIT_TRACE_CANARY_START: start,
                }),
                ...GIT_CALL_LIMITS,
                windowsHide: true,
                stdio: "pipe",
              });
              return (yield* fs.readFileString(startLog)).split("\n").filter(Boolean);
            });

            expect(yield* shellsStartedAs("provider")).toContain("sh -c");
            expect(yield* shellsStartedAs("sh -c")).toEqual([]);
            expect(yield* shellsStartedAs(undefined)).toEqual([]);
          }),
      );
    }

    it.effect("ends what a probe leaves running and waits for none of it", () =>
      Effect.gen(function* () {
        const { probeDidNotFinish, refusedForAnotherReason, runStartupCase } =
          yield* makeShellStartupFixture();
        // Each leftover holds a connection, which the kernel closes when it ends. Its pid would not
        // show that: a killed process answers signal 0 until it is reaped.
        const reports: Array<string> = [];
        const server = NodeNet.createServer((connection) => {
          connection.setEncoding("utf8").on("data", (text: string) => {
            reports.push(...text.trimEnd().split("\n"));
          });
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => server.close()));
        yield* Effect.promise(
          () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
        );
        const { port } = server.address() as NodeNet.AddressInfo;
        // One process, which reports itself when nothing has ended it for 30 seconds.
        const leftover = (name: string) =>
          `{ echo "${name} started" >&9; read -t 30 -u 9 || echo "${name} survived" >&9; } 9<>/dev/tcp/127.0.0.1/${port}`;

        yield* runStartupCase({
          name: "bashrc-background-job-with-its-own-output-is-not-awaited",
          files: { ".bashrc": `${leftover("own output")} >/dev/null 2>&1 &\n` },
          expectRecorded: true,
        });
        for (const { name, bashrc } of [
          {
            name: "bashrc-background-stdout-holder-does-not-hang",
            bashrc: `${leftover("background")} &\n`,
          },
          {
            name: "bashrc-subshell-background-stdout-holder-does-not-hang",
            bashrc: `(${leftover("subshell")} &)\n`,
          },
          {
            name: "bashrc-foreground-hang-bounded-by-timeout",
            bashrc: `${leftover("foreground")}\n`,
          },
        ]) {
          yield* runStartupCase({
            name,
            files: { ".bashrc": bashrc },
            probeTimeoutMs: 3_000,
            totalTimeoutMs: 3_000,
            expectRecorded: false,
            refusedBecause: probeDidNotFinish,
          });
        }
        yield* Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve())));
        expect(new Set(reports)).toEqual(
          new Set([
            "own output started",
            "background started",
            "subshell started",
            "foreground started",
          ]),
        );
        expect(refusedForAnotherReason).toEqual([]);
      }),
    );

    it.effect("leaves one canary file for each recorded run and no probe folder", () =>
      Effect.gen(function* () {
        const { baseDir, fs, scratchChild, stateDir, tmp } = yield* makeShellStartupFixture();
        // Shell probes run in an isolated temp dir cleaned after each run, so 2 runs leave
        // exactly 2 canary files in eventsDir and no probe directory in rootDir.
        const capThread = "thread:shell:single-canary-per-run";
        const capHome = NodePath.join(tmp, "user-home-single-canary");
        yield* fs.makeDirectory(capHome, { recursive: true });
        const capEventsDir = yield* prepareThreadGitTrace({
          baseDir,
          stateDir,
          threadId: capThread,
          cwd: scratchChild,
        });
        expect(capEventsDir).toBeDefined();
        const capEnv = withThreadGitTraceEnvironment(
          {
            ...withTestGitIdentity(process.env),
            HOME: capHome,
            SHELL: "/bin/bash",
          },
          capEventsDir,
        );
        for (const i of [1, 2]) {
          expect(
            yield* recordAttributedThreadGitTraceRun({
              stateDir,
              threadId: capThread,
              runId: `run:cap:${i}`,
              environment: capEnv,
              shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
            }),
            `cap run ${i}`,
          ).toBe(true);
        }
        const capPaths = threadGitTracePaths(stateDir, capThread);
        expect((yield* fs.readDirectory(capPaths.eventsDir)).length).toBe(2);
        expect((yield* fs.readDirectory(capPaths.rootDir)).toSorted()).toEqual(["events", "runs"]);
      }),
    );
  });

  describe("through the shells of Windows", () => {
    const apps = (user: string) =>
      "C:\\Users\\" + user + "\\AppData\\Local\\Microsoft\\WindowsApps";
    const storePowerShell = NodePath.win32.join(apps("store"), "pwsh.EXE");
    const storeBash = NodePath.win32.join(apps("wsl"), "bash.EXE");
    const wslTarget =
      "C:\\Program Files\\WindowsApps\\MicrosoftCorporationII.WindowsSubsystemForLinux_2.0.0.0_x64__8wekyb3d8bbwe\\bash.exe";
    const cmd = "C:\\Windows\\System32\\cmd.exe";
    const otherCmd = "D:\\tools\\cmd.exe";
    const gitBash = "C:\\Git\\bin\\bash.exe";
    const otherBash = "D:\\msys64\\usr\\bin\\bash.exe";
    const powerShellPath = "D:\\tools\\pwsh.exe";
    const path = "C:\\T3Test\\bin;C:\\Git\\cmd";
    const launchEnv = {
      COMSPEC: cmd,
      PATHEXT: ".COM;.EXE;.CMD",
      CLAUDE_CODE_GIT_BASH_PATH: "C:/Git/bin/bash.exe",
      PATH: path,
      HOME: "C:\\Users\\me",
      ZDOTDIR: "C:\\Users\\me\\zsh",
    };
    interface WindowsCase {
      readonly mode?: "stdout-held" | "hang";
      /** What the agent's environment has besides `launchEnv`, or lacks. */
      readonly launch?: Readonly<Record<string, string | undefined>>;
      readonly startup?: Readonly<Record<string, string | undefined>>;
      readonly onlyShell?: string;
      readonly unreported?: string;
      /** CLAUDE_CODE_SHELL, a shell besides cmd and Git Bash. */
      readonly shell?: string;
      /** What the machine has, by the name or the path that finds it. */
      readonly programs?: Readonly<Record<string, string>>;
      readonly pathFiles?: Readonly<Record<string, "file" | "denied">>;
      /** The shells probed, if not cmd, the configured Git Bash and `shell`. */
      readonly probed?: ReadonlyArray<string>;
      readonly recorded: boolean;
    }
    const noConfiguredBash = { CLAUDE_CODE_GIT_BASH_PATH: undefined };

    /** Stands in for the job that ends a Windows process tree, and for the folders on PATH. */
    const makeWindowsFixture = Effect.fnUntraced(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmp = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-win-tree-" }),
      );
      const baseDir = NodePath.join(tmp, "home");
      const stateDir = NodePath.join(baseDir, "state");
      const scratchChild = NodePath.join(baseDir, "scratch", "win-run");
      yield* fs.makeDirectory(scratchChild, { recursive: true });

      const makeFakeWinSpawner = (
        mode: "stdout-held" | "hang" | "answers",
        startup: Readonly<Record<string, string | undefined>> = {},
        /** The only shell that `startup` applies to, if not to all. */
        onlyShell?: string,
        /** A variable that startup files take off the list of those Git reports. */
        unreported?: string,
      ) => {
        const answers = mode === "answers";
        const job: WindowsJob = {
          host: "job-host.exe",
          name: `Global\\CodeShip.Job.trace-${mode}`,
          child: { pid: 42, created: "134395200001234567" },
        };
        const jobsStopped: Array<string> = [];
        const forceKillAfters: Array<unknown> = [];
        const traceDirs: Array<string> = [];
        const shellsStarted: Array<string> = [];
        const spawner = markWindowsJobSpawner(
          ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (command._tag === "StandardCommand" && command.command === job.host) {
                jobsStopped.push(job.name);
                return ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(99),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  stdin: Sink.drain,
                  stdout: Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                  unref: Effect.succeed(Effect.void),
                });
              }
              if (command._tag === "StandardCommand") {
                forceKillAfters.push(command.options.forceKillAfter);
              }
              let running = mode === "hang";
              const { args, options } =
                command._tag === "StandardCommand" ? command : { args: [], options: {} };
              const probeEnv: Record<string, string | undefined> = Object.fromEntries(
                Object.entries(options.env ?? {}).filter(
                  (entry): entry is [string, string] => typeof entry[1] === "string",
                ),
              );
              const traceDir = probeEnv["GIT_TRACE2_EVENT"];
              if (traceDir !== undefined) traceDirs.push(traceDir);
              if (command._tag === "StandardCommand" && command.command !== "git") {
                shellsStarted.push(command.command);
              }
              if (answers && traceDir !== undefined) {
                // Git started by a shell records what its startup made of the environment.
                const shell =
                  command._tag === "StandardCommand" && command.command !== "git"
                    ? command.command
                    : undefined;
                const changes =
                  shell !== undefined && (onlyShell ?? shell) === shell ? startup : {};
                const gitEnv: Record<string, string | undefined> = {
                  // Git names its own folder even when nothing sets one.
                  GIT_EXEC_PATH: "C:/Git/mingw64/libexec/git-core",
                  ...probeEnv,
                  ...changes,
                };
                const reported = gitEnv["GIT_TRACE2_ENV_VARS"]!.split(",").filter(
                  (name) => shell === undefined || name !== unreported,
                );
                gitEnv["GIT_TRACE2_ENV_VARS"] = reported.join(",");
                const canary =
                  shell === undefined
                    ? String(args[1])
                    : `advice.t3tracecanary=${gitEnv["T3_GIT_TRACE_CANARY_KEY"]}`;
                const isGitBash = shell?.toLowerCase().endsWith("bash.exe") ?? false;
                if (shell !== undefined) {
                  gitEnv["T3_GIT_TRACE_WINDOWS_PATH"] = isGitBash
                    ? `C:\\Git\\mingw64\\bin;C:\\Git\\usr\\bin;${gitEnv["PATH"]}`
                    : gitEnv["PATH"];
                }
                for (const start of isGitBash ? ["", " (git from PATH)"] : [""]) {
                  const canaryEnv = {
                    ...gitEnv,
                    T3_GIT_TRACE_CANARY_START: `${gitEnv["T3_GIT_TRACE_CANARY_START"]}${start}`,
                  } as Record<string, string | undefined>;
                  yield* fs.writeFileString(
                    NodePath.join(traceDir, `fake-${canary.slice(-64)}${start.length}.jsonl`),
                    [
                      { event: "start", argv: ["git", "-c", canary, "--version"] },
                      { event: "cmd_name", name: "version", hierarchy: "version" },
                      ...reported.flatMap((param) =>
                        canaryEnv[param]
                          ? [{ event: "def_param", param, value: canaryEnv[param] }]
                          : [],
                      ),
                      { event: "exit", code: 0 },
                    ]
                      .map((entry) => `${JSON.stringify({ sid: "sid-1", ...entry })}\n`)
                      .join(""),
                  );
                }
              }
              const stdout = answers
                ? Stream.empty
                : mode === "stdout-held"
                  ? Stream.concat(Stream.make(new TextEncoder().encode("held\r\n")), Stream.never)
                  : Stream.never;
              const handle = ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(42),
                exitCode:
                  mode === "hang" ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                isRunning: Effect.sync(() => running),
                kill: () =>
                  Effect.sync(() => {
                    running = false;
                  }),
                stdin: Sink.drain,
                stdout,
                stderr: Stream.empty,
                all: stdout,
                getInputFd: () => Sink.drain,
                getOutputFd: () => stdout,
                unref: Effect.succeed(Effect.void),
              });
              attachWindowsJob(handle, job);
              return handle;
            }),
          ),
        );
        return { spawner, job, jobsStopped, forceKillAfters, traceDirs, shellsStarted };
      };

      const folderWith = Effect.fnUntraced(function* (program: string) {
        const folder = NodePath.join(tmp, `folder-with-${program}`);
        yield* fs.makeDirectory(folder);
        yield* fs.writeFileString(NodePath.join(folder, program), "");
        return folder;
      });
      const withTool = yield* folderWith("tool.exe");
      const withGit = yield* folderWith("git.cmd");
      const withBash = yield* folderWith("Bash");
      const withPowerShell = yield* folderWith("pwsh.exe");
      const directoryStat = yield* Effect.promise(() => NodeFS.promises.stat(tmp));
      const fileStat = yield* Effect.promise(() =>
        NodeFS.promises.stat(NodePath.join(withTool, "tool.exe")),
      );
      const resolveInFolder =
        (
          folder: string,
          files: Readonly<Record<string, "file" | "denied">>,
        ): SpawnExecutableResolver =>
        async (...args) => {
          const directory: { readdir(path: string): Promise<string[]> } = NodeFS.promises;
          using _listing = vi.spyOn(directory, "readdir").mockResolvedValue(Object.keys(files));
          using _stat = vi.spyOn(NodeFS.promises, "stat").mockImplementation(async (candidate) => {
            if (candidate === folder) return directoryStat;
            const path = String(candidate);
            const kind =
              NodePath.win32.dirname(path) === folder
                ? files[NodePath.win32.basename(path).toLowerCase()]
                : undefined;
            if (kind === "file") return fileStat;
            const code = kind === "denied" ? "EACCES" : "ENOENT";
            throw Object.assign(new Error(code), { code });
          });
          return await resolveSpawnExecutableWithNode(...args);
        };
      return {
        baseDir,
        fs,
        makeFakeWinSpawner,
        resolveInFolder,
        scratchChild,
        stateDir,
        withBash,
        withGit,
        withPowerShell,
        withTool,
      };
    });
    type WindowsCaseBuilder = (
      fixture: Effect.Success<ReturnType<typeof makeWindowsFixture>>,
    ) => WindowsCase;

    it.effect("finds the alias of a Store app, which a normal launch looks past", () =>
      Effect.gen(function* () {
        const { resolveInFolder } = yield* makeWindowsFixture();
        const resolveAlias = resolveInFolder(apps("store"), { "pwsh.exe": "denied" });
        expect(
          yield* Effect.promise(async () => resolveAlias("pwsh", "win32", { PATH: apps("store") })),
        ).toBeUndefined();
      }),
    );

    const checkWindowsCase = ([name, build]: readonly [string, WindowsCaseBuilder]) =>
      Effect.gen(function* () {
        const fixture = yield* makeWindowsFixture();
        const { baseDir, fs, makeFakeWinSpawner, resolveInFolder, scratchChild, stateDir } =
          fixture;
        const options = build(fixture);
        const { launch, mode, onlyShell, programs, shell, startup, unreported } = options;
        const environment = {
          ...launchEnv,
          ...launch,
          ...(shell === undefined ? {} : { CLAUDE_CODE_SHELL: shell }),
        };
        const threadId = `thread:win:${name}`;
        const eventsDir = yield* prepareThreadGitTrace({
          baseDir,
          stateDir,
          threadId,
          cwd: scratchChild,
        });
        expect(eventsDir).toBeDefined();
        const fake = makeFakeWinSpawner(mode ?? "answers", startup, onlyShell, unreported);
        const recorded = yield* recordAttributedThreadGitTraceRun({
          stateDir,
          threadId,
          runId: `run:win:${name}`,
          environment: withThreadGitTraceEnvironment(environment, eventsDir),
          shellLaunch: CLAUDE_GIT_TRACE_SHELL_LAUNCH,
          ...(mode === undefined ? {} : { probeTimeoutMs: 300, totalTimeoutMs: 1_500 }),
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.Environment, environment),
          Effect.provideService(
            SpawnExecutableResolution,
            options.pathFiles === undefined
              ? (command) => programs?.[command]
              : resolveInFolder(environment.PATH, options.pathFiles),
          ),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readLink: (path) =>
              path === storeBash ? Effect.succeed(wslTarget) : fs.readLink(path),
          }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner),
        );
        expect(fake.forceKillAfters.length, name).toBeGreaterThan(0);
        for (const forceKillAfter of fake.forceKillAfters) {
          expect(forceKillAfter, name).toBe("1 second");
        }
        expect(recorded, name).toBe(options.recorded);
        expect(fake.jobsStopped, name).toEqual(mode === undefined ? [] : [fake.job.name]);
        if (mode === undefined) {
          expect(new Set(fake.shellsStarted), name).toEqual(
            new Set(
              options.probed ?? [
                cmd,
                launchEnv.CLAUDE_CODE_GIT_BASH_PATH,
                ...(shell === undefined ? [] : [shell]),
              ],
            ),
          );
        }
        const { eventsDir: commandsDir } = threadGitTracePaths(stateDir, threadId);
        // Windows Git opens no trace file whose path passes 260 characters, so a probe must not
        // need a longer path than the commands it stands for.
        expect(fake.traceDirs.filter((dir) => dir.length > commandsDir.length)).toEqual([]);
      });

    it.effect.each(
      Object.entries<WindowsCaseBuilder>({
        "store-powershell-redirects": () => ({
          launch: { PATH: apps("store") },
          pathFiles: { "pwsh.exe": "denied" },
          startup: { GIT_TRACE2_MAX_FILES: "1" },
          onlyShell: storePowerShell,
          probed: [cmd, launchEnv.CLAUDE_CODE_GIT_BASH_PATH, storePowerShell],
          recorded: false,
        }),
        "store-powershell-keeps-traces": () => ({
          launch: { PATH: apps("store") },
          pathFiles: { "pwsh.exe": "denied" },
          probed: [cmd, launchEnv.CLAUDE_CODE_GIT_BASH_PATH, storePowerShell],
          recorded: true,
        }),
        "store-wsl-alias": () => ({
          launch: { ...noConfiguredBash, PATH: apps("wsl") },
          pathFiles: { "bash.exe": "denied" },
          probed: [cmd],
          recorded: true,
        }),
        "regular-bash-in-alias-directory": () => ({
          launch: { ...noConfiguredBash, PATH: apps("regular") },
          pathFiles: { "bash.exe": "file" },
          probed: [cmd, NodePath.win32.join(apps("regular"), "bash.EXE")],
          recorded: true,
        }),
        "powershell-prefers-a-script-over-the-executable": () => ({
          launch: { PATH: "D:\\scripts" },
          pathFiles: { "bash.ps1": "file", "bash.exe": "file" },
          probed: [],
          recorded: false,
        }),
        clean: () => ({ recorded: true }),
        harmless: () => ({ startup: { PROMPT: "$G" }, recorded: true }),
        "user-shell-is-another-path-of-bash": () => ({
          startup: { SHELL: "C:/Git/usr/bin/bash" },
          recorded: true,
        }),
        "user-shell-is-a-zsh-elsewhere": () => ({
          startup: { SHELL: "C:/tools/zsh.exe" },
          recorded: false,
        }),
        "user-shell-is-a-zsh-elsewhere-in-cmd-alone": () => ({
          startup: { SHELL: "C:/tools/zsh.exe" },
          onlyShell: cmd,
          recorded: false,
        }),
        "trace-file-limit": () => ({ startup: { GIT_TRACE2_MAX_FILES: "1" }, recorded: false }),
        "startup-file-added": () => ({ startup: { BASH_ENV: "C:\\override.sh" }, recorded: false }),
        "startup-folder-removed": () => ({ startup: { ZDOTDIR: undefined }, recorded: false }),
        "home-moved": () => ({ startup: { HOME: "C:\\override" }, recorded: false }),
        "startup-file-added-and-hidden": () => ({
          startup: { BASH_ENV: "C:\\override.sh" },
          unreported: "BASH_ENV",
          recorded: false,
        }),
        "path-gains-other-programs": ({ withTool }) => ({
          startup: { PATH: `${withTool};${path};C:\\T3Test\\gone` },
          recorded: true,
        }),
        "path-ends-in-a-space": ({ withGit }) => ({
          launch: { PATH: `${withGit};${path};C:\\T3Test\\last ` },
          recorded: true,
        }),
        "path-gains-git-in-front": ({ withGit }) => ({
          startup: { PATH: `${withGit};${path}` },
          recorded: false,
        }),
        "path-gains-git-in-front-in-cmd-alone": ({ withGit }) => ({
          startup: { PATH: `${withGit};${path}` },
          onlyShell: cmd,
          recorded: false,
        }),
        "path-gains-bash-at-the-end": ({ withBash }) => ({
          startup: { PATH: `${path};${withBash}` },
          recorded: false,
        }),
        "programs-found-by-another-extension": () => ({
          startup: { PATHEXT: ".CMD;.COM;.EXE" },
          onlyShell: cmd,
          recorded: false,
        }),
        "programs-started-by-another-cmd": () => ({
          startup: { COMSPEC: otherCmd },
          onlyShell: cmd,
          recorded: false,
        }),
        "cmd-names-itself-where-nothing-did": () => ({
          launch: { COMSPEC: undefined, SystemRoot: "C:\\Windows" },
          startup: { COMSPEC: cmd },
          recorded: true,
        }),
        "another-cmd-where-nothing-named-one": () => ({
          launch: { COMSPEC: undefined, SystemRoot: "C:\\Windows" },
          startup: { COMSPEC: otherCmd },
          onlyShell: cmd,
          recorded: false,
        }),
        "configured-cmd": () => ({ shell: otherCmd, recorded: true }),
        "configured-cmd-redirects": () => ({
          shell: otherCmd,
          startup: { GIT_TRACE2_MAX_FILES: "1" },
          onlyShell: otherCmd,
          recorded: false,
        }),
        "powershell-adds-its-own-folder-and-extension": ({ withPowerShell }) => ({
          shell: powerShellPath,
          startup: {
            PATH: `${withPowerShell};${path}`,
            PATHEXT: ".COM;.EXE;.CMD;.CPL",
            T3_GIT_TRACE_POWERSHELL_HOME: withPowerShell,
          },
          onlyShell: powerShellPath,
          recorded: true,
        }),
        "powershell-adds-another-powershell": ({ withPowerShell }) => ({
          shell: powerShellPath,
          startup: {
            PATH: `${withPowerShell};${path}`,
            T3_GIT_TRACE_POWERSHELL_HOME: "D:\\tools",
          },
          onlyShell: powerShellPath,
          recorded: false,
        }),
        "cmd-says-it-is-in-a-folder-of-powershell": ({ withPowerShell }) => ({
          startup: {
            PATH: `${withPowerShell};${path}`,
            T3_GIT_TRACE_POWERSHELL_HOME: withPowerShell,
          },
          onlyShell: cmd,
          recorded: false,
        }),
        "bash-of-the-git-that-runs": () => ({
          launch: noConfiguredBash,
          programs: { [gitBash]: gitBash },
          probed: [cmd, gitBash],
          recorded: true,
        }),
        "bash-of-the-git-that-runs-redirects": () => ({
          launch: noConfiguredBash,
          programs: { [gitBash]: gitBash },
          startup: { GIT_TRACE2_MAX_FILES: "1" },
          onlyShell: gitBash,
          probed: [cmd, gitBash],
          recorded: false,
        }),
        "bash-on-path-where-git-has-none": () => ({
          launch: noConfiguredBash,
          programs: { bash: otherBash },
          probed: [cmd, otherBash],
          recorded: true,
        }),
        // It starts Linux programs, which no probe here speaks for.
        "bash-of-wsl": () => ({
          launch: noConfiguredBash,
          programs: { bash: "C:\\Windows\\System32\\bash.exe" },
          probed: [cmd],
          recorded: true,
        }),
        "zsh-on-path-where-no-bash-can-start-it": () => ({
          launch: noConfiguredBash,
          programs: { zsh: "D:\\tools\\zsh.exe" },
          probed: [],
          recorded: false,
        }),
        "another-cmd-on-path": () => ({
          programs: { cmd: otherCmd },
          probed: [cmd, launchEnv.CLAUDE_CODE_GIT_BASH_PATH, otherCmd],
          recorded: true,
        }),
        "script-on-path-by-the-name-of-cmd": () => ({
          programs: { cmd: "D:\\tools\\cmd.bat" },
          probed: [],
          recorded: false,
        }),
        "script-on-path-by-the-name-of-bash": () => ({
          programs: { bash: "D:\\tools\\bash.ps1" },
          probed: [],
          recorded: false,
        }),
        "stdout-held": () => ({ mode: "stdout-held", recorded: false }),
        hang: () => ({ mode: "hang", recorded: false }),
      }),
    )(
      "records a run only if every shell keeps its traces, and ends what a probe leaves: %s",
      checkWindowsCase,
    );
  });
});
