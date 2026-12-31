// @effect-diagnostics nodeBuiltinImport:off -- Synchronous SHA-256 keys, path joins, and direct/shell canary git execution keep per-thread tracing portable without expanding adapter Effect requirements.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  holdProcessGroup,
  ownProcessGroup,
  type OwnedProcessGroup,
} from "@t3tools/shared/processGroup";
import { asciiUpperCase, SpawnExecutableResolution } from "@t3tools/shared/shell";
import { endingWindowsTrees } from "@t3tools/shared/windowsProcessTree";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import {
  COMMAND_REPORT,
  COMMAND_REPORT_NAMES,
  GIT_TRACE2_ENV_VARS_ENV,
  type ReportedEnvironment,
  TRACE2_CANARY_CONFIG_KEY,
  type Trace2FileInspection,
  inspectTrace2File,
  judgeTrace2Files,
  launchValuesOf,
} from "./gitTraceReader.ts";
import { SCRATCH_FOLDER_NAME } from "./ProviderHost.ts";

export const GIT_TRACE2_EVENT_ENV = "GIT_TRACE2_EVENT";
const GIT_TRACE2_MAX_FILES_ENV = "GIT_TRACE2_MAX_FILES";
const GIT_EXEC_PATH_ENV = "GIT_EXEC_PATH";
export const THREAD_GIT_TRACE_DIR_NAME = "git-trace2";
const TRACE2_GIT_PROBE_TIMEOUT_MS = 5_000;
const TRACE2_WINDOWS_SHELL_PROBE_TIMEOUT_MS = 15_000;
const TRACE2_POSIX_TOTAL_PROBE_BUDGET_MS = 10_000;
const TRACE2_WINDOWS_TOTAL_PROBE_BUDGET_MS = 30_000;
const SHELL_PROBE_CONCURRENCY = 4;
const TRACE2_EXIT_DRAIN_MS = 150;
/** Live adapter tests lift all three deadlines so a stalled host cannot change the verdict. */
export const GitTraceProbeTimeoutFloor = Context.Reference<Duration.Duration>(
  "@t3tools/provider-core/server/threadGitTrace/GitTraceProbeTimeoutFloor",
  { defaultValue: () => Duration.zero },
);
const TRACE2_SHELL_PROBE_MAX_STDOUT_BYTES = 256 * 1024;
type StartableShellKind = "sh" | "bash" | "zsh" | "fish";
const POSIX_MODE_ENV_NAMES = ["POSIXLY_CORRECT", "POSIX_PEDANTIC", "SHELLOPTS"];
/** What decides, beside HOME, which startup files each shell reads and how it runs them. */
const STARTUP_ENV_BY_SHELL_KIND: Readonly<Record<StartableShellKind, ReadonlyArray<string>>> = {
  // Often bash under another name.
  sh: ["ENV", "BASHOPTS", ...POSIX_MODE_ENV_NAMES],
  bash: ["BASH_ENV", "BASHOPTS", ...POSIX_MODE_ENV_NAMES],
  zsh: ["ZDOTDIR"],
  fish: [
    "XDG_CONFIG_HOME",
    "XDG_CONFIG_DIRS",
    "XDG_DATA_HOME",
    "XDG_DATA_DIRS",
    "fish_function_path",
  ],
};
/** What fish reads below HOME without the variable, so that setting it to this changes nothing. */
const FISH_FOLDER_BELOW_HOME: Readonly<Record<string, string>> = {
  XDG_CONFIG_HOME: ".config",
  XDG_DATA_HOME: ".local/share",
};
const SHELL_NAMES = Object.keys(STARTUP_ENV_BY_SHELL_KIND) as ReadonlyArray<StartableShellKind>;
const STARTUP_ENV_NAMES = [
  ...new Set(["HOME", ...Object.values(STARTUP_ENV_BY_SHELL_KIND).flat()]),
];
const CANARY_KEY_ENV = "T3_GIT_TRACE_CANARY_KEY";
/** The script of the shell a probe starts. The shells that one starts in turn run the two below. */
const PROBE_SCRIPT_ENV = "T3_GIT_TRACE_PROBE_SCRIPT";
const CANARY_SCRIPT_ENV = "T3_GIT_TRACE_CANARY_SCRIPT";
const FISH_CANARY_SCRIPT_ENV = "T3_GIT_TRACE_FISH_CANARY_SCRIPT";
/** Tells how the shell that ran the canary was started, and how that shell found Git. */
const CANARY_START_ENV = "T3_GIT_TRACE_CANARY_START";
const PROVIDER_SHELL_START = "provider";
const GIT_FROM_PATH_SUFFIX = " (git from PATH)";
/** The PATH of a Windows shell in Windows form: Git reports its own folders in front of PATH. */
const WINDOWS_PATH_ENV = "T3_GIT_TRACE_WINDOWS_PATH";
/** PowerShell puts its own folder first on PATH. */
const POWERSHELL_HOME_ENV = "T3_GIT_TRACE_POWERSHELL_HOME";
/** Holds the file that a command starts when it names the shell. */
const shellPathEnvOf = (name: StartableShellKind) => `T3_GIT_TRACE_${name.toUpperCase()}_PATH`;
/** What Git reports with each canary, as the shell that ran it exported it. */
const CANARY_REPORT = [
  // First, because the reader takes any list that starts with them.
  ...COMMAND_REPORT_NAMES,
  GIT_TRACE2_MAX_FILES_ENV,
  CANARY_START_ENV,
  WINDOWS_PATH_ENV,
  POWERSHELL_HOME_ENV,
  "SHELL",
  "PATHEXT",
  "COMSPEC",
  ...SHELL_NAMES.map(shellPathEnvOf),
  ...STARTUP_ENV_NAMES.filter((name) => !COMMAND_REPORT_NAMES.includes(name)),
].join(",");
/**
 * What a POSIX shell or fish gets as its argument to run the script in `variable`. The script itself
 * is too long for one: SentinelOne on macOS takes the argument of `sh -lc` for a path and kills the
 * shell when that path is too long to check.
 */
const runScriptIn = (variable: string) => `eval "$${variable}"`;
const GIT_CANARY_COMMAND = `git -c "${TRACE2_CANARY_CONFIG_KEY}=$${CANARY_KEY_ENV}" --version >/dev/null`;
/**
 * Valid in every POSIX shell and in fish. Git runs as a command types it, where `eval` lets an alias
 * from a startup file apply, and as the shells below find it, whom no function or alias here reaches.
 */
const GIT_CANARY = `eval '${GIT_CANARY_COMMAND}' && command env ${CANARY_START_ENV}="$${CANARY_START_ENV}${GIT_FROM_PATH_SUFFIX}" ${GIT_CANARY_COMMAND}`;
/**
 * Git reports the shells, because startup files can print. No canary where that report would lie:
 * Git leaves out an empty variable, which can still change how a shell starts, names an exec path
 * even when nothing sets one, and a function or an alias can start its shell in any way.
 */
const POSIX_CANARY = [
  // A startup file can define an alias and leave aliases off, and a command turn them on.
  `if [ -n "\${ZSH_VERSION-}" ]; then setopt aliases; elif [ -n "\${BASH_VERSION-}" ]; then shopt -s expand_aliases; fi; `,
  // The login profile of Git for Windows sets this one for itself alone, without exporting it. The
  // key proves that the shell lists what it exports.
  `case "$(export -p)" in *" ${GIT_EXEC_PATH_ENV}"=*) exit 0 ;; *" ${CANARY_KEY_ENV}"=*) ;; *) exit 0 ;; esac; `,
  ...STARTUP_ENV_NAMES.map((name) => `[ -n "\${${name}-unset}" ] || exit 0; `),
  ...SHELL_NAMES.map((name) => {
    const variable = shellPathEnvOf(name);
    return `export ${variable}="$(command -v ${name})"; case "$${variable}" in ""|/*) ;; *) exit 0 ;; esac; `;
  }),
  // Only Git Bash and its kin have this file.
  `if [ -x /usr/bin/cygpath ]; then export ${WINDOWS_PATH_ENV}="$(/usr/bin/cygpath -wp "$PATH")"; fi; `,
  GIT_CANARY,
].join("");
const FISH_CANARY = [
  `if set -qx ${GIT_EXEC_PATH_ENV}; exit 0; end; `,
  ...STARTUP_ENV_NAMES.map((name) => `if set -q ${name}; and test -z "$${name}"; exit 0; end; `),
  ...SHELL_NAMES.map((name) => {
    const variable = shellPathEnvOf(name);
    return `set -gx ${variable} (command -s ${name}); if functions -q ${name}; or not string match -qr '^(/|$)' -- "$${variable}"; exit 0; end; `;
  }),
  GIT_CANARY,
].join("");
/**
 * The ways a command can start a shell, as variables for `env` and a flag: startup files can
 * redirect only these. A bash that takes itself for a remote one, as it does at shell level 1 when
 * its stdin is a socket, reads .bashrc instead of BASH_ENV. Claude Code gives its shells a socket.
 */
