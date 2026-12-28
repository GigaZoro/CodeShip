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
import {
  asciiUpperCase,
  gitForWindowsBash,
  resolveSpawnExecutableWithNode,
} from "@t3tools/shared/shell";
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
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import { SCRATCH_FOLDER_NAME } from "./ProviderHost.ts";

export const GIT_TRACE2_EVENT_ENV = "GIT_TRACE2_EVENT";
const GIT_TRACE2_MAX_FILES_ENV = "GIT_TRACE2_MAX_FILES";
const GIT_TRACE2_ENV_VARS_ENV = "GIT_TRACE2_ENV_VARS";
const GIT_DIR_ENV = "GIT_DIR";
const GIT_WORK_TREE_ENV = "GIT_WORK_TREE";
const GIT_EXEC_PATH_ENV = "GIT_EXEC_PATH";
const GIT_CONFIG_PARAMETERS_ENV = "GIT_CONFIG_PARAMETERS";
const GIT_CONFIG_COUNT_ENV = "GIT_CONFIG_COUNT";
/** More settings than this in `GIT_CONFIG_KEY_<n>` are refused unseen. */
const GIT_CONFIG_KEYS_REPORTED_MAX = 10;
/** Variables that lead a Git command elsewhere and that Git sets for none we let pass. */
const REFUSED_GIT_ENV_NAMES = [
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_SHALLOW_FILE",
  "GIT_GRAFT_FILE",
  "GIT_REPLACE_REF_BASE",
  "GIT_REFERENCE_BACKEND",
  "GIT_CONFIG",
  "GIT_EXTERNAL_DIFF",
];
/**
 * What Git reports with every command, wherever the variable was set. The list names itself, so a
 * command that changed it does not pass for one without any of these variables.
 */
const COMMAND_REPORT_NAMES = [
  GIT_TRACE2_ENV_VARS_ENV,
  GIT_DIR_ENV,
  GIT_WORK_TREE_ENV,
  GIT_CONFIG_PARAMETERS_ENV,
  GIT_CONFIG_COUNT_ENV,
  ...Array.from({ length: GIT_CONFIG_KEYS_REPORTED_MAX }, (_, index) => `GIT_CONFIG_KEY_${index}`),
  ...REFUSED_GIT_ENV_NAMES,
];
const COMMAND_REPORT = COMMAND_REPORT_NAMES.join(",");
export const THREAD_GIT_TRACE_DIR_NAME = "git-trace2";
const TRACE2_CANARY_CONFIG_KEY = "advice.t3tracecanary";
const TRACE2_CANARY_RUN_KEY_RE = /^[0-9a-f]{64}$/u;
const TRACE2_GIT_PROBE_TIMEOUT_MS = 5_000;
const TRACE2_WINDOWS_SHELL_PROBE_TIMEOUT_MS = 15_000;
const TRACE2_POSIX_TOTAL_PROBE_BUDGET_MS = 10_000;
const TRACE2_WINDOWS_TOTAL_PROBE_BUDGET_MS = 30_000;
const SHELL_PROBE_CONCURRENCY = 4;
const TRACE2_EXIT_DRAIN_MS = 150;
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
  ...COMMAND_REPORT_NAMES,
  GIT_EXEC_PATH_ENV,
  GIT_TRACE2_MAX_FILES_ENV,
  CANARY_START_ENV,
  WINDOWS_PATH_ENV,
  POWERSHELL_HOME_ENV,
  "SHELL",
  "PATHEXT",
  "COMSPEC",
  ...SHELL_NAMES.map(shellPathEnvOf),
  ...STARTUP_ENV_NAMES,
].join(",");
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
      `env ${CANARY_START_ENV}='${ids[index]}' ${variables}${shellWord} ${flag} "$${script}" &`,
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
 * name or by the path of a provider's shell: all in turn read what the first one exports.
 */
function buildCanaryScripts(offPathShells: ReadonlyArray<OffPathShell>): CanaryScripts {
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
    posix: `${POSIX_CANARY} && (${posixNested}wait)`,
    fish: `${FISH_CANARY}; and begin; set -g _t3_pids; ${fishNested}wait $_t3_pids; end`,
  };
}
/** The programs that decide where a Windows command and the shells it starts write their traces. */
const WINDOWS_PROGRAM_NAMES = ["git", ...SHELL_NAMES, "cmd", "pwsh", "powershell"].join("|");
/** Any extension: which ones a shell tries, and in which order, is its own choice. */
const WINDOWS_PROGRAM_FILE_RE = new RegExp(`^(${WINDOWS_PROGRAM_NAMES})(?:\\.[^.]+)?$`, "iu");
const CMD_CANARY = `set ${WINDOWS_PATH_ENV}=%PATH%&&if not defined ${GIT_EXEC_PATH_ENV} git -c ${TRACE2_CANARY_CONFIG_KEY}=%${CANARY_KEY_ENV}% --version`;
/**
 * PowerShell starts no shell here, but gives no canary when its profile replaced one, or Git, under
 * any name a command can use for it: `git`, `git.exe` or a path.
 */
