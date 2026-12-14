import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export interface AgentScopeShape {
  readonly wrap: (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly name: string;
    readonly threadId?: string | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly cwd?: string | undefined;
    /** Terminals may survive restarts; agents must remain eligible for orphan cleanup. */
    readonly survivesRestart?: boolean | undefined;
    /**
     * Keep a shared process running after a tool OOM when supported.
     * Falls back to ordinary scope behavior on older systemd.
     */
    readonly shared?: boolean | undefined;
    readonly innerLoop?: boolean | undefined;
    /** The scope's memory cap tier; agents are capped unless they opt out with `none`. */
    readonly memoryCap?: AgentScopeMemoryCap | "none" | undefined;
    /**
     * The shells the agent runs its commands in, preferred first, for an agent that takes its
     * shell from its environment. Asks for a `commandShell` stand-in for the first that exists.
     */
    readonly commandShells?: ReadonlyArray<string> | undefined;
  }) => Effect.Effect<AgentScopeCommand>;
  /** Why the thread's scope died for memory, or a shared one killed a process at its cap. */
  readonly memoryKill: (threadId: string) => Effect.Effect<AgentScopeMemoryKill | undefined>;
  /** Whether the kernel OOM-killed a process in a command scope that still exists. */
  readonly commandMemoryKill: (unit: string) => Effect.Effect<AgentScopeMemoryKill | undefined>;
  /**
   * Reaps processes left after the owning agent exits, including setsid
   * descendants outside its process group. Preserves systemd OOM diagnosis.
   */
  readonly stop: (unit: string) => Effect.Effect<void>;
  /** True only when a command scope is verified empty, inactive or unloaded. */
  readonly stopCommand: (unit: string) => Effect.Effect<boolean>;
  /** CPU seconds the unit's cgroup has used so far; undefined once the cgroup is gone or unreadable. */
  readonly cpuSeconds: (unit: string) => Effect.Effect<number | undefined>;
  /**
   * SIGKILLs every process in the thread's own scope, which works even while
   * the kernel throttles them. Shared scopes serve other threads and are never
   * killed here. Succeeds with whether a scope was killed.
   */
  readonly kill: (threadId: string) => Effect.Effect<boolean>;
  /**
   * Forgets the thread's scope. The session manager calls it before it opens
   * a provider session, so a scope only answers for the session that launched
   * it, even when the next session runs without one (Cursor, OpenCode).
   */
  readonly clear: (threadId: string) => Effect.Effect<void>;
}

export interface AgentScopeCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** The systemd scope the command runs in, for `stop`. */
  readonly unit?: string | undefined;
  /**
   * Set only where each of the agent's commands can get a scope of its own, so running out of
   * memory kills that command and everything it started instead of the agent.
   */
  readonly commandShell?: AgentScopeCommandShell | undefined;
}

export interface AgentScopeCommandShell {
  /** Named like the shell it stands in for, which agents read to pick their shell syntax. */
  readonly path: string;
  /** Variables the agent's environment needs for the stand-in to find its session. */
  readonly env: Readonly<Record<string, string>>;
}

export type AgentScopeMemoryCap = "agent" | "command";

export interface AgentScopeMemoryKill {
  /** The scope's launch name, such as `claude` or `command`. */
  readonly scope: string;
  /** Set only when the scope died at its own cap, not under host or slice pressure. */
  readonly capBytes: number | undefined;
  readonly peakBytes: number | undefined;
}

export const formatGiB = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

/** The typed failure an agent and the UI see instead of a bare SIGKILL or exit 137. */
export function memoryKillFailure(kill: AgentScopeMemoryKill): {
  readonly message: string;
  readonly code: "memory_cap_exceeded" | "oom_kill";
  readonly retryable?: false;
} {
  const peak = kill.peakBytes === undefined ? "" : ` (peak ${formatGiB(kill.peakBytes)})`;
  return kill.capBytes === undefined
    ? { message: `Killed: out of memory${peak}.`, code: "oom_kill" }
    : {
        message: `Killed: the ${kill.scope} scope exceeded its ${formatGiB(kill.capBytes)} memory cap${peak}.`,
        code: "memory_cap_exceeded",
        // The same work hits the same cap again.
        retryable: false,
      };
}

export const AgentScope = Context.Reference<AgentScopeShape>("@t3tools/shared/AgentScope", {
  defaultValue: () => ({
    wrap: ({ command, args }) => Effect.succeed({ command, args }),
    memoryKill: () => Effect.undefined,
    commandMemoryKill: () => Effect.undefined,
    stop: () => Effect.void,
    stopCommand: () => Effect.succeed(false),
    cpuSeconds: () => Effect.undefined,
    kill: () => Effect.succeed(false),
    clear: () => Effect.void,
  }),
});

export const AgentScopeThreadId = Context.Reference<string | undefined>(
  "@t3tools/shared/AgentScope/ThreadId",
  { defaultValue: () => undefined },
);

export const AGENT_OOM_SCORE_ADJ = 800;

export const RAISE_OOM_SCORE_LINE = `{ echo ${AGENT_OOM_SCORE_ADJ} >/proc/self/oom_score_adj; } 2>/dev/null`;

/** Agents, their builds and their commands yield CPU to the server, so its event loop keeps up. */
export const AGENT_NICE_INCREMENT = 10;

export const EXEC_BELOW_SERVER: ReadonlyArray<string> = [
  `command -v nice >/dev/null 2>&1 && exec nice -n ${AGENT_NICE_INCREMENT} "$@"`,
  'exec "$@"',
];

const LAUNCH_SCRIPT = [RAISE_OOM_SCORE_LINE, ...EXEC_BELOW_SERVER].join("\n");

// systemd-run needs XDG_RUNTIME_DIR to reach this user's manager.
const SCOPED_LAUNCH_SCRIPT = [
  RAISE_OOM_SCORE_LINE,
  ': "${XDG_RUNTIME_DIR:=$1}"',
  "export XDG_RUNTIME_DIR",
  "shift",
  ...EXEC_BELOW_SERVER,
].join("\n");

export interface AgentSystemdScope {
  readonly systemdRun: string;
  readonly slice: string;
  readonly unit: string;
  readonly runtimeDir: string;
  readonly options: ReadonlyArray<string>;
}

export const quoteShell = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** An executable file for launchers that take a path, not a command line, such as Playwright. */
export function agentScopeLauncherScript(launch: AgentScopeCommand): string {
  const command = [launch.command, ...launch.args].map(quoteShell).join(" ");
  return `#!/bin/sh\nexec ${command} "$@"\n`;
}

/** Exec at every step preserves the agent PID, stdio, and signals; systemd-run places it and descendants in the scope. */
export function agentScopeCommand(input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly scope?: AgentSystemdScope | undefined;
  readonly shell?: string | undefined;
}): AgentScopeCommand {
  const { command, args, scope, shell = "/bin/sh" } = input;
  if (scope === undefined) {
    return { command: shell, args: ["-c", LAUNCH_SCRIPT, "t3-agent", command, ...args] };
  }
  return {
    command: shell,
    args: [
      "-c",
      SCOPED_LAUNCH_SCRIPT,
      "t3-agent",
      scope.runtimeDir,
      scope.systemdRun,
      "--user",
      "--scope",
      "--quiet",
      `--slice=${scope.slice}`,
      `--unit=${scope.unit}`,
      ...scope.options,
      "--",
      command,
      ...args,
    ],
  };
}