const shellStartsOf = (kind: StartableShellKind): ReadonlyArray<readonly [string, string]> =>
  kind === "bash"
    ? [
        ["SHLVL=1 ", "-c"],
        ["", "-lc"],
        ["SHLVL=0 SSH2_CLIENT=1 ", "-c"],
      ]
    : [
        ["", "-c"],
        ["", "-lc"],
      ];
const shellStartIdsOf = (kind: StartableShellKind, shell: string): ReadonlyArray<string> =>
  shellStartsOf(kind).map(([variables, flag]) => `${shell} ${variables}${flag}`);
/** Commands for any shell that each start `shell` one way, with the shell word that names it. */
const nestedCanariesOf = (
  kind: StartableShellKind,
  shell: string,
  shellWord: string,
): ReadonlyArray<string> => {
  const script = kind === "fish" ? FISH_CANARY_SCRIPT_ENV : CANARY_SCRIPT_ENV;
  const ids = shellStartIdsOf(kind, shell);
  return shellStartsOf(kind).map(
    ([variables, flag], index) =>
      `command env ${CANARY_START_ENV}='${ids[index]}' ${variables}${shellWord} ${flag} '${runScriptIn(script)}' &`,
  );
};

/** A shell the provider can start that is not the one its name finds on PATH. */
interface OffPathShell {
  readonly kind: StartableShellKind;
  readonly path: string;
}
/** Needs no escaping between single quotes, in POSIX shells and in fish. */
const PLAINLY_QUOTED_ABSOLUTE_PATH_RE = /^\/[^'\\\p{Cc}]*$/u;

interface CanaryScripts {
  readonly posix: string;
  readonly fish: string;
}

/**
 * The canary of a shell the provider starts, then one from each shell a command there can start, by
 * name or by the path of a provider's shell: all in turn read what the first one exports. Only the
 * provider's shell starts others. One that gets this script by mistake would start seven more, and
 * so would each of those, until the machine has no process left.
 */
export function buildCanaryScripts(offPathShells: ReadonlyArray<OffPathShell>): CanaryScripts {
  const named = SHELL_NAMES.map((name) => {
    const word = `"$${shellPathEnvOf(name)}"`;
    return { word, canaries: nestedCanariesOf(name, name, word) };
  });
  const byPath = offPathShells.flatMap(({ kind, path }) =>
    nestedCanariesOf(kind, path, `'${path}'`),
  );
  const posixNested = [
    ...named.map(({ word, canaries }) => `if [ -n ${word} ]; then ${canaries.join(" ")} fi; `),
    ...byPath.map((canary) => `${canary} `),
  ].join("");
  const fishStart = (canary: string) => `${canary}; set -g _t3_pids $_t3_pids $last_pid; `;
  const fishNested = [
    ...named.map(
      ({ word, canaries }) => `if test -n ${word}; ${canaries.map(fishStart).join("")}end; `,
    ),
    ...byPath.map(fishStart),
  ].join("");
  return {
    posix: `${POSIX_CANARY} && if [ "$${CANARY_START_ENV}" = ${PROVIDER_SHELL_START} ]; then (${posixNested}wait); fi`,
    fish: `${FISH_CANARY}; and if test "$${CANARY_START_ENV}" = ${PROVIDER_SHELL_START}; set -g _t3_pids; ${fishNested}wait $_t3_pids; end`,
  };
}
const WINDOWS_SHELL_NAMES = [...SHELL_NAMES, "cmd", "pwsh", "powershell"];
/** The programs that decide where a Windows command and the shells it starts write their traces. */
const WINDOWS_PROGRAM_NAMES = ["git", ...WINDOWS_SHELL_NAMES].join("|");
/** Any extension: which ones a shell tries, and in which order, is its own choice. */
const WINDOWS_PROGRAM_FILE_RE = new RegExp(`^(${WINDOWS_PROGRAM_NAMES})(?:\\.[^.]+)?$`, "iu");
const CMD_CANARY = `set ${WINDOWS_PATH_ENV}=%PATH%&&if not defined ${GIT_EXEC_PATH_ENV} git -c ${TRACE2_CANARY_CONFIG_KEY}=%${CANARY_KEY_ENV}% --version`;
/**
 * PowerShell starts no shell here, but gives no canary when its profile replaced one, or Git, under
 * any name a command can use for it: `git`, `git.exe` or a path.
 */
export const POWERSHELL_CANARY = [
  "$ErrorActionPreference = 'Stop'",
  `if ((Test-Path env:${GIT_EXEC_PATH_ENV}) -or (Get-ChildItem function:, alias: | Where-Object { $_.Name -match '^(.*[\\\\/])?(${WINDOWS_PROGRAM_NAMES})(\\.[^\\\\/]*)?$' })) { exit 0 }`,
  `$env:${WINDOWS_PATH_ENV} = $env:PATH`,
  `$env:${POWERSHELL_HOME_ENV} = $PSHOME`,
  `& git -c ('${TRACE2_CANARY_CONFIG_KEY}=' + $env:${CANARY_KEY_ENV}) --version | Out-Null`,
  "exit $LASTEXITCODE",
].join("; ");
const SOURCE_CLAUDE_ENV_FILE = `if [ -n "\${CLAUDE_ENV_FILE:-}" ] && [ -f "\${CLAUDE_ENV_FILE}" ]; then . "\${CLAUDE_ENV_FILE}"; fi; `;
const BASH_EXPAND_ALIASES_AND_RC = `shopt -s expand_aliases 2>/dev/null || true; if [ -n "\${HOME:-}" ] && [ -f "\${HOME}/.bashrc" ]; then . "\${HOME}/.bashrc"; fi; ${SOURCE_CLAUDE_ENV_FILE}`;
const ZSH_EXPAND_ALIASES_AND_HOME_RC = `setopt aliases 2>/dev/null || true; if [ -n "\${HOME:-}" ] && [ -f "\${HOME}/.zshrc" ]; then . "\${HOME}/.zshrc"; fi; ${SOURCE_CLAUDE_ENV_FILE}`;
const ZSH_EXPAND_ALIASES_AND_ZDOTDIR_RC = `setopt aliases 2>/dev/null || true; _t3_zdot="\${ZDOTDIR:-\${HOME:-}}"; if [ -n "\${_t3_zdot}" ] && [ -f "\${_t3_zdot}/.zshrc" ]; then . "\${_t3_zdot}/.zshrc"; fi; ${SOURCE_CLAUDE_ENV_FILE}`;
const SH_ENV_RC = `if [ -n "\${ENV:-}" ] && [ -f "\${ENV}" ]; then . "\${ENV}"; fi; ${SOURCE_CLAUDE_ENV_FILE}`;

/**
 * After a startup file, so that its aliases change no word of the canary, which turns them on again
 * for the commands it runs. Dash cannot turn them off.
 */
const PARSE_WITHOUT_ALIASES = `if [ -n "\${ZSH_VERSION-}" ]; then unsetopt aliases; elif [ -n "\${BASH_VERSION-}" ]; then shopt -u expand_aliases; fi; `;

type ThreadGitTraceZshRcLocation = "home" | "zdotdir";
type ThreadGitTraceZshRcLocations = readonly [
  ThreadGitTraceZshRcLocation,
  ...Array<ThreadGitTraceZshRcLocation>,
];

export interface ThreadGitTraceShellLaunch {
  readonly provider: "claude" | "codex" | "acp" | "pi" | "generic";
  /** Which zsh rc location(s) to source with aliases enabled, probed separately when both are listed. */
  readonly zshRcLocations: ThreadGitTraceZshRcLocations;
  /** Whether the provider consults the OS account shell (`userInfo().shell`) even when `SHELL` is set. */
  readonly includeAccountShell: boolean;
}

export const CLAUDE_GIT_TRACE_SHELL_LAUNCH: ThreadGitTraceShellLaunch = {
  provider: "claude",
  // Claude Code's zsh snapshot sources `$HOME/.zshrc` even when `ZDOTDIR` differs from `$HOME`.
  zshRcLocations: ["home"],
  includeAccountShell: false,
};

export const CODEX_GIT_TRACE_SHELL_LAUNCH: ThreadGitTraceShellLaunch = {
  provider: "codex",
  // Codex reads the OS account passwd shell and uses standard zsh `${ZDOTDIR:-$HOME}/.zshrc`.
  zshRcLocations: ["zdotdir"],
  includeAccountShell: true,
};

export const ACP_GIT_TRACE_SHELL_LAUNCH: ThreadGitTraceShellLaunch = {
  provider: "acp",
  zshRcLocations: ["home", "zdotdir"],
  includeAccountShell: true,
};

export const PI_GIT_TRACE_SHELL_LAUNCH: ThreadGitTraceShellLaunch = {
  provider: "pi",
  zshRcLocations: ["home", "zdotdir"],
  includeAccountShell: true,
};

export const GENERIC_GIT_TRACE_SHELL_LAUNCH: ThreadGitTraceShellLaunch = {
  provider: "generic",
  zshRcLocations: ["home", "zdotdir"],
  includeAccountShell: true,
};

const TRACE2_DISCARD_SENTINEL = "git-trace2-discard";
export const TRACE2_FILES_MAX = 2_000;
const TRACE2_FILE_BYTES_MAX = 4 * 1024 * 1024;

export const threadGitTraceEnvironmentEntries = (
  traceEventsDir: string | undefined,
): Readonly<Record<string, string>> =>
  traceEventsDir === undefined
    ? {}
    : {
        [GIT_TRACE2_EVENT_ENV]: traceEventsDir,
        [GIT_TRACE2_MAX_FILES_ENV]: String(TRACE2_FILES_MAX),
        [GIT_TRACE2_ENV_VARS_ENV]: COMMAND_REPORT,
      };

const MANAGED_GIT_TRACE_ENV_NAMES = new Set(Object.keys(threadGitTraceEnvironmentEntries("")));

export const isManagedGitTraceEnvName = (name: string): boolean =>
  MANAGED_GIT_TRACE_ENV_NAMES.has(asciiUpperCase(name));

export const threadGitTraceKey = (id: string): string =>
  NodeCrypto.createHash("sha256").update(id).digest("hex");

export const threadGitTracePaths = (
  stateDir: string,
  threadId: string,
): {
  readonly rootDir: string;
  readonly eventsDir: string;
  readonly runsDir: string;
} => {
  const rootDir = NodePath.join(stateDir, THREAD_GIT_TRACE_DIR_NAME, threadGitTraceKey(threadId));
  return {
    rootDir,
    eventsDir: NodePath.join(rootDir, "events"),
    runsDir: NodePath.join(rootDir, "runs"),
  };
};

/**
 * Strips any inherited case-variant of the managed Trace2 variables and sets them for the thread's
 * capped Trace2 directory only when `traceEventsDir` applies.
 */
export function withThreadGitTraceEnvironment(
  environment: Readonly<NodeJS.ProcessEnv>,
  traceEventsDir: string | undefined,
): Record<string, string> {
  const stripped: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined || isManagedGitTraceEnvName(key)) continue;
    stripped[key] = value;
  }
  return traceEventsDir === undefined
    ? stripped
    : { ...stripped, ...threadGitTraceEnvironmentEntries(traceEventsDir) };
}