export const POWERSHELL_CANARY = [
  "$ErrorActionPreference = 'Stop'",
  `if ((Test-Path env:${GIT_EXEC_PATH_ENV}) -or (Get-ChildItem function:, alias: | Where-Object { $_.Name -match '^(.*[\\\\/])?(${WINDOWS_PROGRAM_NAMES})(\\.\\w+)?$' })) { exit 0 }`,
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
          Effect.andThen(Effect.sleep(Duration.millis(TRACE2_EXIT_DRAIN_MS))),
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
  const timeoutMs = options.timeoutMs ?? TRACE2_GIT_PROBE_TIMEOUT_MS;
  if (timeoutMs <= 0) return { ok: false, stdout: "" };
  if (platform === "win32") {
    const spawnerOption = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    if (Option.isSome(spawnerOption)) {
      return yield* runWindowsTreeProbe(spawnerOption.value, file, args, {
        cwd: options.cwd,
        ...(options.env === undefined ? {} : { env: options.env }),
        timeoutMs,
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
          Effect.andThen(Effect.sleep(Duration.millis(TRACE2_EXIT_DRAIN_MS))),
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
        ([name]) => !COMMAND_REPORT_NAMES.includes(asciiUpperCase(name)),
      ),
    ),
  }).pipe(Effect.map(({ ok, stdout }) => ok && stdout.trim().length > 0));

/** The variables Git reported with one command; it leaves out those that are unset or empty. */
type ReportedEnvironment = Readonly<Record<string, string>>;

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
  const base = NodePath.basename(shellPath)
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
  /** Whether its canary starts and reports the shells a command can start. */
  readonly startsShells: boolean;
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
  const add = (flag: "-c" | "-lc", script: string, labelSuffix = "") => {
    probes.push({
      label: `${shellPath} ${flag}${labelSuffix}`,
      file: shellPath,
      args: [flag, script],
      startsShells: true,
    });
  };
  const addWithLogin = (script: string, labelSuffix?: string) => {
    add("-c", script, labelSuffix);
    add("-lc", script, labelSuffix);
  };
  switch (kind) {
    case "fish":
      addWithLogin(canaries.fish);
      break;
    case "bash":
      addWithLogin(`${BASH_EXPAND_ALIASES_AND_RC}${canaries.posix}`);
      break;
    case "zsh":
      for (const rcLocation of zshRcLocations) {
        const sourceRc =
          rcLocation === "home"
            ? ZSH_EXPAND_ALIASES_AND_HOME_RC
            : ZSH_EXPAND_ALIASES_AND_ZDOTDIR_RC;
        addWithLogin(`${sourceRc}${canaries.posix}`, ` (${rcLocation}-rc)`);
      }
      break;
    case "sh":
      addWithLogin(canaries.posix);
      if (
        getProbeEnvValue(probeEnv, "ENV", platform) !== undefined ||
        getProbeEnvValue(probeEnv, "CLAUDE_ENV_FILE", platform) !== undefined
      ) {
        add("-c", `${SH_ENV_RC}${canaries.posix}`, " (env-rc)");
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
  Effect.promise(() => resolveSpawnExecutableWithNode(name, platform, probeEnv));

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

const buildWindowsShellProbes = Effect.fnUntraced(function* (
  probeEnv: Readonly<NodeJS.ProcessEnv>,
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
    });
  };
  addCmd(getProbeEnvValue(probeEnv, "COMSPEC", "win32") ?? "cmd.exe");
  for (const name of ["pwsh.exe", "powershell.exe"] as const) {
    const resolved = yield* findOnPath(name, "win32", probeEnv);
    if (resolved !== undefined) addPowerShell(resolved);
  }

  const candidates: Array<{ readonly path: string; readonly required: boolean }> = [];
  for (const key of ["CLAUDE_CODE_GIT_BASH_PATH", "CLAUDE_CODE_SHELL", "SHELL"] as const) {
    const configured = getProbeEnvValue(probeEnv, key, "win32");
    if (configured !== undefined) candidates.push({ path: configured, required: true });
  }
  const gitExecutable = yield* findOnPath("git", "win32", probeEnv);
  const detectedBash = gitExecutable === undefined ? undefined : gitForWindowsBash(gitExecutable);
  if (detectedBash !== undefined) candidates.push({ path: detectedBash, required: false });

  const canaries = buildCanaryScripts([]);
  for (const { path, required } of candidates) {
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
    } else if (required) {
      return undefined;
    }
  }
  return probes;
});

/** Git for Windows, whose folders hold the Git and the shells that the Git Bash probes cover. */
const GIT_FOR_WINDOWS_EXEC_PATH_RE =
  /^([a-z]:[\\/].+?)[\\/][^\\/]+[\\/]libexec[\\/]git-core[\\/]?$/iu;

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
  const gitRoot = GIT_FOR_WINDOWS_EXEC_PATH_RE.exec(launchCanary[GIT_EXEC_PATH_ENV] ?? "")?.[1];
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
  const powerShellHome = canary[POWERSHELL_HOME_ENV];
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
    return false;
  }

  let probes: ReadonlyArray<ShellProbeSpec> | undefined;
  let providerShells: ReadonlyArray<string> = [];
  let offPathShells: ReadonlyArray<OffPathShell> = [];
  if (platform === "win32") {
    probes = yield* buildWindowsShellProbes(probeEnv, shellLaunch);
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
    return false;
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
        env: { ...probeEnv, [GIT_TRACE2_EVENT_ENV]: eventsDir, [CANARY_KEY_ENV]: probeKey },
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
  for (const result of results) {
    if (result === undefined) return false;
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
      return false;
    }
  }
  return true;
});

/** Whether `dir` is there and holds nothing. */
const isEmptyDirectory = (fileSystem: FileSystem.FileSystem, dir: string) =>
  fileSystem.readDirectory(dir).pipe(
    Effect.map((entries) => entries.length === 0),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
  );

