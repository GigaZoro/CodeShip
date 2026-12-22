// @effect-diagnostics nodeBuiltinImport:off -- unit names and RAM size come from the host.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import {
  AgentScope,
  agentScopeCommand,
  formatGiB,
  type AgentScopeCommandShell,
  type AgentScopeMemoryCap,
  type AgentScopeMemoryKill,
  type AgentScopeShape,
  type AgentSystemdScope,
} from "@t3tools/shared/AgentScope";
import { CHECK_CPU_WEIGHTS } from "@t3tools/shared/machineCheckPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  COMMAND_SHELL_ENV,
  type CommandShellName,
  commandShellScript,
} from "./agentCommandShell.ts";
import * as ProviderProcesses from "./providerProcesses.ts";

const AGENT_SLICE = "app-t3code-agents.slice";
// Owns every agent slice and competes with the server's unit or scope under app.slice.
const AGENTS_PARENT_SLICE = "app-t3code.slice";
// Low weights yield CPU and disk to the server under contention, where the user manager
// has those controllers: current systemd delegates cpu, rarely io. TasksMax keeps agents
// below logind's 33% per-user task limit, leaving forks for the server.
const AGENTS_PARENT_PROPERTIES = ["CPUWeight=10", "IOWeight=10", "TasksMax=25%"];

export function ownedAgentSlice(stateDir: string): string {
  const hash = NodeCrypto.createHash("sha256").update(stateDir).digest("hex").slice(0, 12);
  return `app-t3code-agents-${hash}.slice`;
}

const GiB = 1024 ** 3;

/**
 * Agents leave 4 GB before an OOM kill (at least three quarters of RAM go to agents)
 * so the server and sshd keep working. No MemoryHigh: near the host size it only
 * throttles every agent on reclaimable cache and never reaches the kill.
 */
function agentSliceMemoryMax(totalBytes: number) {
  return Math.max(totalBytes - 4 * GiB, Math.floor(totalBytes * 0.75));
}

// Backstops against one runaway process, far above the anon use of a healthy session
// (under 2 GB). A session's own Bash builds and landing checks count against its cap too:
// in scopes of their own beside the agent when it has a session slice, else in its scope.
const SCOPE_MEMORY = {
  agent: { floor: 16 * GiB, share: 0.25 },
  command: { floor: 16 * GiB, share: 0.4 },
} satisfies Record<AgentScopeMemoryCap, { floor: number; share: number }>;

export function scopeMemoryMax(cap: AgentScopeMemoryCap, totalBytes: number) {
  const { floor, share } = SCOPE_MEMORY[cap];
  return Math.min(Math.max(floor, Math.floor(totalBytes * share)), agentSliceMemoryMax(totalBytes));
}

// systemd rounds peaks to pages; a scope that came this close to its cap was killed by it.
const CAP_HIT_RATIO = 0.9;

export interface ScopeState {
  readonly loadState: string;
  readonly activeState: string;
  readonly result: string;
  readonly oomKills: number | undefined;
  /**
   * OOMs at this scope's own memory.max, from memory.events.local so a nested
   * cgroup's limit does not count. Not `max`, which also counts page cache
   * reclaimed at the cap, as when a large file is read.
   */
  readonly capOoms?: number | undefined;
  /** systemd's MemoryPeak, which outlives the cgroup on systemd 256 and later. */
  readonly peakBytes?: number | undefined;
  /** Scopes in this cgroup's tree that an OOM killed as one unit, where the kernel counts them. */
  readonly groupKills?: number | undefined;
  readonly populated: boolean | undefined;
  /** Empty once systemd released the unit's cgroup. */
  readonly controlGroup: string;
}

/** Pipes can close before systemd records oom-kill; stopping, empty or OOM-counted scopes remain pending. */
const isSettled = (state: ScopeState) =>
  state.loadState !== "loaded" ||
  state.activeState === "inactive" ||
  state.activeState === "failed";

export function classifyScope(state: ScopeState): "oom-killed" | "gone" | "running" | "stopping" {
  if (state.result === "oom-kill") return "oom-killed";
  if (isSettled(state)) return "gone";
  if (
    state.activeState === "deactivating" ||
    (state.oomKills ?? 0) > 0 ||
    state.populated === false
  ) {
    return "stopping";
  }
  return "running";
}

function parseKeyValues(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const index = line.indexOf("=");
    if (index > 0) values.set(line.slice(0, index), line.slice(index + 1).trim());
  }
  return values;
}

function parseCgroupCounter(text: string, key: string): number | undefined {
  const match = new RegExp(`^${key} (\\d+)$`, "m").exec(text);
  return match === null ? undefined : Number(match[1]);
}

const parseBytes = (value: string | undefined) =>
  value !== undefined && /^\d+$/.test(value.trim()) ? Number(value.trim()) : undefined;