const defaultScratchFolderRoot = (baseDir: string): string =>
  NodePath.resolve(baseDir, SCRATCH_FOLDER_NAME);

export const resolveDirectScratchChild = Effect.fn("ThreadGitTrace.resolveDirectScratchChild")(
  function* (input: {
    readonly baseDir: string;
    readonly cwd: string;
    readonly scratchRoot?: string | undefined;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const candidateRoot = input.scratchRoot ?? defaultScratchFolderRoot(input.baseDir);
    const stat = yield* fileSystem
      .stat(input.cwd)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    if (stat?.type !== "Directory") return null;
    const realRoot = yield* fileSystem
      .realPath(candidateRoot)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    if (realRoot === null) return null;
    const realCwd = yield* fileSystem.realPath(input.cwd);
    return realCwd !== realRoot && NodePath.dirname(realCwd) === realRoot ? realCwd : null;
  },
);

const makePrivateDirectory = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  dir: string,
) {
  yield* fileSystem.makeDirectory(dir, { recursive: true, mode: 0o700 });
  if (!(yield* HostProcess.isWindows)) {
    yield* fileSystem.chmod(dir, 0o700);
  }
});

/**
 * Allocates the per-thread Git Trace2 directory when `cwd` is a managed scratch folder.
 * Repository threads return `undefined` so large test runs pay no Trace2 file overhead.
 */
export const prepareThreadGitTrace = Effect.fn("ThreadGitTrace.prepare")(
  function* (input: {
    readonly baseDir: string;
    readonly stateDir: string;
    readonly threadId: string;
    readonly cwd: string | null | undefined;
    readonly scratchRoot?: string | undefined;
  }) {
    const cwd = input.cwd;
    if (cwd === null || cwd === undefined || cwd === "") return undefined;
    if ((yield* resolveDirectScratchChild({ ...input, cwd })) === null) return undefined;
    const fileSystem = yield* FileSystem.FileSystem;
    const { rootDir, eventsDir } = threadGitTracePaths(input.stateDir, input.threadId);
    yield* makePrivateDirectory(fileSystem, rootDir);
    yield* makePrivateDirectory(fileSystem, eventsDir);
    return eventsDir;
  },
  (effect, input) =>
    effect.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("failed to prepare thread git trace directory", {
          threadId: input.threadId,
          cause,
        }).pipe(Effect.as(undefined)),
      ),
    ),
);

export function hasExactManagedGitTraceEnvironment(
  environment: Readonly<NodeJS.ProcessEnv>,
  expectedEventsDir: string,
): boolean {
  const expected = threadGitTraceEnvironmentEntries(expectedEventsDir);
  const matched = new Set<string>();
  for (const [key, value] of Object.entries(environment)) {
    const upper = asciiUpperCase(key);
    if (!MANAGED_GIT_TRACE_ENV_NAMES.has(upper)) continue;
    if (value !== expected[upper]) return false;
    matched.add(upper);
  }
  return matched.size === MANAGED_GIT_TRACE_ENV_NAMES.size;
}

interface SpawnedProbe {
  readonly child: NodeChildProcess.ChildProcess;
  readonly ownedGroup: OwnedProcessGroup | undefined;
}

function teardownProbeProcess(spawned: SpawnedProbe, platform: NodeJS.Platform): void {
  const { child, ownedGroup } = spawned;
  try {
    child.stdout?.destroy();
  } catch {
    // Ignore stream teardown errors.
  }
  if (platform !== "win32") {
    try {
      ownedGroup?.signal("SIGKILL");
    } catch {
      // Ignore ESRCH when the owned process group has already exited.
    }
    try {
      ownedGroup?.release();
    } catch {
      // Ignore holder pipe teardown errors.
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // Ignore already-exited child errors.
    }
  } else {
    try {
      child.kill();
    } catch {
      // Ignore already-exited child errors.
    }
  }
  try {
    child.unref();
  } catch {
    // Ignore already-unreffed child errors.
  }
}

const runWindowsTreeProbe = Effect.fnUntraced(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  file: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env?: Readonly<NodeJS.ProcessEnv>;
    readonly timeoutMs: number;
    readonly drain: Duration.Duration;
  },
): Effect.fn.Return<{ readonly ok: boolean; readonly stdout: string }> {
  const liveClock = Clock.Clock.defaultValue();
  const treeSpawner = endingWindowsTrees(spawner, "win32", "leftBehind");
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* treeSpawner.spawn(
        ChildProcess.make(file, [...args], {
          cwd: options.cwd,
          ...(options.env === undefined ? {} : { env: options.env, extendEnv: false }),
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
          forceKillAfter: "1 second",
        }),
      );
      const stdoutEffect = handle.stdout.pipe(
        Stream.runFold(
          () => ({ chunks: [] as Array<Uint8Array>, bytes: 0 }),
          (acc, chunk) => {
            if (acc.bytes >= TRACE2_SHELL_PROBE_MAX_STDOUT_BYTES) return acc;
            const remaining = TRACE2_SHELL_PROBE_MAX_STDOUT_BYTES - acc.bytes;
            acc.chunks.push(chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining));
            acc.bytes += Math.min(chunk.byteLength, remaining);
            return acc;
          },
        ),
        Effect.map(({ chunks }) => Buffer.concat(chunks).toString("utf8")),
      );
      const exitCodeEffect = yield* Effect.cached(handle.exitCode);
      return yield* Effect.raceFirst(
        Effect.all([exitCodeEffect, stdoutEffect], { concurrency: "unbounded" }).pipe(
          Effect.map(([exitCode, stdout]) => ({
            ok: exitCode === 0,
            stdout: exitCode === 0 ? stdout : "",
          })),
        ),
        exitCodeEffect.pipe(
          Effect.andThen(Effect.sleep(options.drain)),
          Effect.as({ ok: false, stdout: "" }),
        ),
      ).pipe(
        Effect.timeoutOption(Duration.millis(options.timeoutMs)),
        Effect.map(Option.getOrElse(() => ({ ok: false, stdout: "" }))),
        Effect.provideService(Clock.Clock, liveClock),
      );
    }),
  ).pipe(Effect.orElseSucceed(() => ({ ok: false, stdout: "" })));
});