/**
 * Verifies with a direct canary in `eventsDir` and bounded shell-invoked canaries in an isolated
 * temporary directory that `GIT_TRACE2_EVENT` and `GIT_TRACE2_MAX_FILES` survive the provider's
 * shell startup files and write readable Trace2 event files, and only then records the per-run
 * attribution marker. Returns `true` when tracing is proven live for `runId`.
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
    const remainingBudgetMs = () =>
      Math.max(0, Number((deadlineNanos - liveClock.monotonicTimeNanosUnsafe()) / 1_000_000n));

    const { rootDir, eventsDir, runsDir } = threadGitTracePaths(input.stateDir, input.threadId);
    const runKey = threadGitTraceKey(input.runId);
    if (!hasExactManagedGitTraceEnvironment(input.environment, eventsDir)) {
      yield* Effect.logWarning(
        "skipped attributed thread git trace run because environment does not target eventsDir with managed max files",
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
    const [launchCanary] = yield* readCanariesInDir(fileSystem, eventsDir, runKey, priorEntries);
    if (launchCanary === undefined) {
      yield* Effect.logWarning(
        "canary git trace probe produced no verifiable event file in eventsDir",
        {
          threadId: input.threadId,
          runId: input.runId,
        },
      );
      return false;
    }
    const shellVerified = yield* verifyShellGitTraceProbes({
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
    if (!shellVerified) {
      return false;
    }
    yield* makePrivateDirectory(fileSystem, runsDir);
    yield* fileSystem.writeFileString(
      NodePath.join(runsDir, runKey),
      input.hookEnvironmentDir ?? "",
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

const UNCONDITIONAL_READ_ONLY_GIT_COMMANDS = new Set([
  "annotate",
  "blame",
  "cat-file",
  "check-attr",
  "check-ignore",
  "check-mailmap",
  "check-ref-format",
  "cherry",
  "count-objects",
  "describe",
  "diff",
  "diff-files",
  "diff-index",
  "diff-tree",
  "for-each-ref",
  "grep",
  "help",
  "log",
  "ls-files",
  "ls-remote",
  "ls-tree",
  "merge-base",
  "name-rev",
  "patch-id",
  "range-diff",
  "rev-list",
  "rev-parse",
  "shortlog",
  "show",
  "show-branch",
  "show-ref",
  "status",
  "var",
  "verify-commit",
  "verify-pack",
  "verify-tag",
  "version",
]);

const REMOTE_CURL_HELPER_SUBCOMMANDS = new Set([
  "remote-ftp",
  "remote-ftps",
  "remote-http",
  "remote-https",
]);

const FETCH_INTERNAL_GIT_COMMANDS = new Set([
  "commit-graph",
  "fetch-pack",
  "gc",
  "index-pack",
  "maintenance",
  "multi-pack-index",
  "pack-objects",
  "prune-packed",
  "remote-ftp",
  "remote-ftps",
  "remote-http",
  "remote-https",
  "repack",
  "unpack-objects",
  "upload-pack",
]);

const REPO_FREE_READ_ONLY_GIT_COMMANDS = new Set([
  "_query_",
  "check-ref-format",
  "help",
  "patch-id",
  "version",
]);

const REMOTE_URL_PREFIX_RE = /^(?:https?|ssh|git|ftps?):\/\//iu;
const CONFIGURED_REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

const isAbsoluteTargetPath = (value: string): boolean =>
  value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith("\\\\");

const GLOBAL_GIT_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--config-env",
  "--git-dir",
  "--namespace",
  "--super-prefix",
  "--work-tree",
]);

const GLOBAL_GIT_FLAGS = new Set([
  "--bare",
  "--glob-pathspecs",
  "--html-path",
  "--icase-pathspecs",
  "--info-path",
  "--literal-pathspecs",
  "--man-path",
  "--no-advice",
  "--no-lazy-fetch",
  "--no-optional-locks",
  "--no-pager",
  "--no-replace-objects",
  "--noglob-pathspecs",
  "-P",
  "-p",
  "--paginate",
]);

const SAFE_GIT_CONFIG_KEYS_BY_SECTION: Readonly<Record<string, ReadonlySet<string> | "all">> = {
  advice: "all",
  color: "all",
  commit: new Set(["gpgsign"]),
  core: new Set([
    "autocrlf",
    "eol",
    "filemode",
    "ignorecase",
    "longpaths",
    "precomposeunicode",
    "quotepath",
    "safecrlf",
    "symlinks",
  ]),
  diff: new Set([
    "algorithm",
    "colorwords",
    "context",
    "mnemonicprefix",
    "noprefix",
    "renames",
    "submodule",
  ]),
  fetch: new Set(["parallel", "prune", "writecommitgraph"]),
  gc: new Set(["auto", "autodetach"]),
  i18n: "all",
  init: new Set(["defaultbranch"]),
  log: new Set(["abbrevcommit", "date", "decorate", "follow", "showsignature"]),
  maintenance: new Set(["auto"]),
  protocol: new Set(["version"]),
  status: new Set([
    "aheadbehind",
    "branch",
    "renames",
    "short",
    "showstash",
    "showuntrackedfiles",
    "submodulesummary",
  ]),
  tag: new Set(["gpgsign"]),
  versionsort: new Set(["suffix"]),
};

export function isSafeGitConfigOverrideKey(rawKey: string): boolean {
  const parts = rawKey.trim().toLowerCase().split(".");
  if (parts.length !== 2) return false;
  const [section, name] = parts as [string, string];
  if (section === "" || name === "") return false;
  const allowed = SAFE_GIT_CONFIG_KEYS_BY_SECTION[section];
  if (allowed === undefined) return false;
  return allowed === "all" || allowed.has(name);
}

/** One setting as Git writes it: `'key'='value'`, `'key'=` without a value, or `'key=value'`. */
const GIT_CONFIG_PARAMETER_RE =
  /'((?:[^']|'\\['!]')*)'(?:(=)(?:'(?:[^']|'\\['!]')*')?)?(?:\s+|$)/gy;

/** The keys of all settings that the environment gives Git, or null when Git reported not all. */
function configKeysInEnvironment(environment: ReportedEnvironment): ReadonlyArray<string> | null {
  const keys: Array<string> = [];
  const parameters = environment[GIT_CONFIG_PARAMETERS_ENV] ?? "";
  let parsedLength = 0;
  for (const [entry, quoted = "", assignment] of parameters.matchAll(GIT_CONFIG_PARAMETER_RE)) {
    parsedLength += entry.length;
    const text = quoted.replace(/'\\(['!])'/gu, "$1");
    keys.push(assignment === undefined ? text.split("=", 1)[0]! : text);
  }
  if (parsedLength !== parameters.length) return null;
  const count = environment[GIT_CONFIG_COUNT_ENV] ?? "0";
  if (!/^\d{1,3}$/u.test(count) || Number(count) > GIT_CONFIG_KEYS_REPORTED_MAX) return null;
  for (let index = 0; index < Number(count); index += 1) {
    const key = environment[`GIT_CONFIG_KEY_${index}`];
    if (key === undefined) return null;
    keys.push(key);
  }
  return keys;
}

/**
 * Whether no variable makes the command do more than its arguments say, and the Git folder it used
 * where that is not the one of the work tree Git reports.
 */
function inspectGitVariables(environment: ReportedEnvironment): {
  readonly safe: boolean;
  readonly gitDir: string | null;
} {
  const denied = { safe: false, gitDir: null };
  const report = environment[GIT_TRACE2_ENV_VARS_ENV];
  if (report !== COMMAND_REPORT && report !== CANARY_REPORT) return denied;
  if (REFUSED_GIT_ENV_NAMES.some((name) => environment[name] !== undefined)) return denied;
  if (!configKeysInEnvironment(environment)?.every(isSafeGitConfigOverrideKey)) return denied;
  const gitDir = environment[GIT_DIR_ENV];
  if (gitDir !== undefined && isAbsoluteTargetPath(gitDir)) return { safe: true, gitDir };
  // Git sets these two itself, for the work tree it reports. It reports nothing that tells which
  // repository any other relative one, or a work tree alone, leads to.
  const found = gitDir === undefined || gitDir === "." || gitDir === ".git";
  return found && environment[GIT_WORK_TREE_ENV] === undefined
    ? { safe: true, gitDir: null }
    : denied;
}

export interface ParsedGitGlobalArgv {
  readonly subcommand: string | null;
  readonly subcommandArgs: ReadonlyArray<string>;
  readonly globalTargetPaths: ReadonlyArray<string>;
  readonly configKeys: ReadonlyArray<string>;
  readonly canaryRunKey: string | null;
  readonly hasExecPathOption: boolean;
  readonly invalidGlobalOption: boolean;
}