// systemd's default 90 s stop timeout would outlast our leftover-agent wait.
// Delegation lets rootless containers (Podman, kind) manage their own cgroups.
const SCOPE_OPTIONS = ["--property=TimeoutStopSec=10s", "--property=Delegate=yes"];
// systemd 258 expands $VAR in a scope's command line unless told not to; 254 added the switch.
const LITERAL_ARGS = "--expand-environment=no";
const STOPPING_POLL_INTERVAL = "100 millis";
const STOPPING_POLL_ATTEMPTS = 20;
const CLEAR_FAILED_INTERVAL = "1 second";
// An agent's exit stops its session slice once: nothing else would stop the commands it left.
const SLICE_STOP_ATTEMPTS = 3;
const SLICE_STOP_RETRY_INTERVAL = "1 second";
const CLEAR_FAILED_ATTEMPTS = 120;
const MAX_TRACKED_THREADS = 500;

export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  // Windows starts children at normal priority, below the server (serverPriority.ts).
  if (platform === "win32") return AgentScope.defaultValue();

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostEnvironment = yield* HostProcess.Environment;

  const resolve = (command: string, env: NodeJS.ProcessEnv, cwd?: string) =>
    resolveCommandPath(command, { cwd, env }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
    );

  if (platform !== "linux") {
    return {
      ...AgentScope.defaultValue(),
      wrap: Effect.fn("AgentScope.wrap")(function* ({ command, args, env, cwd }) {
        const resolved = yield* resolve(command, env ?? hostEnvironment, cwd);
        return resolved === null
          ? { command, args }
          : agentScopeCommand({ command: resolved, args });
      }),
    } satisfies AgentScopeShape;
  }

  const { hasOtherLiveOwner } = yield* ProviderProcesses.ProviderProcesses;
  const runner = yield* ProcessRunner.ProcessRunner;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const ownedSlice = ownedAgentSlice(stateDir);
  const layerScope = yield* Effect.scope;

  // Termux and similar hosts have no /bin/sh, only an `sh` on PATH.
  const shell = (yield* fileSystem.exists("/bin/sh").pipe(Effect.orElseSucceed(() => false)))
    ? "/bin/sh"
    : ((yield* resolve("sh", hostEnvironment)) ?? "/bin/sh");

  // A command found through a relative PATH entry runs elsewhere than the server's cwd: anchor it
  // there. Keep ".." as spelled: collapsing it would skip a symlinked parent directory.
  const anchored = (file: string) =>
    path.isAbsolute(file) ? file : `${process.cwd()}${path.sep}${file}`;

  const run = (command: string, args: ReadonlyArray<string>) =>
    runner.run({ command, args, timeout: "5 seconds" }).pipe(Effect.option);

  const readCgroupFile = (controlGroup: string, file: string) =>
    fileSystem
      .readFileString(path.join("/sys/fs/cgroup", controlGroup, file))
      .pipe(Effect.orElseSucceed(() => ""));

  // Old agents keep their scopes when the server is killed, and the restarted
  // server resumes their sessions. Stop them first, so two copies of one
  // session never work in the same worktree.
  const stopLeftoverAgents = Effect.fn("agentScope.stopLeftoverAgents")(function* (
    systemctl: string,
  ) {
    if (hasOtherLiveOwner) return;
    const shown = yield* run(systemctl, [
      "--user",
      "show",
      ownedSlice,
      "--property=ActiveState,ControlGroup",
    ]);
    if (shown._tag === "None") return;
    const values = parseKeyValues(shown.value.stdout);
    if (values.get("ActiveState") !== "active") return;
    const controlGroup = values.get("ControlGroup") ?? "";
    const events = controlGroup ? yield* readCgroupFile(controlGroup, "cgroup.events") : "";
    // An empty owned slice stays active only for session slices a killed server left.
    if (parseCgroupCounter(events, "populated") !== 0) {
      yield* Effect.logWarning("Stopping agents left by a previous server", { slice: ownedSlice });
    }
    const stopped = yield* runner
      .run({ command: systemctl, args: ["--user", "stop", ownedSlice], timeout: "30 seconds" })
      .pipe(Effect.option);
    if (stopped._tag === "None" || stopped.value.code !== 0) {
      yield* Effect.logWarning("Could not stop agents left by a previous server", {
        slice: ownedSlice,
        stderr: stopped._tag === "Some" ? stopped.value.stderr.trim() : undefined,
      });
    }
  });

  const probe = (systemdRun: string, options: ReadonlyArray<string>) =>
    run(systemdRun, [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      `--slice=${AGENT_SLICE}`,
      ...options,
      "--",
      "true",
    ]);
  const probeSucceeded = (result: Option.Option<ProcessRunner.ProcessRunOutput>) =>
    result._tag === "Some" && result.value.code === 0;
  const OOM_PROBE_OPTIONS = [...SCOPE_OPTIONS, "--property=OOMPolicy=kill"];

  const systemd = yield* Effect.cached(
    Effect.gen(function* () {
      const runtimeDir = hostEnvironment.XDG_RUNTIME_DIR;
      if (runtimeDir === undefined || runtimeDir.length === 0) return undefined;
      const systemdRun = yield* resolve("systemd-run", hostEnvironment);
      const systemctl = yield* resolve("systemctl", hostEnvironment);
      if (systemdRun === null || systemctl === null) return undefined;
      // systemd-run makes no slices, and set-property would leave a file behind per session.
      const busctl = (yield* resolve("busctl", hostEnvironment)) ?? undefined;
      yield* stopLeftoverAgents(systemctl);
      // Scopes take OOMPolicy from systemd 253; older managers still get scopes.
      const supportsOomPolicy = probeSucceeded(yield* probe(systemdRun, OOM_PROBE_OPTIONS));
      if (!supportsOomPolicy && !probeSucceeded(yield* probe(systemdRun, SCOPE_OPTIONS))) {
        yield* Effect.logInfo("Agent scopes are off: no systemd user manager");
        return undefined;
      }
      // systemd-run parses its options before it asks the manager, so a busy manager cannot hide
      // it; --version answers as soon as it is parsed, so the option goes first.
      const literalArgs = probeSucceeded(yield* run(systemdRun, [LITERAL_ARGS, "--version"]));
      const setProperties = Effect.fn("agentScope.setProperties")(function* (
        slice: string,
        properties: ReadonlyArray<string>,
      ) {
        const result = yield* run(systemctl, [
          "--user",
          "set-property",
          "--runtime",
          slice,
          ...properties,
        ]);
        if (result._tag === "Some" && result.value.code === 0) return true;
        yield* Effect.logWarning("Could not set resource limits on an agents slice", {
          slice,
          properties,
          stderr: result._tag === "Some" ? result.value.stderr.trim() : undefined,
        });
        return false;
      });
      const memoryPolicy = hostEnvironment.T3CODE_AGENT_SLICE_MEMORY_POLICY;
      if (
        memoryPolicy !== undefined &&
        memoryPolicy !== "automatic" &&
        memoryPolicy !== "host-managed"
      ) {
        yield* Effect.logWarning("Unknown agent slice memory policy; using automatic limits");
      }
      // VMs and containers can resize RAM live, so each launch re-checks the total
      // the limits came from. A failed update is retried by the next launch.
      let appliedTotal: number | undefined;
      const memoryLimitsLock = yield* Semaphore.make(1);
      const applyMemoryLimits = memoryLimitsLock.withPermits(1)(
        Effect.gen(function* () {
          if (memoryPolicy === "host-managed") return;
          const total = NodeOS.totalmem();
          if (total === appliedTotal) return;
          const max = agentSliceMemoryMax(total);
          // infinity clears a throttle an older server set on this runtime slice.
          const applied = yield* setProperties(AGENT_SLICE, [
            "MemoryHigh=infinity",
            `MemoryMax=${max}`,
          ]);
          if (!applied) return;
          if (appliedTotal !== undefined) {
            yield* Effect.logInfo("Agent memory limits follow a memory change", {
              slice: AGENT_SLICE,
              previousTotal: appliedTotal,
              total,
              max,
            });
          }
          appliedTotal = total;
        }),
      );
      yield* applyMemoryLimits;
      yield* setProperties(AGENTS_PARENT_SLICE, AGENTS_PARENT_PROPERTIES);
      yield* Effect.logInfo("Agent scopes are on", {
        slice: AGENT_SLICE,
        memoryPolicy: memoryPolicy === "host-managed" ? "host-managed" : "automatic",
        ...(memoryPolicy === "host-managed"
          ? {}
          : {
              max: agentSliceMemoryMax(NodeOS.totalmem()),
              agentScopeMax: scopeMemoryMax("agent", NodeOS.totalmem()),
              commandScopeMax: scopeMemoryMax("command", NodeOS.totalmem()),
            }),
        oomPolicy: supportsOomPolicy,
        commandScopes: supportsOomPolicy && busctl !== undefined,
      });
      return {
        systemdRun,
        systemctl,
        busctl,
        runtimeDir,
        supportsOomPolicy,
        literalArgs,
        applyMemoryLimits,
        // Without scope OOMPolicy, a cap would kill one process and leave its agent running.
        capsScopes: memoryPolicy !== "host-managed" && supportsOomPolicy,
      };
    }),
  );

  // Layer acquisition is the startup barrier: recovery must not terminalize or
  // continue old runs while a previous server's providers can still execute.
  yield* systemd;

  // `shared` scopes outlive a killed process and may serve other threads: never killed here.
  interface TrackedScope {
    readonly unit: string;
    readonly name: string;
    readonly shared: boolean;
    /** OOMPolicy=continue: the scope outlives the process its cap killed. */
    readonly continues: boolean;
    readonly capBytes: number | undefined;
    /** Counters at the last turn end, so each turn claims only its own kill. */
    seenOoms: number;
    seenKills: number;
    seenGroupKills: number;
    peakBytes: number | undefined;
    killed: AgentScopeMemoryKill | undefined;
    /** A turn end and the agent's exit can ask at once: the second gets the first's diagnosis. */
    readonly diagnosing: Semaphore.Semaphore;
  }
  const scopeByThread = new Map<string, TrackedScope>();

  const readScope = Effect.fn("agentScope.readScope")(function* (systemctl: string, unit: string) {
    const shown = yield* run(systemctl, [
      "--user",
      "show",
      unit,
      "--property=LoadState,ActiveState,Result,ControlGroup,MemoryPeak",
    ]);
    if (shown._tag === "None" || shown.value.code !== 0) return undefined;
    const values = parseKeyValues(shown.value.stdout);
    const controlGroup = values.get("ControlGroup") ?? "";
    const memoryEvents = controlGroup ? yield* readCgroupFile(controlGroup, "memory.events") : "";
    const localEvents = controlGroup
      ? yield* readCgroupFile(controlGroup, "memory.events.local")
      : "";
    const cgroupEvents = controlGroup ? yield* readCgroupFile(controlGroup, "cgroup.events") : "";
    const populated = parseCgroupCounter(cgroupEvents, "populated");
    // systemd reports MemoryPeak only from 255 on; the live cgroup has it on every kernel since 5.19.
    const livePeak = controlGroup
      ? parseBytes(yield* readCgroupFile(controlGroup, "memory.peak"))
      : undefined;
    return {
      loadState: values.get("LoadState") ?? "",
      activeState: values.get("ActiveState") ?? "",
      result: values.get("Result") ?? "",
      oomKills: parseCgroupCounter(memoryEvents, "oom_kill"),
      capOoms: parseCgroupCounter(localEvents, "oom"),
      peakBytes: livePeak ?? parseBytes(values.get("MemoryPeak")),
      groupKills: parseCgroupCounter(memoryEvents, "oom_group_kill"),
      populated: populated === undefined ? undefined : populated === 1,
      controlGroup,
    } satisfies ScopeState;
  });

  const clearFailed = Effect.fn("agentScope.clearFailed")(function* (
    systemctl: string,
    unit: string,
  ) {
    for (let attempt = 0; attempt < CLEAR_FAILED_ATTEMPTS; attempt++) {
      const state = yield* readScope(systemctl, unit);
      if (state === undefined) return;
      if (state.activeState === "failed") {
        yield* run(systemctl, ["--user", "reset-failed", unit]);
        return;
      }
      if (state.activeState !== "deactivating") return;
      yield* Effect.sleep(CLEAR_FAILED_INTERVAL);
    }
  });

  // Agents whose commands run in scopes of their own: agent scope to the session slice holding both.
  const sessionSlices = new Map<string, string>();

  const stopSessionSlice = Effect.fn("agentScope.stopSessionSlice")(function* (
    systemctl: string,
    unit: string,
  ) {
    const slice = sessionSlices.get(unit);
    if (slice === undefined) return;
    // Taken while it stops, so a concurrent stop does not repeat it.
    sessionSlices.delete(unit);
    let exitCode: ProcessRunner.ProcessRunOutput["code"] | undefined;
    for (let attempt = 0; attempt < SLICE_STOP_ATTEMPTS; attempt++) {
      if (attempt > 0) yield* Effect.sleep(SLICE_STOP_RETRY_INTERVAL);
      const stopped = yield* run(systemctl, ["--user", "stop", "--no-block", slice]);
      if (stopped._tag === "Some" && stopped.value.code === 0) return;
      exitCode = stopped._tag === "Some" ? stopped.value.code : undefined;
    }
    // Back for a later stop; the next server start stops whatever is left.
    sessionSlices.set(unit, slice);
    yield* Effect.logWarning("Could not stop an exited agent's session slice", {
      unit,
      slice,
      exitCode,
    });
  });

  // A replaced session can still be running: its own exit stops its slice then.
  const forget = (systemctl: string, unit: string) =>
    clearFailed(systemctl, unit).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          if (!sessionSlices.has(unit)) return;
          const state = yield* readScope(systemctl, unit);
          if (state !== undefined && isSettled(state)) yield* stopSessionSlice(systemctl, unit);
        }),
      ),
      Effect.forkIn(layerScope),
      Effect.asVoid,
    );

  const evictOldest = Effect.fn("agentScope.evictOldest")(function* (systemctl: string) {
    const oldest = scopeByThread.entries().next();
    if (oldest.done === true) return;
    const [threadId, tracked] = oldest.value;
    const state = yield* readScope(systemctl, tracked.unit);
    if (scopeByThread.get(threadId) !== tracked) return;
    scopeByThread.delete(threadId);
    const status = state === undefined ? "running" : classifyScope(state);
    if (status === "running" || status === "stopping") {
      scopeByThread.set(threadId, tracked);
      return;
    }
    yield* forget(systemctl, tracked.unit);
  });

  const track = Effect.fn("agentScope.track")(function* (
    systemctl: string,
    threadId: string,
    scope: Pick<TrackedScope, "unit" | "name" | "shared" | "continues" | "capBytes"> | undefined,
  ) {
    const previous = scopeByThread.get(threadId);
    scopeByThread.delete(threadId);
    if (scope !== undefined) {
      scopeByThread.set(threadId, {
        ...scope,
        seenOoms: 0,
        seenKills: 0,
        seenGroupKills: 0,
        peakBytes: undefined,
        killed: undefined,
        diagnosing: Semaphore.makeUnsafe(1),
      });
    }
    if (previous !== undefined) yield* forget(systemctl, previous.unit);
    if (scopeByThread.size > MAX_TRACKED_THREADS) yield* evictOldest(systemctl);
  });

  const diagnose = Effect.fn("agentScope.diagnose")(function* (
    threadId: string,
    tracked: TrackedScope,
  ) {
    if (tracked.killed !== undefined) return tracked.killed;
    const scope = yield* systemd;
    if (scope === undefined) return undefined;
    // A session slice holds the cap the agent shares with its commands.
    const sessionSlice = sessionSlices.get(tracked.unit);
    // Only a counter read by this call counts: one from an earlier turn's end predates this death.
    let capOoms: number | undefined;
    let groupKills: number | undefined;
    for (let attempt = 0; attempt < STOPPING_POLL_ATTEMPTS; attempt++) {
      // Read before the agent, so counters it is then seen running with predate its own kill.
      const before =
        sessionSlice === undefined ? undefined : yield* readScope(scope.systemctl, sessionSlice);
      const state = yield* readScope(scope.systemctl, tracked.unit);
      if (state === undefined) return undefined;
      const status = classifyScope(state);
      // The kernel counts an OOM before it kills, so a dying agent's slice is read after it.
      const memory =
        sessionSlice === undefined
          ? state
          : status === "running"
            ? before
            : yield* readScope(scope.systemctl, sessionSlice);
      capOoms = memory?.capOoms ?? capOoms;
      groupKills = memory?.groupKills ?? groupKills;
      tracked.peakBytes = memory?.peakBytes ?? tracked.peakBytes;
      if (tracked.continues) {
        // Only an OOM at the cap plus a kill (nested cgroups count) since the last turn end is
        // this failure's: an OOM can end without a kill. A scope whose only process died loses
        // its counters, and its peak cannot tell a kill from page cache filled to the cap, so
        // that death keeps its own failure.
        const { capBytes, peakBytes } = tracked;
        if (capBytes === undefined) return undefined;
        if (state.controlGroup === "") yield* forget(scope.systemctl, tracked.unit);
        const newOom = state.capOoms !== undefined && state.capOoms > tracked.seenOoms;
        const newKill = state.oomKills !== undefined && state.oomKills > tracked.seenKills;
        tracked.seenOoms = state.capOoms ?? tracked.seenOoms;
        tracked.seenKills = state.oomKills ?? tracked.seenKills;
        if (!newOom || !newKill) return undefined;
        const killed = {
          scope: tracked.name,
          capBytes,
          peakBytes,
        } satisfies AgentScopeMemoryKill;
        yield* Effect.logWarning("Shared agent scope killed a process at its memory cap", {
          threadId,
          unit: tracked.unit,
          ...killed,
        });
        return killed;
      }
      if (status === "running") {
        // A command that ran out of memory at the shared cap took only itself down.
        tracked.seenOoms = capOoms ?? tracked.seenOoms;
        tracked.seenGroupKills = groupKills ?? tracked.seenGroupKills;
        return undefined;
      }
      if (status === "stopping") {
        yield* Effect.sleep(STOPPING_POLL_INTERVAL);
        continue;
      }
      if (status === "gone") {
        yield* forget(scope.systemctl, tracked.unit);
        return undefined;
      }
      const { capBytes, peakBytes } = tracked;
      const atCap =
        capBytes !== undefined &&
        (sessionSlice !== undefined
          ? // The slice also counts its commands' kills and cannot say which kill was at the cap:
            // only a turn whose one kill was the agent's own blames it.
            capOoms !== undefined &&
            capOoms > tracked.seenOoms &&
            groupKills !== undefined &&
            groupKills - tracked.seenGroupKills === 1
          : // A counter read before the cgroup went is proof either way; a peak only stands in for it.
            capOoms === undefined
            ? peakBytes !== undefined && peakBytes >= capBytes * CAP_HIT_RATIO
            : capOoms > tracked.seenOoms);
      const killed = {
        scope: tracked.name,
        capBytes: atCap ? capBytes : undefined,
        peakBytes,
      } satisfies AgentScopeMemoryKill;
      tracked.killed = killed;
      yield* forget(scope.systemctl, tracked.unit);
      yield* Effect.logWarning("Agent scope was killed: out of memory", {
        threadId,
        unit: tracked.unit,
        ...killed,
      });
      return killed;
    }
    return undefined;
  });

  const memoryKill: AgentScopeShape["memoryKill"] = Effect.fn("agentScope.memoryKill")(
    function* (threadId) {
      const tracked = scopeByThread.get(threadId);
      if (tracked === undefined) return undefined;
      return yield* tracked.diagnosing.withPermits(1)(diagnose(threadId, tracked));
    },
  );

  const commandMemoryKill: AgentScopeShape["commandMemoryKill"] = Effect.fn(
    "AgentScope.commandMemoryKill",
  )(function* (unit) {
    if (!unit.startsWith("t3code-command-") || !unit.endsWith(".scope")) return undefined;
    const scope = yield* systemd;
    if (scope === undefined) return undefined;
    const state = yield* readScope(scope.systemctl, unit);
    if (state === undefined || state.controlGroup === "" || (state.oomKills ?? 0) === 0) {
      return undefined;
    }
    const capBytes = parseBytes(yield* readCgroupFile(state.controlGroup, "memory.max"));
    const peakBytes =
      parseBytes(yield* readCgroupFile(state.controlGroup, "memory.peak")) ?? state.peakBytes;
    return {
      scope: "command",
      capBytes: capBytes !== undefined && (state.capOoms ?? 0) > 0 ? capBytes : undefined,
      peakBytes,
    } satisfies AgentScopeMemoryKill;
  });

  const stop = Effect.fn("AgentScope.stop")(function* (unit: string) {
    if (!unit.startsWith("t3code-") || !unit.endsWith(".scope")) return;
    const scope = yield* systemd;
    if (scope === undefined) return;
    const state = yield* readScope(scope.systemctl, unit);
    // Nothing to diagnose without systemd's answer, but the agent's commands must still go.
    if (state === undefined) return yield* stopSessionSlice(scope.systemctl, unit);
    // The kernel counts OOM kills before signaling the victim. Let OOMPolicy
    // record the result before a manual stop can overwrite it; an unreadable
    // counter cannot rule out that race. Older managers need us to stop it.
    const outOfMemory =
      state.result === "oom-kill" ||
      (!isSettled(state) &&
        scope.supportsOomPolicy &&
        (state.oomKills === undefined || state.oomKills > 0));
    // The agent's commands outlive it in their own scopes, so its slice goes even once it is gone:
    // after the diagnosis of an OOM kill has read the counters the slice holds.
    if (sessionSlices.has(unit)) {
      const thread = [...scopeByThread].find(([, tracked]) => tracked.unit === unit);
      if (outOfMemory && thread !== undefined) yield* memoryKill(thread[0]);
      return yield* stopSessionSlice(scope.systemctl, unit);
    }
    if (outOfMemory) return;
    if (
      state.loadState !== "loaded" ||
      state.activeState !== "active" ||
      state.populated === false
    ) {
      return;
    }
    const stopped = yield* run(scope.systemctl, ["--user", "stop", "--no-block", unit]);
    if (stopped._tag === "None" || stopped.value.code !== 0) {
      yield* Effect.logWarning("Could not stop an exited agent's scope", {
        unit,
        exitCode: stopped._tag === "Some" ? stopped.value.code : undefined,
      });
    }
  });

  const stopCommand = Effect.fn("AgentScope.stopCommand")(function* (unit: string) {
    if (!unit.startsWith("t3code-command-") || !unit.endsWith(".scope")) return false;
    if (!hostEnvironment.XDG_RUNTIME_DIR) return false;
    // Persisted command scopes remain ours even when the launch-capability probe fails.
    const systemctl = yield* resolve("systemctl", hostEnvironment);
    if (systemctl === null) return false;
    // A failed scope has stopped like an inactive one; reset-failed releases its name.
    const isEmpty = Effect.fn("AgentScope.stopCommand.isEmpty")(function* (
      state: ScopeState | undefined,
    ) {
      if (state === undefined) return false;
      // An existing cgroup whose events cannot be read may still hold the command's processes.
      if (state.populated !== false && state.controlGroup !== "") return false;
      if (state.activeState === "failed") {
        yield* clearFailed(systemctl, unit);
        return true;
      }
      return (
        state.loadState === "not-found" ||
        state.activeState === "inactive" ||
        state.populated === false
      );
    });
    const before = yield* readScope(systemctl, unit);
    if (yield* isEmpty(before)) return true;
    if (before === undefined || before.loadState !== "loaded") return false;
    const stopped = yield* run(systemctl, ["--user", "stop", "--no-block", unit]);
    if (stopped._tag === "None" || stopped.value.code !== 0) return false;
    return yield* isEmpty(yield* readScope(systemctl, unit));
  });

  const cpuSeconds: AgentScopeShape["cpuSeconds"] = Effect.fn("AgentScope.cpuSeconds")(
    function* (unit) {
      if (!unit.startsWith("t3code-command-") || !unit.endsWith(".scope")) return undefined;
      const systemctl = yield* resolve("systemctl", hostEnvironment);
      if (systemctl === null) return undefined;
      const state = yield* readScope(systemctl, unit);
      if (state === undefined || state.controlGroup === "") return undefined;
      const usage = parseCgroupCounter(
        yield* readCgroupFile(state.controlGroup, "cpu.stat"),
        "usage_usec",
      );
      return usage === undefined ? undefined : usage / 1_000_000;
    },
  );

  const kill: AgentScopeShape["kill"] = Effect.fn("AgentScope.kill")(function* (threadId) {
    const tracked = scopeByThread.get(threadId);
    if (tracked === undefined || tracked.shared) return false;
    const scope = yield* systemd;
    if (scope === undefined) return false;
    // A session slice also holds the agent's commands.
    const target = sessionSlices.get(tracked.unit) ?? tracked.unit;
    const shown = yield* run(scope.systemctl, [
      "--user",
      "show",
      target,
      "--property=ActiveState,ControlGroup",
    ]);
    if (shown._tag === "None" || shown.value.code !== 0) return false;
    const values = parseKeyValues(shown.value.stdout);
    if (values.get("ActiveState") !== "active") return false;
    const controlGroup = values.get("ControlGroup") ?? "";
    // cgroup.kill (Linux 5.14+) kills the whole tree at once; systemd's kill is the fallback.
    const killedByCgroup =
      controlGroup.length > 0 &&
      (yield* fileSystem
        .writeFileString(path.join("/sys/fs/cgroup", controlGroup, "cgroup.kill"), "1")
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ));
    if (killedByCgroup) return true;
    const killed = yield* run(scope.systemctl, ["--user", "kill", "--signal=SIGKILL", target]);
    return killed._tag === "Some" && killed.value.code === 0;
  });

  const clear: AgentScopeShape["clear"] = Effect.fn("agentScope.clear")(function* (threadId) {
    if (!scopeByThread.has(threadId)) return;
    const scope = yield* systemd;
    if (scope !== undefined) yield* track(scope.systemctl, threadId, undefined);
  });

  const commandShellsDir = path.join(stateDir, "agent-shells");

  // The stand-in reads its shell from the environment, so one file per name serves every session.
  const writeCommandShell = Effect.fn("agentScope.writeCommandShell")(function* (
    name: CommandShellName,
    tools: {
      readonly systemdRun: string;
      readonly systemctl: string;
      readonly runtimeDir: string;
      readonly literalArgs: boolean;
    },
  ) {
    const file = path.join(commandShellsDir, name);
    const content = commandShellScript({
      name,
      sh: anchored(shell),
      systemdRun: anchored(tools.systemdRun),
      systemctl: anchored(tools.systemctl),
      runtimeDir: tools.runtimeDir,
      literalArgs: tools.literalArgs,
    });
    const current = yield* fileSystem
      .readFileString(file)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (current === content) return file;
    yield* fileSystem.makeDirectory(commandShellsDir, { recursive: true, mode: 0o700 });
    // A rename swaps the whole file in, so a running session never reads half of one.
    const temp = `${file}.${NodeCrypto.randomUUID().slice(0, 8)}`;
    yield* fileSystem.writeFileString(temp, content, { mode: 0o700 }).pipe(
      Effect.andThen(fileSystem.rename(temp, file)),
      Effect.tapError(() => fileSystem.remove(temp).pipe(Effect.ignore)),
    );
    return file;
  });

  /**
   * Gives each command the agent runs a scope of its own beside the agent, in a session slice
   * that holds the cap they share. A command that runs out of memory then takes only itself and
   * what it started down. Without it, commands stay in the agent's scope under the same cap.
   */
  const isolateCommands = Effect.fn("agentScope.isolateCommands")(function* (input: {
    readonly id: string;
    readonly shells: ReadonlyArray<string>;
    readonly env: NodeJS.ProcessEnv;
    readonly cwd: string | undefined;
    readonly capBytes: number | undefined;
    readonly tools: {
      readonly systemdRun: string;
      readonly systemctl: string;
      readonly busctl: string | undefined;
      readonly runtimeDir: string;
      readonly literalArgs: boolean;
    };
  }) {
    const unavailable = (reason: string, detail?: string) =>
      Effect.logWarning("Agent commands share the agent's memory scope", { reason, detail }).pipe(
        Effect.as(undefined),
      );
    const { busctl } = input.tools;
    if (busctl === undefined) return yield* unavailable("busctl not found");
    // A server started by an agent's command inherits that agent's stand-in: use the shell under it.
    const inherited = input.env[COMMAND_SHELL_ENV.shell];
    let realShell: string | undefined;
    for (const candidate of inherited ? [inherited, ...input.shells] : input.shells) {
      const resolved = yield* resolve(candidate, input.env, input.cwd);
      if (resolved !== null) {
        realShell = anchored(resolved);
        break;
      }
    }
    if (realShell === undefined) return yield* unavailable("no bash or zsh found");
    const name: CommandShellName = path.basename(realShell).includes("zsh") ? "zsh" : "bash";
    const standIn = yield* writeCommandShell(name, input.tools).pipe(
      Effect.map((file) => ({ file })),
      Effect.catch((error) => unavailable("could not write the command shell", error.message)),
    );
    if (standIn === undefined) return undefined;
    const slice = `${ownedSlice.slice(0, -".slice".length)}-${input.id}.slice`;
    // Without swap off, a leak would page out past its cap instead of being killed.
    const properties =
      input.capBytes === undefined
        ? ["0"]
        : ["2", "MemoryMax", "t", String(input.capBytes), "MemorySwapMax", "t", "0"];
    const started = yield* run(busctl, [
      "--user",
      "call",
      "org.freedesktop.systemd1",
      "/org/freedesktop/systemd1",
      "org.freedesktop.systemd1.Manager",
      "StartTransientUnit",
      "ssa(sv)a(sa(sv))",
      slice,
      "fail",
      ...properties,
      "0",
    ]);
    if (started._tag === "None" || started.value.code !== 0) {
      return yield* unavailable(
        "systemd could not create a session slice",
        started._tag === "Some" ? started.value.stderr.trim() : undefined,
      );
    }
    const commandShell: AgentScopeCommandShell = {
      path: standIn.file,
      env: {
        [COMMAND_SHELL_ENV.shell]: realShell,
        [COMMAND_SHELL_ENV.slice]: slice,
        ...(input.capBytes === undefined
          ? {}
          : { [COMMAND_SHELL_ENV.cap]: formatGiB(input.capBytes) }),
      },
    };
    return { slice, commandShell };
  });

  return {
    wrap: Effect.fn("AgentScope.wrap")(function* ({
      command,
      args,
      name,
      threadId,
      env,
      cwd,
      survivesRestart,
      shared,
      memoryCap,
      innerLoop,
      commandShells,
    }) {
      const resolved = yield* resolve(command, env ?? hostEnvironment, cwd);
      if (resolved === null) return { command, args };
      const scope = yield* systemd;
      if (scope === undefined) return agentScopeCommand({ command: resolved, args, shell });
      // systemd can stop creating scopes after startup, e.g. once XDG_RUNTIME_DIR fills up.
      const checked = yield* probe(
        scope.systemdRun,
        scope.supportsOomPolicy ? OOM_PROBE_OPTIONS : SCOPE_OPTIONS,
      );
      if (!probeSucceeded(checked)) {
        yield* Effect.logWarning("Launching an agent without a scope: systemd cannot create one", {
          exitCode: checked._tag === "Some" ? checked.value.code : undefined,
          stderr: checked._tag === "Some" ? checked.value.stderr.trim() : undefined,
        });
        if (threadId !== undefined) yield* track(scope.systemctl, threadId, undefined);
        return agentScopeCommand({ command: resolved, args });
      }
      yield* scope.applyMemoryLimits;
      const id = NodeCrypto.randomUUID().slice(0, 8);
      const unit = `t3code-${name}-${id}.scope`;
      const continuing = shared === true && scope.supportsOomPolicy;
      const owned = threadId !== undefined && !continuing;
      const cap = memoryCap ?? "agent";
      const capBytes =
        cap !== "none" && scope.capsScopes ? scopeMemoryMax(cap, NodeOS.totalmem()) : undefined;
      // A command scope stops at OOM only as a unit, which needs OOMPolicy.
      const isolated =
        commandShells !== undefined && owned && survivesRestart !== true && scope.supportsOomPolicy
          ? yield* isolateCommands({
              id,
              shells: commandShells,
              env: env ?? hostEnvironment,
              cwd,
              capBytes,
              tools: scope,
            })
          : undefined;
      if (isolated !== undefined) sessionSlices.set(unit, isolated.slice);
      // The session slice holds the cap, so the agent scope inside it needs none of its own.
      const scopeCapBytes = isolated === undefined ? capBytes : undefined;
      // A continuing shared scope is tracked only to report kills at its own cap.
      if (threadId !== undefined) {
        yield* track(
          scope.systemctl,
          threadId,
          owned || capBytes !== undefined
            ? { unit, name, shared: shared === true, continues: continuing, capBytes }
            : undefined,
        );
      }
      // A command's own runner records its exit, so only the process over the cap dies;
      // an agent scope dies as one unit so no half-killed session keeps running.
      const oomPolicy = continuing || cap === "command" ? "continue" : "kill";
      const systemdScope: AgentSystemdScope = {
        systemdRun: scope.systemdRun,
        runtimeDir: scope.runtimeDir,
        slice: isolated?.slice ?? (survivesRestart === true ? AGENT_SLICE : ownedSlice),
        unit,
        // Without an owning thread nothing reads the result, so let systemd
        // unload the unit even when it fails.
        options: [
          // The journal would otherwise describe the scope with its command line, prompts included.
          `--description=T3.CodeShip ${name}`,
          ...(scope.literalArgs ? [LITERAL_ARGS] : []),
          ...SCOPE_OPTIONS,
          ...(innerLoop
            ? [
                `--property=CPUWeight=${CHECK_CPU_WEIGHTS.innerLoop}`,
                // Only throttle this test command near its own hard limit. Leave the shared agents slice unthrottled.
                ...(capBytes === undefined || capBytes <= GiB
                  ? []
                  : [`--property=MemoryHigh=${capBytes - GiB}`]),
              ]
            : []),
          ...(scope.supportsOomPolicy ? [`--property=OOMPolicy=${oomPolicy}`] : []),
          // Without swap off, a leak would page out past its cap instead of being killed.
          ...(scopeCapBytes === undefined
            ? []
            : [`--property=MemoryMax=${scopeCapBytes}`, "--property=MemorySwapMax=0"]),
          // A tracked shared scope stays loaded, so its peak outlives a kill that empties it.
          ...(owned || (threadId !== undefined && capBytes !== undefined) ? [] : ["--collect"]),
        ],
      };
      // systemd-run does not search the caller's cwd.
      const executable = anchored(resolved);
      return {
        ...agentScopeCommand({ command: executable, args, scope: systemdScope, shell }),
        unit,
        ...(isolated === undefined ? {} : { commandShell: isolated.commandShell }),
      };
    }),
    memoryKill,
    commandMemoryKill,
    stop,
    stopCommand,
    cpuSeconds,
    kill,
    clear,
  } satisfies AgentScopeShape;
});

export const layer = Layer.effect(AgentScope, make).pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provideMerge(ProviderProcesses.layer),
);