const runProcessProbe = Effect.fnUntraced(function* (
  file: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env?: Readonly<NodeJS.ProcessEnv>;
    readonly timeoutMs?: number;
    readonly platform?: NodeJS.Platform;
  },
): Effect.fn.Return<{ readonly ok: boolean; readonly stdout: string }> {
  const platform = options.platform ?? (yield* HostProcess.Platform);
  const floor = yield* GitTraceProbeTimeoutFloor;
  const drain = Duration.max(floor, Duration.millis(TRACE2_EXIT_DRAIN_MS));
  const timeoutMs = Math.max(
    Duration.toMillis(floor),
    options.timeoutMs ?? TRACE2_GIT_PROBE_TIMEOUT_MS,
  );
  if (timeoutMs <= 0) return { ok: false, stdout: "" };
  if (platform === "win32") {
    const spawnerOption = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    if (Option.isSome(spawnerOption)) {
      return yield* runWindowsTreeProbe(spawnerOption.value, file, args, {
        cwd: options.cwd,
        ...(options.env === undefined ? {} : { env: options.env }),
        timeoutMs,
        drain,
      });
    }
  }
  const liveClock = Clock.Clock.defaultValue();
  const exited = yield* Deferred.make<{
    readonly ok: boolean;
  }>();
  const stdoutEnded = yield* Deferred.make<string | null>();
  const chunks: Array<Buffer> = [];
  let collectedBytes = 0;

  return yield* Effect.acquireUseRelease(
    Effect.sync((): SpawnedProbe | undefined => {
      try {
        const held =
          platform !== "win32"
            ? holdProcessGroup(
                {
                  command: file,
                  args,
                  cwd: options.cwd,
                  ...(options.env === undefined ? {} : { env: options.env }),
                },
                { fd: 3, endGroupAfterSeconds: 0 },
              )
            : undefined;
        const child = NodeChildProcess.spawn(
          held?.command ?? file,
          held ? [...held.args] : [...args],
          {
            cwd: options.cwd,
            env: options.env,
            stdio:
              held === undefined
                ? ["ignore", "pipe", "ignore"]
                : ["ignore", "pipe", "ignore", "pipe"],
            detached: platform !== "win32",
            windowsHide: true,
          },
        );
        const ownedGroup =
          platform !== "win32"
            ? ownProcessGroup(child, held === undefined ? undefined : 3)
            : undefined;
        if (child.stdout === null) {
          Deferred.doneUnsafe(stdoutEnded, Exit.succeed(""));
        } else {
          child.stdout.on("data", (chunk: Buffer | string) => {
            if (collectedBytes >= TRACE2_SHELL_PROBE_MAX_STDOUT_BYTES) return;
            const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
            const remaining = TRACE2_SHELL_PROBE_MAX_STDOUT_BYTES - collectedBytes;
            chunks.push(buf.byteLength <= remaining ? buf : buf.subarray(0, remaining));
            collectedBytes += Math.min(buf.byteLength, remaining);
          });
          // Track stdout EOF directly rather than child "close": the process-group holder keeps
          // fd 3 open until release(), so "close" would never fire while the holder is active.
          child.stdout.once("end", () => {
            Deferred.doneUnsafe(stdoutEnded, Exit.succeed(Buffer.concat(chunks).toString("utf8")));
          });
          child.stdout.once("error", () => {
            Deferred.doneUnsafe(stdoutEnded, Exit.succeed(null));
          });
          child.stdout.once("close", () => {
            Deferred.doneUnsafe(stdoutEnded, Exit.succeed(null));
          });
        }
        child.once("error", () => {
          Deferred.doneUnsafe(exited, Exit.succeed({ ok: false }));
          Deferred.doneUnsafe(stdoutEnded, Exit.succeed(null));
        });
        child.once("exit", (code, signal) => {
          Deferred.doneUnsafe(exited, Exit.succeed({ ok: code === 0 && signal === null }));
        });
        return { child, ownedGroup };
      } catch {
        return undefined;
      }
    }),
    (spawned) => {
      if (spawned === undefined) return Effect.succeed({ ok: false, stdout: "" });
      return Effect.raceFirst(
        Effect.all([Deferred.await(exited), Deferred.await(stdoutEnded)], {
          concurrency: "unbounded",
        }).pipe(
          Effect.map(([exitResult, stdout]) => ({
            ok: exitResult.ok && stdout !== null,
            stdout: exitResult.ok && stdout !== null ? stdout : "",
          })),
        ),
        Deferred.await(exited).pipe(
          Effect.andThen(Effect.sleep(drain)),
          Effect.as({ ok: false, stdout: "" }),
        ),
      ).pipe(
        Effect.timeoutOption(Duration.millis(timeoutMs)),
        Effect.map(Option.getOrElse(() => ({ ok: false, stdout: "" }))),
        Effect.provideService(Clock.Clock, liveClock),
      );
    },
    (spawned) =>
      Effect.sync(() => {
        if (spawned !== undefined) {
          teardownProbeProcess(spawned, platform);
        }
      }),
  );
});

const runGitProbe = (
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env?: Readonly<NodeJS.ProcessEnv>;
    readonly timeoutMs?: number;
    readonly platform?: NodeJS.Platform;
  },
): Effect.Effect<{ readonly ok: boolean; readonly stdout: string }> =>
  runProcessProbe("git", args, options);

/** Whether `remoteName` has a URL in the repository that `repositoryArgs` name. */
const isConfiguredGitRemote = (
  repositoryArgs: readonly [string, string],
  remoteName: string,
): Effect.Effect<boolean> =>
  runGitProbe([...repositoryArgs, "config", "--get", `remote.${remoteName}.url`], {
    cwd: repositoryArgs[1],
    // A variable that leads Git elsewhere here would answer for another repository.
    env: Object.fromEntries(
      Object.entries(withThreadGitTraceEnvironment(process.env, undefined)).filter(
        ([name]) => !asciiUpperCase(name).startsWith("GIT_"),
      ),
    ),
  }).pipe(Effect.map(({ ok, stdout }) => ok && stdout.trim().length > 0));

/** The environment of every canary that wrote its trace into `eventsDir` after `priorEntries`. */
const readCanariesInDir = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  eventsDir: string,
  canaryKey: string,
  priorEntries: ReadonlySet<string> = new Set(),
) {
  const canaries: Array<ReportedEnvironment> = [];
  const entries = yield* fileSystem.readDirectory(eventsDir);
  if (entries.length > TRACE2_FILES_MAX || entries.includes(TRACE2_DISCARD_SENTINEL)) {
    return canaries;
  }
  for (const entry of entries) {
    if (priorEntries.has(entry)) continue;
    const filePath = NodePath.join(eventsDir, entry);
    const stat = yield* fileSystem.lstat(filePath);
    if (stat.type !== "File" || Number(stat.size) > TRACE2_FILE_BYTES_MAX) continue;
    const inspected = inspectTrace2File(yield* fileSystem.readFileString(filePath));
    for (const { runKey, environment } of inspected.canaries) {
      if (runKey === canaryKey) canaries.push(environment);
    }
  }
  return canaries;
});

function mergeProbeEnvironment(
  layers: ReadonlyArray<Readonly<NodeJS.ProcessEnv>>,
  platform: NodeJS.Platform,
): Record<string, string> {
  const entries = new Map<string, readonly [string, string]>();
  const keyOf = (name: string) => (platform === "win32" ? asciiUpperCase(name) : name);
  for (const layer of layers) {
    for (const [key, value] of Object.entries(layer)) {
      const lookup = keyOf(key);
      if (value === undefined) {
        entries.delete(lookup);
      } else {
        entries.set(lookup, [key, value]);
      }
    }
  }
  return Object.fromEntries(entries.values());
}