export function parseGitGlobalArgv(argv: ReadonlyArray<string>): ParsedGitGlobalArgv {
  if (argv.length === 0) {
    return {
      subcommand: null,
      subcommandArgs: [],
      globalTargetPaths: [],
      configKeys: [],
      canaryRunKey: null,
      hasExecPathOption: false,
      invalidGlobalOption: false,
    };
  }
  const exe =
    argv[0]!
      .replaceAll("\\", "/")
      .split("/")
      .at(-1)
      ?.replace(/\.exe$/i, "")
      .toLowerCase() ?? "";
  if (exe.startsWith("git-") && exe.length > "git-".length) {
    return {
      subcommand: exe.slice("git-".length),
      subcommandArgs: argv.slice(1),
      globalTargetPaths: [],
      configKeys: [],
      canaryRunKey: null,
      hasExecPathOption: false,
      invalidGlobalOption: false,
    };
  }
  const globalTargetPaths: Array<string> = [];
  const configKeys: Array<string> = [];
  let canaryRunKey: string | null = null;
  let hasExecPathOption = false;
  let index = 1;
  while (index < argv.length) {
    const token = argv[index]!;
    if (token === "--") {
      return {
        subcommand: null,
        subcommandArgs: [],
        globalTargetPaths,
        configKeys,
        canaryRunKey,
        hasExecPathOption,
        invalidGlobalOption: true,
      };
    }
    if (token === "--version" || token === "-v") {
      return {
        subcommand: "version",
        subcommandArgs: argv.slice(index + 1),
        globalTargetPaths,
        configKeys,
        canaryRunKey,
        hasExecPathOption,
        invalidGlobalOption: false,
      };
    }
    if (token === "--help" || token === "-h") {
      return {
        subcommand: "help",
        subcommandArgs: argv.slice(index + 1),
        globalTargetPaths,
        configKeys,
        canaryRunKey,
        hasExecPathOption,
        invalidGlobalOption: false,
      };
    }
    if (GLOBAL_GIT_OPTIONS_WITH_VALUE.has(token)) {
      const value = argv[index + 1];
      if (value === undefined) {
        return {
          subcommand: null,
          subcommandArgs: [],
          globalTargetPaths,
          configKeys,
          canaryRunKey,
          hasExecPathOption,
          invalidGlobalOption: true,
        };
      }
      if ((token === "-C" || token === "--work-tree" || token === "--git-dir") && value !== "") {
        globalTargetPaths.push(value);
      } else if (token === "-c" || token === "--config-env") {
        const eq = value.indexOf("=");
        const key = (eq === -1 ? value : value.slice(0, eq)).trim().toLowerCase();
        configKeys.push(key);
        if (token === "-c" && eq !== -1 && key === TRACE2_CANARY_CONFIG_KEY) {
          const rawCanary = value.slice(eq + 1).trim();
          if (TRACE2_CANARY_RUN_KEY_RE.test(rawCanary)) {
            canaryRunKey = rawCanary;
          }
        }
      }
      index += 2;
      continue;
    }
    if (token.startsWith("--work-tree=")) {
      const value = token.slice("--work-tree=".length);
      if (value !== "") globalTargetPaths.push(value);
      index += 1;
      continue;
    }
    if (token.startsWith("--git-dir=")) {
      const value = token.slice("--git-dir=".length);
      if (value !== "") globalTargetPaths.push(value);
      index += 1;
      continue;
    }
    if (token === "--exec-path" || token.startsWith("--exec-path=")) {
      hasExecPathOption = true;
      index += 1;
      continue;
    }
    if (token.startsWith("--config-env=")) {
      const spec = token.slice("--config-env=".length);
      configKeys.push(spec.split("=", 1)[0]!.trim().toLowerCase());
      index += 1;
      continue;
    }
    if (
      token.startsWith("--namespace=") ||
      token.startsWith("--super-prefix=") ||
      GLOBAL_GIT_FLAGS.has(token)
    ) {
      index += 1;
      continue;
    }
    if (token.startsWith("-")) {
      return {
        subcommand: null,
        subcommandArgs: [],
        globalTargetPaths,
        configKeys,
        canaryRunKey,
        hasExecPathOption,
        invalidGlobalOption: true,
      };
    }
    return {
      subcommand: token,
      subcommandArgs: argv.slice(index + 1),
      globalTargetPaths,
      configKeys,
      canaryRunKey,
      hasExecPathOption,
      invalidGlobalOption: false,
    };
  }
  return {
    subcommand: null,
    subcommandArgs: [],
    globalTargetPaths,
    configKeys,
    canaryRunKey,
    hasExecPathOption,
    invalidGlobalOption: false,
  };
}

function extractSubcommandArgs(
  argv: ReadonlyArray<string>,
  expectedName: string,
): ReadonlyArray<string> | null {
  const parsed = parseGitGlobalArgv(argv);
  return parsed.subcommand === expectedName ? parsed.subcommandArgs : null;
}

const FETCH_OPTIONS_WITH_VALUE = new Set([
  "--deepen",
  "--depth",
  "-j",
  "--jobs",
  "--negotiation-tip",
  "-o",
  "--recurse-submodules-default",
  "--server-option",
  "--shallow-exclude",
  "--shallow-since",
]);

const FETCH_SAFE_FLAGS = new Set([
  "-4",
  "-6",
  "--all",
  "--atomic",
  "--auto-gc",
  "--auto-maintenance",
  "--dry-run",
  "-f",
  "--force",
  "--ipv4",
  "--ipv6",
  "-k",
  "--keep",
  "--multiple",
  "-n",
  "--no-auto-gc",
  "--no-auto-maintenance",
  "--no-progress",
  "--no-recurse-submodules",
  "--no-show-forced-updates",
  "--no-tags",
  "--no-write-commit-graph",
  "--no-write-fetch-head",
  "-p",
  "--porcelain",
  "--prefetch",
  "--progress",
  "--prune",
  "-q",
  "--quiet",
  "--recurse-submodules",
  "--show-forced-updates",
  "--unshallow",
  "--update-shallow",
  "-v",
  "--verbose",
]);

interface ReadOnlyFetchInspection {
  readonly ok: boolean;
  readonly explicitDestinationRemote: string | null;
}