/** Only Windows ignores the case of a name: a POSIX `shell` is not `SHELL`. */
function getProbeEnvValue(
  environment: Readonly<NodeJS.ProcessEnv>,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  for (const [key, value] of Object.entries(environment)) {
    const matches =
      platform === "win32" ? asciiUpperCase(key) === asciiUpperCase(name) : key === name;
    if (matches && typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function classifyPosixShell(shellPath: string): StartableShellKind | "unknown" {
  // Splits at both separators, as Git Bash names its shells with forward slashes.
  const base = NodePath.win32
    .basename(shellPath)
    .toLowerCase()
    .replace(/\.exe$/u, "");
  if (base === "bash" || base === "rbash") return "bash";
  if (base === "zsh") return "zsh";
  if (
    base === "sh" ||
    base === "dash" ||
    base === "ash" ||
    base === "ksh" ||
    base === "ksh93" ||
    base === "mksh" ||
    base === "pdksh"
  ) {
    return "sh";
  }
  if (base === "fish") return "fish";
  return "unknown";
}

/**
 * Git Bash's canaries start and report only the shells it finds by name. Those stand for a bash or
 * an sh at any other path too, but not for a zsh or a fish installed elsewhere.
 */
const gitBashStandsFor = (shellPath: string): boolean => {
  const kind = classifyPosixShell(shellPath);
  return kind === "bash" || kind === "sh";
};

const isExecutablePosixFile = (filePath: string): Effect.Effect<boolean> =>
  Effect.promise(async () => {
    try {
      await NodeFSP.access(filePath, NodeFSP.constants.X_OK);
      return (await NodeFSP.stat(filePath)).isFile();
    } catch {
      return false;
    }
  });

interface ShellProbeSpec {
  readonly label: string;
  readonly file: string;
  readonly args: ReadonlyArray<string>;
  /** What `args` run from `PROBE_SCRIPT_ENV`. */
  readonly script?: string;
  /** Whether its canary starts and reports the shells a command can start. */
  readonly startsShells: boolean;
  readonly isPowerShell?: true;
}

function buildPosixShellProbes(
  shellPath: string,
  canaries: CanaryScripts,
  zshRcLocations: ThreadGitTraceZshRcLocations,
  probeEnv: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): ReadonlyArray<ShellProbeSpec> | undefined {
  const kind = classifyPosixShell(shellPath);
  if (kind === "unknown") return undefined;
  const probes: Array<ShellProbeSpec> = [];
  const script = kind === "fish" ? canaries.fish : canaries.posix;
  // `sourceStartup` stays in the argument, where a provider has it: zsh tells a startup file when an
  // `eval` reads it.
  const add = (flag: "-c" | "-lc", sourceStartup = "", labelSuffix = "") => {
    probes.push({
      label: `${shellPath} ${flag}${labelSuffix}`,
      file: shellPath,
      args: [flag, `${sourceStartup}${runScriptIn(PROBE_SCRIPT_ENV)}`],
      script,
      startsShells: true,
    });
  };
  const addWithLogin = (sourceStartup?: string, labelSuffix?: string) => {
    add("-c", sourceStartup, labelSuffix);
    add("-lc", sourceStartup, labelSuffix);
  };
  switch (kind) {
    case "fish":
      addWithLogin();
      break;
    case "bash":
      addWithLogin(`${BASH_EXPAND_ALIASES_AND_RC}${PARSE_WITHOUT_ALIASES}`);
      break;
    case "zsh":
      for (const rcLocation of zshRcLocations) {
        const sourceRc =
          rcLocation === "home"
            ? ZSH_EXPAND_ALIASES_AND_HOME_RC
            : ZSH_EXPAND_ALIASES_AND_ZDOTDIR_RC;
        addWithLogin(`${sourceRc}${PARSE_WITHOUT_ALIASES}`, ` (${rcLocation}-rc)`);
      }
      break;
    case "sh":
      addWithLogin();
      if (
        getProbeEnvValue(probeEnv, "ENV", platform) !== undefined ||
        getProbeEnvValue(probeEnv, "CLAUDE_ENV_FILE", platform) !== undefined
      ) {
        add("-c", `${SH_ENV_RC}${PARSE_WITHOUT_ALIASES}`, " (env-rc)");
      }
      break;
  }
  return probes;
}

const readAccountPasswdShell = (): string | undefined => {
  try {
    return NodeOS.userInfo().shell?.trim();
  } catch {
    return undefined;
  }
};

/** Resolves the OS POSIX account shell; overridable in Effect context for deterministic tests. */
export const PosixAccountShell = Context.Reference<() => string | undefined>(
  "@t3tools/provider-core/server/threadGitTrace/PosixAccountShell",
  { defaultValue: () => readAccountPasswdShell },
);

const resolveRealPathOrKeep = (targetPath: string): Effect.Effect<string> =>
  Effect.promise(() => NodeFSP.realpath(targetPath).catch(() => targetPath));

/** Tells shells apart as they tell themselves: a file called `sh` is another shell than as `bash`. */
const shellFileKey = (shellPath: string): Effect.Effect<string> =>
  resolveRealPathOrKeep(shellPath).pipe(
    Effect.map((realPath) => `${NodePath.basename(shellPath).toLowerCase()}\0${realPath}`),
  );

const findOnPath = (
  name: string,
  platform: NodeJS.Platform,
  probeEnv: Readonly<NodeJS.ProcessEnv>,
): Effect.Effect<string | undefined> =>
  Effect.flatMap(SpawnExecutableResolution, (resolve) =>
    Effect.promise(async () => resolve(name, platform, probeEnv, undefined, "probe")),
  );

/** Every shell that the provider starts commands in or that a command can start by name. */
const collectPosixShells = Effect.fnUntraced(function* (
  probeEnv: Readonly<NodeJS.ProcessEnv>,
  shellLaunch: ThreadGitTraceShellLaunch,
  platform: NodeJS.Platform,
): Effect.fn.Return<ReadonlyArray<string>> {
  const shells = ["CLAUDE_CODE_SHELL", "SHELL"]
    .map((name) => getProbeEnvValue(probeEnv, name, platform))
    .filter((shell) => shell !== undefined);
  if (shellLaunch.includeAccountShell || shells.length === 0) {
    const accountShell = (yield* PosixAccountShell)()?.trim();
    // No provider runs commands in an account shell it does not support (/usr/sbin/nologin on
    // service accounts), but in one of those added below.
    if (
      accountShell &&
      classifyPosixShell(accountShell) !== "unknown" &&
      (yield* isExecutablePosixFile(accountShell))
    ) {
      shells.push(accountShell);
    }
  }
  for (const name of SHELL_NAMES) {
    const resolved = yield* findOnPath(name, platform, probeEnv);
    if (resolved !== undefined) shells.push(resolved);
  }
  for (const standardShell of ["/bin/zsh", "/usr/bin/zsh", "/bin/bash", "/bin/sh"]) {
    if (yield* isExecutablePosixFile(standardShell)) shells.push(standardShell);
  }
  const distinct = new Map<string, string>();
  for (const shell of shells) {
    const key = yield* shellFileKey(shell);
    if (!distinct.has(key)) distinct.set(key, shell);
  }
  return [...distinct.values()];
});

/**
 * The provider's shells that a command can start by path only. Undefined when one of them has no
 * path a canary script can start.
 */
const findOffPathShells = Effect.fnUntraced(function* (
  shells: ReadonlyArray<string>,
  probeEnv: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): Effect.fn.Return<ReadonlyArray<OffPathShell> | undefined> {
  const onPath = new Set<string>();
  for (const name of SHELL_NAMES) {
    const resolved = yield* findOnPath(name, platform, probeEnv);
    if (resolved !== undefined) onPath.add(yield* shellFileKey(resolved));
  }
  const offPath: Array<OffPathShell> = [];
  for (const path of shells) {
    const kind = classifyPosixShell(path);
    if (kind === "unknown" || !PLAINLY_QUOTED_ABSOLUTE_PATH_RE.test(path)) return undefined;
    if (!onPath.has(yield* shellFileKey(path))) offPath.push({ kind, path });
  }
  return offPath;
});

const windowsPathKey = (path: string): string => NodePath.win32.resolve(path).toLowerCase();
const WSL_BASH_TARGET =
  /\\WindowsApps\\MicrosoftCorporationII\.WindowsSubsystemForLinux_[^\\]+__8wekyb3d8bbwe\\bash\.exe$/iu;

/** Git for Windows, whose folders hold the Git and the shells that the Git Bash probes cover. */
const GIT_FOR_WINDOWS_EXEC_PATH_RE =
  /^([a-z]:[\\/].+?)[\\/][^\\/]+[\\/]libexec[\\/]git-core[\\/]?$/iu;

/** The install folder of the Git that runs, also where a launcher of Scoop or Chocolatey starts it. */
const gitForWindowsRoot = (launchCanary: ReportedEnvironment): string | undefined =>
  GIT_FOR_WINDOWS_EXEC_PATH_RE.exec(launchCanary[GIT_EXEC_PATH_ENV] ?? "")?.[1];

/**
 * Undefined when a shell that a command can start by name could start others that no probe covers.
 */
const buildWindowsShellProbes = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  probeEnv: Readonly<NodeJS.ProcessEnv>,
  launchCanary: ReportedEnvironment,
  shellLaunch: ThreadGitTraceShellLaunch,
): Effect.fn.Return<ReadonlyArray<ShellProbeSpec> | undefined> {
  const probes: Array<ShellProbeSpec> = [];
  const seen = new Set<string>();
  const isNew = (path: string) => {
    const key = windowsPathKey(path);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  const addCmd = (path: string) => {
    if (!isNew(path)) return;
    probes.push({
      label: `${path} /c`,
      file: path,
      args: ["/c", CMD_CANARY],
      startsShells: false,
    });
  };
  const addPowerShell = (path: string) => {
    if (!isNew(path)) return;
    probes.push({
      label: `${path} -Command`,
      file: path,
      args: ["-NoLogo", "-NonInteractive", "-Command", POWERSHELL_CANARY],
      startsShells: false,
      isPowerShell: true,
    });
  };
  addCmd(getProbeEnvValue(probeEnv, "COMSPEC", "win32") ?? "cmd.exe");

  const candidates: Array<string> = [];
  const posixShellsOnPath: Array<string> = [];
  // PowerShell takes a script of that name before a program in the same folder.
  const pathExtensions = `.PS1;${getProbeEnvValue(probeEnv, "PATHEXT", "win32") ?? ".COM;.EXE;.BAT;.CMD"}`;
  const lookupEnv = mergeProbeEnvironment([probeEnv, { PATHEXT: pathExtensions }], "win32");
  // It runs Linux programs, which no probe here speaks for.
  const wslBashKey = windowsPathKey(windowsSystem32Path(probeEnv, "bash.exe"));
  for (const name of WINDOWS_SHELL_NAMES) {
    const found = yield* findOnPath(name, "win32", lookupEnv);
    if (found === undefined) continue;
    const key = windowsPathKey(found);
    if (key === wslBashKey) continue;
    // A regular bash in WindowsApps still needs a probe. Only the WSL alias runs Linux commands.
    if (key.endsWith("\\microsoft\\windowsapps\\bash.exe")) {
      const target = yield* fileSystem.readLink(found).pipe(Effect.orElseSucceed(() => ""));
      if (WSL_BASH_TARGET.test(target)) continue;
    }
    // Any other file by that name is a script, which can start any program.
    if (NodePath.win32.extname(found).toLowerCase() !== ".exe") return undefined;
    (classifyPosixShell(name) === "unknown" ? candidates : posixShellsOnPath).push(found);
  }
  for (const name of ["CLAUDE_CODE_GIT_BASH_PATH", "CLAUDE_CODE_SHELL", "SHELL"]) {
    const configured = getProbeEnvValue(probeEnv, name, "win32");
    if (configured !== undefined) candidates.push(configured);
  }
  const gitRoot = gitForWindowsRoot(launchCanary);
  if (gitRoot !== undefined) {
    const gitBash = NodePath.win32.join(gitRoot, "bin", "bash.exe");
    const found = yield* findOnPath(gitBash, "win32", probeEnv);
    if (found !== undefined) candidates.push(found);
  }
  if (!candidates.some(gitBashStandsFor)) {
    // Without Git Bash, a bash or an sh on PATH has to speak for the shells that it finds by name.
    const standIns = posixShellsOnPath.filter(gitBashStandsFor);
    if (standIns.length === 0 && posixShellsOnPath.length > 0) return undefined;
    candidates.push(...standIns);
  }

  const canaries = buildCanaryScripts([]);
  for (const path of candidates) {
    const base = NodePath.win32
      .basename(path)
      .toLowerCase()
      .replace(/\.exe$/u, "");
    if (base === "cmd") {
      addCmd(path);
    } else if (base === "pwsh" || base === "powershell") {
      addPowerShell(path);
    } else if (gitBashStandsFor(path)) {
      if (!isNew(path)) continue;
      const built = buildPosixShellProbes(
        path,
        canaries,
        shellLaunch.zshRcLocations,
        probeEnv,
        "win32",
      );
      if (built !== undefined) probes.push(...built);
    } else {
      return undefined;
    }
  }
  return probes;
});

const splitWindowsPath = (path: string): ReadonlyArray<string> =>
  path
    .replaceAll('"', "")
    .split(";")
    .filter((folder) => folder.trim() !== "");

const holdsWindowsProgram = (fileSystem: FileSystem.FileSystem, folder: string) =>
  fileSystem.readDirectory(folder).pipe(
    Effect.map((entries) => entries.some((name) => WINDOWS_PROGRAM_FILE_RE.test(name))),
    // PATH can name folders that are gone, and files.
    Effect.catchReasons("PlatformError", {
      NotFound: () => Effect.succeed(false),
      BadResource: () => Effect.succeed(false),
    }),
  );

/**
 * The variable, if any, by which the names a Windows command can call lead to another Git or shell
 * than they did before any startup file ran: no probe starts one shell from another there, except
 * in Git Bash.
 */
const changedWindowsProgramsVariable = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  canary: ReportedEnvironment,
  launchCanary: ReportedEnvironment,
  launchPath: string,
  isPowerShell: boolean,
) {
  const extensionsOf = (environment: ReportedEnvironment) =>
    // PowerShell adds its own .CPL.
    environment["PATHEXT"]?.toLowerCase().replace(/;\.cpl$/u, "");
  const shell = canary["SHELL"];
  if (shell !== undefined && shell !== launchCanary["SHELL"] && !gitBashStandsFor(shell)) {
    return "SHELL";
  }
  if (canary["COMSPEC"]?.toLowerCase() !== launchCanary["COMSPEC"]?.toLowerCase()) return "COMSPEC";
  if (extensionsOf(canary) !== extensionsOf(launchCanary)) return "PATHEXT";
  const path = canary[WINDOWS_PATH_ENV];
  if (path === undefined) return launchPath === "" ? undefined : "PATH";
  const gitRoot = gitForWindowsRoot(launchCanary);
  const gitRootKey = gitRoot === undefined ? undefined : windowsPathKey(gitRoot);
  // Git Bash gives one folder of Git for another: its /bin is `usr\bin`.
  const keyOf = (folder: string) => {
    const key = windowsPathKey(folder);
    return gitRootKey !== undefined && `${key}\\`.startsWith(`${gitRootKey}\\`) ? gitRootKey : key;
  };
  const folders = splitWindowsPath(path);
  const keys = folders.map(keyOf);
  const launchKeys = splitWindowsPath(launchPath).map(keyOf);
  const kept = keys.findIndex((_, start) =>
    launchKeys.every((key, index) => keys[start + index] === key),
  );
  const powerShellHome = isPowerShell ? canary[POWERSHELL_HOME_ENV] : undefined;
  const trusted = new Set([
    gitRootKey,
    powerShellHome === undefined ? undefined : windowsPathKey(powerShellHome),
  ]);
  for (const [index, folder] of folders.entries()) {
    if (kept !== -1 && index >= kept && index < kept + launchKeys.length) continue;
    if (trusted.has(keys[index])) continue;
    if (yield* holdsWindowsProgram(fileSystem, folder)) return "PATH";
  }
  return undefined;
});

interface StartableShell {
  readonly path: string;
  readonly kind: StartableShellKind | "unknown";
}

/** The shells that `canary` reports by name, then the provider's, which a command starts by path. */
const shellsStartableFrom = (
  canary: ReportedEnvironment,
  providerShells: ReadonlyArray<string>,
): ReadonlyArray<StartableShell> =>
  [...SHELL_NAMES.map((name) => canary[shellPathEnvOf(name)]), ...providerShells]
    .filter((path) => path !== undefined)
    .map((path) => ({ path, kind: classifyPosixShell(path) }));

/** Every start of a canary whose traces a probe must deliver, given its first one. */
const expectedStartsOf = (
  own: ReportedEnvironment,
  offPathShells: ReadonlyArray<OffPathShell>,
): ReadonlyArray<string> => [
  PROVIDER_SHELL_START,
  ...SHELL_NAMES.filter((name) => own[shellPathEnvOf(name)] !== undefined).flatMap((name) =>
    shellStartIdsOf(name, name),
  ),
  ...offPathShells.flatMap(({ kind, path }) => shellStartIdsOf(kind, path)),
];

/** The shell and all that decides how it starts in `environment`. */
const shellStartupKey = ({ path, kind }: StartableShell, environment: ReportedEnvironment) =>
  shellFileKey(path).pipe(
    Effect.map((file) =>
      JSON.stringify([
        file,
        environment.HOME,
        ...(kind === "unknown" ? [] : STARTUP_ENV_BY_SHELL_KIND[kind]).map((name) => {
          const folder = FISH_FOLDER_BELOW_HOME[name];
          return (
            environment[name] ??
            (folder === undefined ? undefined : `${environment.HOME}/${folder}`)
          );
        }),
      ]),
    ),
  );

/**
 * What Git got from the launch of a run and from its shells, or null when one of these could keep a
 * command off the record. Startup files set variables, and Git Bash gives POSIX paths to Git as
 * Windows paths.
 */