function inspectReadOnlyFetchArgs(args: ReadonlyArray<string>): ReadOnlyFetchInspection {
  const positionals: Array<string> = [];
  let hasAll = false;
  let hasMultiple = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (FETCH_OPTIONS_WITH_VALUE.has(arg)) {
      if (i + 1 >= args.length) return { ok: false, explicitDestinationRemote: null };
      i += 1;
      continue;
    }
    if (
      arg.startsWith("--deepen=") ||
      arg.startsWith("--depth=") ||
      arg.startsWith("--jobs=") ||
      arg.startsWith("--negotiation-tip=") ||
      arg.startsWith("--recurse-submodules=") ||
      arg.startsWith("--recurse-submodules-default=") ||
      arg.startsWith("--server-option=") ||
      arg.startsWith("--shallow-exclude=") ||
      arg.startsWith("--shallow-since=") ||
      /^-j\d+$/.test(arg)
    ) {
      continue;
    }
    if (arg.startsWith("-")) {
      if (!FETCH_SAFE_FLAGS.has(arg)) return { ok: false, explicitDestinationRemote: null };
      if (arg === "--all") hasAll = true;
      if (arg === "--multiple") hasMultiple = true;
      continue;
    }
    positionals.push(arg);
  }
  if (hasAll) {
    return { ok: positionals.length === 0, explicitDestinationRemote: null };
  }
  if (hasMultiple) {
    return {
      ok: positionals.every((entry) => !entry.includes(":") && entry !== "tag"),
      explicitDestinationRemote: null,
    };
  }
  const source = positionals[0];
  let explicitDestinationRemote: string | null = null;
  for (const refspec of positionals.slice(1)) {
    if (refspec === "tag") return { ok: false, explicitDestinationRemote: null };
    const colon = refspec.indexOf(":");
    if (colon === -1) continue;
    const dst = refspec.slice(colon + 1);
    if (dst === "") continue;
    if (
      source === undefined ||
      source === "." ||
      source === ".." ||
      !CONFIGURED_REMOTE_NAME_RE.test(source)
    ) {
      return { ok: false, explicitDestinationRemote: null };
    }
    const expectedPrefix = `refs/remotes/${source}/`;
    if (
      !dst.startsWith(expectedPrefix) ||
      dst.length === expectedPrefix.length ||
      dst.includes("..")
    ) {
      return { ok: false, explicitDestinationRemote: null };
    }
    explicitDestinationRemote = source;
  }
  return { ok: true, explicitDestinationRemote };
}

const CONFIG_READ_FLAGS = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "--list",
  "-l",
]);

const CONFIG_SAFE_FLAGS = new Set([
  ...CONFIG_READ_FLAGS,
  "--all",
  "--bool",
  "--bool-or-int",
  "--color",
  "--expiry-date",
  "--fixed-value",
  "--global",
  "--includes",
  "--int",
  "--local",
  "--name-only",
  "--no-color",
  "--no-includes",
  "--null",
  "--path",
  "--regexp",
  "--show-origin",
  "--show-scope",
  "--system",
  "--worktree",
  "-z",
]);

const CONFIG_SAFE_VALUE_OPTIONS = new Set([
  "--blob",
  "--default",
  "--file",
  "--type",
  "--url",
  "--value",
  "-f",
]);

function inspectReadOnlyConfigArgs(args: ReadonlyArray<string>): {
  readonly ok: boolean;
  readonly repoFree: boolean;
} {
  let hasRead = false;
  let seenPositional = false;
  let explicitGlobalOrSystem = false;
  let explicitRepoOrFile = false;
  let startIndex = 0;
  if (args[0] === "list" || args[0] === "get") {
    hasRead = true;
    startIndex = 1;
  }
  for (let i = startIndex; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (CONFIG_SAFE_VALUE_OPTIONS.has(arg)) {
      if (i + 1 >= args.length) return { ok: false, repoFree: false };
      if (arg === "--file" || arg === "-f" || arg === "--blob") explicitRepoOrFile = true;
      i += 1;
      continue;
    }
    if (
      arg.startsWith("--file=") ||
      arg.startsWith("--blob=") ||
      arg.startsWith("--default=") ||
      arg.startsWith("--type=") ||
      arg.startsWith("--url=") ||
      arg.startsWith("--value=")
    ) {
      if (arg.startsWith("--file=") || arg.startsWith("--blob=")) explicitRepoOrFile = true;
      continue;
    }
    if (arg.startsWith("-")) {
      if (!CONFIG_SAFE_FLAGS.has(arg)) return { ok: false, repoFree: false };
      if (arg === "--global" || arg === "--system") explicitGlobalOrSystem = true;
      if (arg === "--local" || arg === "--worktree") explicitRepoOrFile = true;
      if (CONFIG_READ_FLAGS.has(arg) && !seenPositional) hasRead = true;
      continue;
    }
    seenPositional = true;
    if (!hasRead) return { ok: false, repoFree: false };
  }
  return {
    ok: hasRead,
    repoFree: hasRead && explicitGlobalOrSystem && !explicitRepoOrFile,
  };
}

const GREP_SHORT_OPTIONS_WITH_VALUE = new Set(["e", "f", "m", "A", "B", "C"]);

/**
 * Rejects file-writing or program-executing flags that Git accepts on otherwise read-only
 * subcommands (e.g. `diff/log/show/stash --output`, `grep -O/--open-files-in-pager`,
 * `ls-remote --upload-pack/--exec`, `help -w/--web`).
 */
function hasUnsafeReadOnlySubcommandOption(name: string, subArgs: ReadonlyArray<string>): boolean {
  let afterSeparator = false;
  for (let i = 0; i < subArgs.length; i += 1) {
    const arg = subArgs[i]!;
    if (arg === "--") {
      // Not proof that options ended: `log --decorate-refs --` takes `--` as that option's value.
      afterSeparator = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const optName = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (
        optName === "output" ||
        optName === "upload-pack" ||
        optName === "exec" ||
        optName === "open-files-in-pager"
      ) {
        return true;
      }
      // Git's parse-options accepts unambiguous long-option prefixes on these subcommands.
      if (name === "grep" && optName.length >= 2 && "open-files-in-pager".startsWith(optName)) {
        return true;
      }
      if (
        name === "ls-remote" &&
        ((optName.length >= 1 && "upload-pack".startsWith(optName)) ||
          (optName.length >= 3 && "exec".startsWith(optName)))
      ) {
        return true;
      }
      if (name === "help" && optName.length >= 1 && "web".startsWith(optName)) {
        return true;
      }
      continue;
    }
    // Every option of `grep` and `help` that could take `--` as its value is tracked below.
    if (afterSeparator) continue;
    if (name === "grep" && arg.startsWith("-") && arg.length > 1) {
      let consumedValue = false;
      for (let j = 1; j < arg.length; j += 1) {
        const ch = arg[j]!;
        if (ch === "O") return true;
        if (GREP_SHORT_OPTIONS_WITH_VALUE.has(ch)) {
          if (j === arg.length - 1) consumedValue = true;
          break;
        }
      }
      if (consumedValue) i += 1;
      continue;
    }
    if (name === "help" && arg.startsWith("-") && arg.slice(1).includes("w")) {
      return true;
    }
  }
  return false;
}

function isUrlOnlyLsRemoteArgs(subArgs: ReadonlyArray<string>): boolean {
  const positionals = positionalSubcommandArgs(
    subArgs,
    new Set(["-o", "--server-option", "--sort"]),
  );
  return positionals.length > 0 && REMOTE_URL_PREFIX_RE.test(positionals[0]!);
}

function positionalSubcommandArgs(
  args: ReadonlyArray<string>,
  optionsWithValue: ReadonlySet<string> = new Set(),
): ReadonlyArray<string> {
  const positionals: Array<string> = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (optionsWithValue.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    positionals.push(arg);
  }
  return positionals;
}

const BRANCH_QUERY_FLAGS = new Set([
  "-a",
  "--all",
  "--contains",
  "-l",
  "--list",
  "--merged",
  "--no-contains",
  "--no-merged",
  "--points-at",
  "-r",
  "--remotes",
  "--show-current",
]);

const BRANCH_SAFE_FLAGS = new Set([
  ...BRANCH_QUERY_FLAGS,
  "--abbrev",
  "--color",
  "--column",
  "-i",
  "--ignore-case",
  "--no-abbrev",
  "--no-color",
  "--no-column",
  "--omit-empty",
  "-v",
  "-vv",
  "--verbose",
]);

const BRANCH_SAFE_VALUE_OPTIONS = new Set(["--format", "--sort"]);

function isReadOnlyBranchArgs(args: ReadonlyArray<string>): boolean {
  let hasQueryFlag = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (
      arg.startsWith("--contains=") ||
      arg.startsWith("--no-contains=") ||
      arg.startsWith("--merged=") ||
      arg.startsWith("--no-merged=") ||
      arg.startsWith("--points-at=")
    ) {
      hasQueryFlag = true;
      continue;
    }
    if (
      arg.startsWith("--abbrev=") ||
      arg.startsWith("--color=") ||
      arg.startsWith("--column=") ||
      arg.startsWith("--format=") ||
      arg.startsWith("--sort=")
    ) {
      continue;
    }
    if (BRANCH_SAFE_VALUE_OPTIONS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      if (!BRANCH_SAFE_FLAGS.has(arg)) return false;
      if (BRANCH_QUERY_FLAGS.has(arg)) hasQueryFlag = true;
    }
  }
  if (hasQueryFlag) return true;
  return positionalSubcommandArgs(args, BRANCH_SAFE_VALUE_OPTIONS).length === 0;
}

const TAG_QUERY_FLAGS = new Set([
  "--contains",
  "-l",
  "--list",
  "--merged",
  "--no-contains",
  "--no-merged",
  "--points-at",
  "-v",
  "--verify",
]);

const TAG_SAFE_FLAGS = new Set([
  ...TAG_QUERY_FLAGS,
  "--color",
  "--column",
  "-i",
  "--ignore-case",
  "-n",
  "--no-color",
  "--no-column",
  "--omit-empty",
]);

const TAG_SAFE_VALUE_OPTIONS = new Set(["--format", "--sort"]);

function isReadOnlyTagArgs(args: ReadonlyArray<string>): boolean {
  let hasQueryFlag = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (
      arg.startsWith("--contains=") ||
      arg.startsWith("--no-contains=") ||
      arg.startsWith("--merged=") ||
      arg.startsWith("--no-merged=") ||
      arg.startsWith("--points-at=")
    ) {
      hasQueryFlag = true;
      continue;
    }
    if (
      arg.startsWith("--color=") ||
      arg.startsWith("--column=") ||
      arg.startsWith("--format=") ||
      arg.startsWith("--sort=") ||
      /^-n\d+$/.test(arg)
    ) {
      continue;
    }
    if (TAG_SAFE_VALUE_OPTIONS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      if (!TAG_SAFE_FLAGS.has(arg)) return false;
      if (TAG_QUERY_FLAGS.has(arg)) hasQueryFlag = true;
    }
  }
  if (hasQueryFlag) return true;
  return positionalSubcommandArgs(args, TAG_SAFE_VALUE_OPTIONS).length === 0;
}

interface ReadOnlyGitCommandInspection {
  readonly readOnly: boolean;
  readonly requiresRepoReference: boolean;
  readonly explicitFetchRemote: string | null;
}

const READ_ONLY_COMMAND_DENIED: ReadOnlyGitCommandInspection = {
  readOnly: false,
  requiresRepoReference: true,
  explicitFetchRemote: null,
};