const verifyShellGitTraceProbes = Effect.fnUntraced(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly rootDir: string;
  readonly threadId: string;
  readonly runId: string;
  readonly probeEnv: Readonly<Record<string, string>>;
  /** What Git recorded when no shell started it. */
  readonly launchCanary: ReportedEnvironment;
  readonly platform: NodeJS.Platform;
  readonly shellLaunch: ThreadGitTraceShellLaunch;
  readonly probeTimeoutMs: number;
  readonly remainingBudgetMs: () => number;
}) {
  const { fileSystem, platform, probeEnv, shellLaunch } = input;
  const logContext = {
    threadId: input.threadId,
    runId: input.runId,
    provider: shellLaunch.provider,
  };
  // Settings that give commands a program no probe below starts: a wrapper, PowerShell outside
  // Windows, or Git's own helpers from another folder.
  const unprobedSetting = [
    "CLAUDE_CODE_SHELL_PREFIX",
    ...(platform === "win32" ? [] : ["CLAUDE_CODE_USE_POWERSHELL_TOOL"]),
    GIT_EXEC_PATH_ENV,
  ].find((name) => getProbeEnvValue(probeEnv, name, platform) !== undefined);
  if (unprobedSetting !== undefined) {
    yield* Effect.logWarning(
      "skipped attributed thread git trace run because a setting changes the programs commands run in",
      { ...logContext, setting: unprobedSetting },
    );
    return null;
  }

  let probes: ReadonlyArray<ShellProbeSpec> | undefined;
  let providerShells: ReadonlyArray<string> = [];
  let offPathShells: ReadonlyArray<OffPathShell> = [];
  if (platform === "win32") {
    probes = yield* buildWindowsShellProbes(fileSystem, probeEnv, input.launchCanary, shellLaunch);
  } else {
    providerShells = yield* collectPosixShells(probeEnv, shellLaunch, platform);
    const foundOffPath = yield* findOffPathShells(providerShells, probeEnv, platform);
    if (foundOffPath !== undefined) {
      offPathShells = foundOffPath;
      const canaries = buildCanaryScripts(offPathShells);
      probes = providerShells.flatMap(
        (shell) =>
          buildPosixShellProbes(shell, canaries, shellLaunch.zshRcLocations, probeEnv, platform) ??
          [],
      );
    }
  }

  if (probes === undefined || probes.length === 0) {
    yield* Effect.logWarning(
      "skipped attributed thread git trace run because provider shell could not be verified",
      logContext,
    );
    return null;
  }

  // Untrimmed, as shells pass it on.
  const launchPath =
    Object.entries(probeEnv).find(([name]) => asciiUpperCase(name) === "PATH")?.[1] ?? "";
  /** The canaries of a probe that passed. */
  const runProbe = Effect.fnUntraced(function* (spec: ShellProbeSpec) {
    const probeContext = { ...logContext, probe: spec.label };
    const remaining = input.remainingBudgetMs();
    if (remaining <= 0) {
      yield* Effect.logWarning(
        "shell canary git trace probes exceeded total time budget",
        probeContext,
      );
      return undefined;
    }
    const probeKey = NodeCrypto.randomBytes(32).toString("hex");
    // A folder of its own, so that no canary here counts against the TRACE2_FILES_MAX cap of
    // eventsDir. Its name is as long as that of eventsDir, because Windows Git silently writes no
    // trace file whose path passes 260 characters.
    const eventsDir = NodePath.join(input.rootDir, NodeCrypto.randomBytes(3).toString("hex"));
    const canaries = yield* Effect.gen(function* () {
      yield* makePrivateDirectory(fileSystem, eventsDir);
      const probe = yield* runProcessProbe(spec.file, spec.args, {
        cwd: input.rootDir,
        env: {
          ...probeEnv,
          [GIT_TRACE2_EVENT_ENV]: eventsDir,
          [CANARY_KEY_ENV]: probeKey,
          ...(spec.script === undefined ? {} : { [PROBE_SCRIPT_ENV]: spec.script }),
        },
        timeoutMs: Math.min(input.probeTimeoutMs, remaining),
        platform,
      });
      return probe.ok ? yield* readCanariesInDir(fileSystem, eventsDir, probeKey) : undefined;
    }).pipe(
      Effect.ensuring(
        fileSystem.remove(eventsDir, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );
    if (canaries === undefined) {
      yield* Effect.logWarning("shell canary git trace probe failed to execute", probeContext);
      return undefined;
    }
    const own = canaries.find((canary) => canary[CANARY_START_ENV] === PROVIDER_SHELL_START);
    const starts = new Set(canaries.map((canary) => canary[CANARY_START_ENV]));
    const startsWithoutTrace = (
      own !== undefined && spec.startsShells
        ? expectedStartsOf(own, offPathShells).flatMap((start) => [
            start,
            start + GIT_FROM_PATH_SUFFIX,
          ])
        : [PROVIDER_SHELL_START]
    ).filter((start) => !starts.has(start));
    const changed = new Set<string>();
    for (const canary of canaries) {
      if (canary[GIT_TRACE2_ENV_VARS_ENV] !== CANARY_REPORT) changed.add(GIT_TRACE2_ENV_VARS_ENV);
      if (canary[GIT_TRACE2_MAX_FILES_ENV] !== String(TRACE2_FILES_MAX)) {
        changed.add(GIT_TRACE2_MAX_FILES_ENV);
      }
      if (platform !== "win32") continue;
      const variable = yield* changedWindowsProgramsVariable(
        fileSystem,
        canary,
        input.launchCanary,
        launchPath,
        spec.isPowerShell === true,
      );
      if (variable !== undefined) changed.add(variable);
    }
    if (own !== undefined && !spec.startsShells) {
      // The probes of Git Bash stand for the shells a command starts from cmd or PowerShell, as
      // long as these pass on the startup variables they were given.
      for (const name of STARTUP_ENV_NAMES) {
        if (own[name] !== input.launchCanary[name]) changed.add(name);
      }
    }
    if (own === undefined || startsWithoutTrace.length > 0 || changed.size > 0) {
      yield* Effect.logWarning(
        "shell startup changed where commands or the shells they start write Git traces",
        // Names alone: the values can hold personal folders.
        { ...probeContext, startsWithoutTrace, changed: [...changed] },
      );
      return undefined;
    }
    return { spec, own, canaries };
  });
  const results = yield* Effect.forEach(probes, runProbe, { concurrency: SHELL_PROBE_CONCURRENCY });

  const reported: Array<ReportedEnvironment> = [];
  const probedStartups = new Set<string>();
  const knownValues = new Set(launchValuesOf(input.launchCanary));
  for (const result of results) {
    if (result === undefined) return null;
    for (const value of result.canaries.flatMap(launchValuesOf)) knownValues.add(value);
    if (!result.spec.startsShells) continue;
    reported.push(...result.canaries);
    for (const shell of shellsStartableFrom(
      result.own,
      offPathShells.map(({ path }) => path),
    )) {
      probedStartups.add(yield* shellStartupKey(shell, result.own));
    }
  }
  // Every shell above passed, so shells started by those pass too, however deep, unless one of them
  // points the next at startup files, or at another file for its name, that no probe has covered.
  for (const canary of reported) {
    const userShell = platform === "win32" ? undefined : canary["SHELL"];
    const startable = shellsStartableFrom(canary, [
      ...providerShells,
      ...(userShell === undefined ? [] : [userShell]),
    ]);
    for (const shell of startable) {
      if (probedStartups.has(yield* shellStartupKey(shell, canary))) continue;
      yield* Effect.logWarning(
        "shell startup lets a command start shells in a way no probe has covered",
        { ...logContext, shell: shell.path },
      );
      return null;
    }
  }
  return [...knownValues];
});

/** Written once a run is proven to be recorded: what its inspection has to know about its launch. */
const RunMarker = Schema.fromJsonString(
  Schema.Struct({
    hookEnvironmentDir: Schema.NullOr(Schema.String),
    knownValues: Schema.Array(Schema.String),
  }),
);
const encodeRunMarker = Schema.encodeEffect(RunMarker);
const decodeRunMarker = Schema.decodeUnknownEffect(RunMarker);

/** Whether `dir` is there and holds nothing. */
const isEmptyDirectory = (fileSystem: FileSystem.FileSystem, dir: string) =>
  fileSystem.readDirectory(dir).pipe(
    Effect.map((entries) => entries.length === 0),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
  );

/**
 * Verifies with a direct canary in `eventsDir` and bounded shell-invoked canaries in an isolated
 * temporary directory that the variables of `threadGitTraceEnvironmentEntries` survive the
 * provider's shell startup files and write readable Trace2 event files, and only then records the
 * per-run attribution marker. Returns `true` when tracing is proven live for `runId`.
 */
export const recordAttributedThreadGitTraceRun = Effect.fn("ThreadGitTrace.recordRun")(
  function* (input: {
    readonly stateDir: string;
    readonly threadId: string;
    readonly runId: string;
    /**
     * The whole environment the provider's process starts its commands with. The probes run in it
     * as it is, so one that leaves out a variable proves nothing about that variable.
     */
    readonly environment: Readonly<NodeJS.ProcessEnv>;
    readonly shellLaunch: ThreadGitTraceShellLaunch;
    /**
     * Folder whose files the provider sources before each command. Hooks can add one at any time
     * during the run, after the probes, so inspection checks again that it stayed empty.
     */
    readonly hookEnvironmentDir?: string;
    readonly probeTimeoutMs?: number;
    readonly totalTimeoutMs?: number;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const liveClock = Clock.Clock.defaultValue();
    const probeTimeoutMs =
      input.probeTimeoutMs ??
      (platform === "win32" ? TRACE2_WINDOWS_SHELL_PROBE_TIMEOUT_MS : TRACE2_GIT_PROBE_TIMEOUT_MS);
    const totalBudgetMs =
      input.totalTimeoutMs ??
      (platform === "win32"
        ? TRACE2_WINDOWS_TOTAL_PROBE_BUDGET_MS
        : TRACE2_POSIX_TOTAL_PROBE_BUDGET_MS);
    const deadlineNanos = liveClock.monotonicTimeNanosUnsafe() + BigInt(totalBudgetMs) * 1_000_000n;
    const floorMs = Duration.toMillis(yield* GitTraceProbeTimeoutFloor);
    const remainingBudgetMs = () =>
      Math.max(
        floorMs,
        Number((deadlineNanos - liveClock.monotonicTimeNanosUnsafe()) / 1_000_000n),
      );

    const { rootDir, eventsDir, runsDir } = threadGitTracePaths(input.stateDir, input.threadId);
    const runKey = threadGitTraceKey(input.runId);
    if (!hasExactManagedGitTraceEnvironment(input.environment, eventsDir)) {
      yield* Effect.logWarning(
        "skipped attributed thread git trace run because environment lacks the managed Git Trace2 variables",
        {
          threadId: input.threadId,
          runId: input.runId,
        },
      );
      return false;
    }
    const eventsStat = yield* fileSystem
      .stat(eventsDir)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    if (eventsStat?.type !== "Directory") {
      yield* Effect.logWarning(
        "skipped attributed thread git trace run because eventsDir is missing",
        {
          threadId: input.threadId,
          runId: input.runId,
        },
      );
      return false;
    }
    if (input.hookEnvironmentDir !== undefined) {
      // Created here so that a folder missing later means the provider deleted its record.
      yield* fileSystem.makeDirectory(input.hookEnvironmentDir, { recursive: true });
      if (!(yield* isEmptyDirectory(fileSystem, input.hookEnvironmentDir))) {
        yield* Effect.logWarning(
          "skipped attributed thread git trace run because a provider hook sets shell variables",
          { threadId: input.threadId, runId: input.runId },
        );
        return false;
      }
    }
    const priorEntries = new Set(yield* fileSystem.readDirectory(eventsDir));
    const probeEnv = mergeProbeEnvironment(
      [
        // cmd sets this one itself where it is missing. Given in advance, it is no change to find.
        platform === "win32" ? { COMSPEC: windowsSystem32Path(input.environment, "cmd.exe") } : {},
        input.environment,
        {
          [GIT_TRACE2_ENV_VARS_ENV]: CANARY_REPORT,
          [CANARY_START_ENV]: PROVIDER_SHELL_START,
          [CANARY_SCRIPT_ENV]: POSIX_CANARY,
          [FISH_CANARY_SCRIPT_ENV]: FISH_CANARY,
        },
      ],
      platform,
    );
    const directRemaining = remainingBudgetMs();
    if (directRemaining <= 0) return false;
    const probe = yield* runGitProbe(["-c", `${TRACE2_CANARY_CONFIG_KEY}=${runKey}`, "--version"], {
      cwd: rootDir,
      env: probeEnv,
      timeoutMs: Math.min(probeTimeoutMs, directRemaining),
      platform,
    });
    if (!probe.ok) {
      yield* Effect.logWarning("failed to execute canary git trace probe", {
        threadId: input.threadId,
        runId: input.runId,
      });
      return false;
    }
    // A command that an earlier run left behind can report this launch too, with any values.
    const [launchCanary, ...others] = yield* readCanariesInDir(
      fileSystem,
      eventsDir,
      runKey,
      priorEntries,
    );
    if (launchCanary === undefined || others.length > 0) {
      yield* Effect.logWarning(
        "canary git trace probe produced no single verifiable event file in eventsDir",
        {
          threadId: input.threadId,
          runId: input.runId,
        },
      );
      return false;
    }
    const knownValues = yield* verifyShellGitTraceProbes({
      fileSystem,
      rootDir,
      threadId: input.threadId,
      runId: input.runId,
      probeEnv,
      launchCanary,
      platform,
      shellLaunch: input.shellLaunch,
      probeTimeoutMs,
      remainingBudgetMs,
    });
    if (knownValues === null) return false;
    yield* makePrivateDirectory(fileSystem, runsDir);
    yield* fileSystem.writeFileString(
      NodePath.join(runsDir, runKey),
      yield* encodeRunMarker({
        hookEnvironmentDir: input.hookEnvironmentDir ?? null,
        knownValues,
      }),
    );
    return true;
  },
  (effect, input) =>
    effect.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("failed to record attributed thread git trace run", {
          threadId: input.threadId,
          runId: input.runId,
          cause,
        }).pipe(Effect.as(false)),
      ),
    ),
);