function inspectReadOnlyGitCommand(
  name: string,
  hierarchy: string,
  argv: ReadonlyArray<string> | undefined,
): ReadOnlyGitCommandInspection {
  if (argv === undefined) return READ_ONLY_COMMAND_DENIED;
  const parsed = parseGitGlobalArgv(argv);
  if (parsed.hasExecPathOption || parsed.invalidGlobalOption) return READ_ONLY_COMMAND_DENIED;

  // Global query flags such as `git --html-path` emit `_query_` with no subcommand.
  if (name === "_query_" && hierarchy === "_query_" && parsed.subcommand === null) {
    return { readOnly: true, requiresRepoReference: false, explicitFetchRemote: null };
  }

  // Real Git HTTPS/HTTP/FTP fetches and ls-remote spawn `_run_dashed_` -> `remote-curl`,
  // and local fetches/ls-remote spawn `upload-pack`. Restrict `_run_dashed_` and `remote-curl`
  // strictly to built-in HTTP/FTP remote helpers (never arbitrary `remote-ext` dashed helpers).
  if (
    name === "_run_dashed_" &&
    (hierarchy === "fetch/_run_dashed_" || hierarchy === "ls-remote/_run_dashed_")
  ) {
    return parsed.subcommand !== null && REMOTE_CURL_HELPER_SUBCOMMANDS.has(parsed.subcommand)
      ? { readOnly: true, requiresRepoReference: false, explicitFetchRemote: null }
      : READ_ONLY_COMMAND_DENIED;
  }
  if (
    name === "remote-curl" &&
    (hierarchy === "fetch/_run_dashed_/remote-curl" ||
      hierarchy === "ls-remote/_run_dashed_/remote-curl" ||
      hierarchy === "fetch/remote-curl" ||
      hierarchy === "ls-remote/remote-curl")
  ) {
    return parsed.subcommand !== null && REMOTE_CURL_HELPER_SUBCOMMANDS.has(parsed.subcommand)
      ? { readOnly: true, requiresRepoReference: false, explicitFetchRemote: null }
      : READ_ONLY_COMMAND_DENIED;
  }
  if (
    name === "upload-pack" &&
    (hierarchy.startsWith("fetch/") || hierarchy.startsWith("ls-remote/"))
  ) {
    return { readOnly: true, requiresRepoReference: false, explicitFetchRemote: null };
  }
  if (hierarchy.startsWith("fetch/") && FETCH_INTERNAL_GIT_COMMANDS.has(name)) {
    return { readOnly: true, requiresRepoReference: false, explicitFetchRemote: null };
  }

  const subArgs = extractSubcommandArgs(argv, name);
  if (UNCONDITIONAL_READ_ONLY_GIT_COMMANDS.has(name)) {
    const argsToCheck = subArgs ?? parsed.subcommandArgs;
    if (hasUnsafeReadOnlySubcommandOption(name, argsToCheck)) return READ_ONLY_COMMAND_DENIED;
    const repoFree =
      REPO_FREE_READ_ONLY_GIT_COMMANDS.has(name) ||
      (name === "ls-remote" && isUrlOnlyLsRemoteArgs(argsToCheck));
    return { readOnly: true, requiresRepoReference: !repoFree, explicitFetchRemote: null };
  }
  if (subArgs === null) return READ_ONLY_COMMAND_DENIED;
  if (hasUnsafeReadOnlySubcommandOption(name, subArgs)) return READ_ONLY_COMMAND_DENIED;
  switch (name) {
    case "fetch": {
      const inspected = inspectReadOnlyFetchArgs(subArgs);
      return inspected.ok
        ? {
            readOnly: true,
            requiresRepoReference: true,
            explicitFetchRemote: inspected.explicitDestinationRemote,
          }
        : READ_ONLY_COMMAND_DENIED;
    }
    case "config": {
      const inspected = inspectReadOnlyConfigArgs(subArgs);
      return inspected.ok
        ? {
            readOnly: true,
            requiresRepoReference: !inspected.repoFree,
            explicitFetchRemote: null,
          }
        : READ_ONLY_COMMAND_DENIED;
    }
    case "remote": {
      let idx = 0;
      while (idx < subArgs.length && (subArgs[idx] === "-v" || subArgs[idx] === "--verbose")) {
        idx += 1;
      }
      const sub = subArgs[idx];
      return sub === undefined || sub === "get-url" || sub === "show"
        ? { readOnly: true, requiresRepoReference: true, explicitFetchRemote: null }
        : READ_ONLY_COMMAND_DENIED;
    }
    case "worktree":
      return subArgs[0] === "list"
        ? { readOnly: true, requiresRepoReference: true, explicitFetchRemote: null }
        : READ_ONLY_COMMAND_DENIED;
    case "branch":
      return isReadOnlyBranchArgs(subArgs)
        ? { readOnly: true, requiresRepoReference: true, explicitFetchRemote: null }
        : READ_ONLY_COMMAND_DENIED;
    case "tag":
      return isReadOnlyTagArgs(subArgs)
        ? { readOnly: true, requiresRepoReference: true, explicitFetchRemote: null }
        : READ_ONLY_COMMAND_DENIED;
    case "stash":
      return subArgs[0] === "list" || subArgs[0] === "show"
        ? { readOnly: true, requiresRepoReference: true, explicitFetchRemote: null }
        : READ_ONLY_COMMAND_DENIED;
    case "submodule": {
      let idx = 0;
      while (idx < subArgs.length && (subArgs[idx] === "-q" || subArgs[idx] === "--quiet")) {
        idx += 1;
      }
      const sub = subArgs[idx];
      return sub === undefined || sub === "status"
        ? { readOnly: true, requiresRepoReference: true, explicitFetchRemote: null }
        : READ_ONLY_COMMAND_DENIED;
    }
    default:
      return READ_ONLY_COMMAND_DENIED;
  }
}

interface Trace2SidSummary {
  argv: ReadonlyArray<string> | undefined;
  readonly commands: Array<{ readonly name: string; readonly hierarchy: string }>;
  readonly defRepoPaths: Array<string>;
  readonly absoluteTargetPaths: Array<string>;
  hasAbsoluteTargetPath: boolean;
  readonly environment: Record<string, string>;
  canaryRunKey: string | null;
  hasDefRepo: boolean;
  hasAlias: boolean;
  hasExit: boolean;
  exitCode: number | null;
}

const isDetachedFetchMaintenance = (commands: ReadonlyArray<{ readonly hierarchy: string }>) =>
  commands.length > 0 &&
  commands.every(
    ({ hierarchy }) =>
      hierarchy === "fetch/maintenance" ||
      hierarchy.startsWith("fetch/maintenance/") ||
      hierarchy === "fetch/gc" ||
      hierarchy.startsWith("fetch/gc/"),
  );

interface ExplicitFetchRemoteCheck {
  /** Git options that each name the repository whose refs the fetch writes. */
  readonly repositories: ReadonlyArray<readonly [string, string]>;
  readonly remote: string;
}

interface Trace2FileInspection {
  readonly readOnly: boolean;
  readonly referencedPaths: ReadonlyArray<string>;
  readonly canaries: ReadonlyArray<{
    readonly runKey: string;
    readonly environment: ReportedEnvironment;
  }>;
  readonly explicitFetchRemotes: ReadonlyArray<ExplicitFetchRemoteCheck>;
}

function inspectTrace2File(contents: string): Trace2FileInspection {
  const denied: Trace2FileInspection = {
    readOnly: false,
    referencedPaths: [],
    canaries: [],
    explicitFetchRemotes: [],
  };
  if (contents.length === 0) return denied;
  const endsWithNewline = contents.endsWith("\n");
  // Drops the trailing empty entry after a final newline, or an incomplete trailing line.
  const completeLines = contents.split(/\r?\n/).slice(0, -1);
  if (completeLines.length === 0) return denied;

  const bySid = new Map<string, Trace2SidSummary>();
  const referencedPaths = new Set<string>();
  const canaries: Array<{ runKey: string; environment: ReportedEnvironment }> = [];
  const explicitFetchRemotes: Array<ExplicitFetchRemoteCheck> = [];
  for (const line of completeLines) {
    if (line === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return denied;
    }
    if (typeof parsed !== "object" || parsed === null) return denied;
    const record = parsed as Record<string, unknown>;
    if (typeof record.event !== "string" || typeof record.sid !== "string" || record.sid === "")
      return denied;
    let summary = bySid.get(record.sid);
    if (summary === undefined) {
      summary = {
        argv: undefined,
        commands: [],
        defRepoPaths: [],
        absoluteTargetPaths: [],
        hasAbsoluteTargetPath: false,
        environment: {},
        canaryRunKey: null,
        hasDefRepo: false,
        hasAlias: false,
        hasExit: false,
        exitCode: null,
      };
      bySid.set(record.sid, summary);
    }
    switch (record.event) {
      case "start": {
        if (
          !Array.isArray(record.argv) ||
          !record.argv.every((entry): entry is string => typeof entry === "string")
        )
          return denied;
        summary.argv = record.argv;
        const parsedArgv = parseGitGlobalArgv(record.argv);
        if (
          parsedArgv.hasExecPathOption ||
          parsedArgv.invalidGlobalOption ||
          !parsedArgv.configKeys.every(isSafeGitConfigOverrideKey)
        ) {
          return denied;
        }
        summary.canaryRunKey = parsedArgv.canaryRunKey;
        summary.hasAbsoluteTargetPath =
          parsedArgv.globalTargetPaths.length > 0 &&
          parsedArgv.globalTargetPaths.every(isAbsoluteTargetPath);
        for (const target of parsedArgv.globalTargetPaths) {
          if (isAbsoluteTargetPath(target)) {
            referencedPaths.add(target);
            summary.absoluteTargetPaths.push(target);
          }
        }
        break;
      }
      case "cmd_name":
        if (typeof record.name !== "string" || typeof record.hierarchy !== "string") return denied;
        summary.commands.push({ name: record.name, hierarchy: record.hierarchy });
        break;
      case "def_repo":
        summary.hasDefRepo = true;
        if (typeof record.worktree !== "string" || record.worktree === "") return denied;
        referencedPaths.add(record.worktree);
        summary.defRepoPaths.push(record.worktree);
        break;
      case "def_param":
        if (typeof record.param !== "string" || typeof record.value !== "string") return denied;
        summary.environment[record.param] = record.value;
        break;
      case "alias":
        summary.hasAlias = true;
        break;
      case "exit":
      case "atexit":
        summary.hasExit = true;
        if (typeof record.code === "number") summary.exitCode = record.code;
        break;
      default:
        break;
    }
  }

  if (bySid.size === 0) return denied;
  for (const summary of bySid.values()) {
    if (!endsWithNewline && !isDetachedFetchMaintenance(summary.commands)) return denied;
    if (summary.commands.length === 0) {
      if (summary.hasDefRepo || summary.hasAlias || !summary.hasExit) return denied;
      continue;
    }
    const { safe, gitDir } = inspectGitVariables(summary.environment);
    if (!safe) return denied;
    if (gitDir !== null) referencedPaths.add(gitDir);
    let requiresRepoReference = false;
    for (const { name, hierarchy } of summary.commands) {
      const inspected = inspectReadOnlyGitCommand(name, hierarchy, summary.argv);
      if (!inspected.readOnly) return denied;
      if (inspected.requiresRepoReference) requiresRepoReference = true;
      if (inspected.explicitFetchRemote !== null) {
        explicitFetchRemotes.push({
          repositories:
            gitDir === null
              ? [...summary.defRepoPaths, ...summary.absoluteTargetPaths].map(
                  (path) => ["-C", path] as const,
                )
              : [["--git-dir", gitDir]],
          remote: inspected.explicitFetchRemote,
        });
      }
    }
    if (requiresRepoReference && !summary.hasDefRepo && !summary.hasAbsoluteTargetPath) {
      return denied;
    }
    if (
      summary.canaryRunKey !== null &&
      summary.hasExit &&
      summary.exitCode === 0 &&
      summary.commands.length === 1 &&
      summary.commands[0]?.name === "version" &&
      summary.commands[0]?.hierarchy === "version"
    ) {
      canaries.push({ runKey: summary.canaryRunKey, environment: summary.environment });
    }
  }
  return {
    readOnly: true,
    referencedPaths: [...referencedPaths],
    canaries,
    explicitFetchRemotes,
  };
}

export function isReadOnlyTrace2File(contents: string): boolean {
  return inspectTrace2File(contents).readOnly;
}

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
 * or change PATH, HOME, GIT_EXEC_PATH, GIT_TRACE2_* or what shells read at startup (AB#14477).
 * Git reports the other variables that lead a command elsewhere, but not its own config files.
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
    for (const runKey of expectedRunKeys) {
      const hookEnvironmentDir = yield* fileSystem
        .readFileString(NodePath.join(runsDir, runKey))
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
      if (hookEnvironmentDir === null) return denied;
      if (hookEnvironmentDir !== "" && !(yield* isEmptyDirectory(fileSystem, hookEnvironmentDir))) {
        return denied;
      }
    }
    const eventsStat = yield* fileSystem
      .stat(eventsDir)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    if (eventsStat === null) {
      return expectedRunKeys.size === 0 && !input.hasReceipts
        ? { allowed: true, referencedPaths: [] }
        : denied;
    }
    if (eventsStat.type !== "Directory") return denied;
    const entries = yield* fileSystem.readDirectory(eventsDir);
    if (entries.length > TRACE2_FILES_MAX) return denied;
    if (expectedRunKeys.size > 0 && entries.length === 0) return denied;
    const referencedPaths = new Set<string>();
    const observedCanaryRunKeys = new Set<string>();
    const explicitFetchRemotes: Array<ExplicitFetchRemoteCheck> = [];
    for (const entry of entries) {
      if (entry === TRACE2_DISCARD_SENTINEL) return denied;
      const filePath = NodePath.join(eventsDir, entry);
      const stat = yield* fileSystem.lstat(filePath);
      if (stat.type !== "File" || Number(stat.size) > TRACE2_FILE_BYTES_MAX) {
        return denied;
      }
      const contents = yield* fileSystem.readFileString(filePath);
      const inspected = inspectTrace2File(contents);
      if (!inspected.readOnly) return denied;
      for (const target of inspected.referencedPaths) referencedPaths.add(target);
      for (const { runKey } of inspected.canaries) observedCanaryRunKeys.add(runKey);
      explicitFetchRemotes.push(...inspected.explicitFetchRemotes);
    }
    for (const runKey of expectedRunKeys) {
      if (!observedCanaryRunKeys.has(runKey)) return denied;
    }
    for (const { repositories, remote } of explicitFetchRemotes) {
      if (repositories.length === 0) return denied;
      for (const repository of repositories) {
        if (!(yield* isConfiguredGitRemote(repository, remote))) {
          return denied;
        }
      }
    }
    return { allowed: true, referencedPaths: [...referencedPaths] };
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