export type ThreadGitTraceScratchInspection =
  | { readonly allowed: false }
  | { readonly allowed: true; readonly referencedPaths: ReadonlyArray<string> };

/** Withdraws a run's marker once the provider can no longer vouch for the shells it ran. */
export const discardThreadGitTraceRun = Effect.fn("ThreadGitTrace.discardRun")(
  function* (input: {
    readonly stateDir: string;
    readonly threadId: string;
    readonly runId: string;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const { runsDir } = threadGitTracePaths(input.stateDir, input.threadId);
    yield* fileSystem.remove(NodePath.join(runsDir, threadGitTraceKey(input.runId)), {
      force: true,
    });
  },
  (effect, input) =>
    effect.pipe(
      Effect.catch((cause) =>
        Effect.logError("failed to discard attributed thread git trace run", {
          threadId: input.threadId,
          runId: input.runId,
          cause,
        }),
      ),
    ),
);

/**
 * The proof covers sh, bash, zsh, fish, `$SHELL` and the provider's own shells as startup files
 * leave them. The caller must refuse a chat whose commands start an interactive or another shell,
 * or change PATH, HOME, GIT_TRACE2_* or what shells read at startup (AB#14477): the reader judges
 * what Git's record shows, and another HOME also starts shells that no probe covered.
 */
export const inspectThreadGitTraceForScratchSettle = Effect.fn(
  "ThreadGitTrace.inspectScratchSettle",
)(
  function* (input: {
    readonly stateDir: string;
    readonly threadId: string;
    readonly startedRunIds: ReadonlyArray<string>;
    readonly hasReceipts: boolean;
  }) {
    const denied: ThreadGitTraceScratchInspection = { allowed: false };
    const fileSystem = yield* FileSystem.FileSystem;
    const { eventsDir, runsDir } = threadGitTracePaths(input.stateDir, input.threadId);
    const expectedRunKeys = new Set(input.startedRunIds.map(threadGitTraceKey));
    const knownValues: Array<string> = [];
    for (const runKey of expectedRunKeys) {
      const contents = yield* fileSystem
        .readFileString(NodePath.join(runsDir, runKey))
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
      if (contents === null) return denied;
      const marker = yield* decodeRunMarker(contents);
      if (
        marker.hookEnvironmentDir !== null &&
        !(yield* isEmptyDirectory(fileSystem, marker.hookEnvironmentDir))
      ) {
        return denied;
      }
      knownValues.push(...marker.knownValues);
    }
    const entries = yield* fileSystem
      .readDirectory(eventsDir)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
    if (expectedRunKeys.size === 0) {
      // No run vouches for a command, so there must be no sign of one.
      return input.hasReceipts || entries.length > 0
        ? denied
        : { allowed: true, referencedPaths: [] };
    }
    if (entries.length === 0 || entries.length > TRACE2_FILES_MAX) return denied;
    const files: Array<Trace2FileInspection> = [];
    for (const entry of entries) {
      if (entry === TRACE2_DISCARD_SENTINEL) return denied;
      const filePath = NodePath.join(eventsDir, entry);
      const stat = yield* fileSystem.lstat(filePath);
      if (stat.type !== "File" || Number(stat.size) > TRACE2_FILE_BYTES_MAX) {
        return denied;
      }
      const inspected = inspectTrace2File(yield* fileSystem.readFileString(filePath));
      if (!inspected.readOnly) return denied;
      files.push(inspected);
    }
    const judged = judgeTrace2Files(files, expectedRunKeys, knownValues);
    if (judged === null) return denied;
    for (const { repositories, remote } of judged.explicitFetchRemotes) {
      if (repositories.length === 0) return denied;
      for (const repository of repositories) {
        if (!(yield* isConfiguredGitRemote(repository, remote))) {
          return denied;
        }
      }
    }
    return { allowed: true, referencedPaths: judged.referencedPaths };
  },
  (effect, input) =>
    effect.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("failed to inspect thread git trace for settle gate", {
          threadId: input.threadId,
          cause,
        }).pipe(Effect.as({ allowed: false } as ThreadGitTraceScratchInspection)),
      ),
    ),
);
