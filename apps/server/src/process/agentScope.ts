// @effect-diagnostics nodeBuiltinImport:off -- unit names and RAM size come from the host.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import {
  AgentScope,
  agentScopeCommand,
  type AgentScopeMemoryCap,
  type AgentScopeMemoryKill,
  type AgentScopeShape,
  type AgentSystemdScope,
} from "@t3tools/shared/AgentScope";
import { CHECK_CPU_WEIGHTS } from "@t3tools/shared/machineCheckPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";

const AGENT_SLICE = "app-t3code-agents.slice";
// Owns every agent slice and competes with the server's unit or scope under app.slice.
const AGENTS_PARENT_SLICE = "app-t3code.slice";
const DEFAULT_AGENTS_PARENT_CPU_WEIGHT = 10;
const MIN_CPU_WEIGHT = 1;
const MAX_CPU_WEIGHT = 10_000;
// Low weights yield CPU and disk to the server under contention, where the user manager
// has those controllers: current systemd delegates cpu, rarely io. TasksMax keeps agents
// below logind's 33% per-user task limit, leaving forks for the server.
const AGENTS_PARENT_BASE_PROPERTIES = ["IOWeight=10", "TasksMax=25%"];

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
// (under 2 GB). A session's own Bash builds and landing checks run in its scope too.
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
  readonly populated: boolean | undefined;
  /** Empty once systemd released the unit's cgroup. */
  readonly controlGroup: string;
}

/** Pipes can close before systemd records oom-kill; stopping, empty or OOM-counted scopes remain pending. */
export function classifyScope(state: ScopeState): "oom-killed" | "gone" | "running" | "stopping" {
  if (state.result === "oom-kill") return "oom-killed";
  if (
    state.loadState !== "loaded" ||
    state.activeState === "inactive" ||
    state.activeState === "failed"
  ) {
    return "gone";
  }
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

/**
 * The server's cgroup when its unit sits directly in app.slice, beside the agents' parent slice.
 * The path starts at app.slice when the user manager is the root of its own cgroup namespace.
 */
function directAppSliceGroup(procSelfCgroup: string): string | undefined {
  const group = /^0::((?:\/(?:.+\/)?user@\d+\.service)?\/app\.slice\/[^/\s]+)$/m.exec(
    procSelfCgroup,
  )?.[1];
  return group?.endsWith(".slice") === true ? undefined : group;
}

function parseCpuWeight(text: string): number | undefined {
  const weight = /^\d+$/.test(text.trim()) ? Number(text) : 0;
  return weight >= MIN_CPU_WEIGHT && weight <= MAX_CPU_WEIGHT ? weight : undefined;
}

/** The weight to write, if any. The slice is shared by every server of the user, so none lowers it. */
function parentCpuWeightToSet(
  shown: Option.Option<ProcessRunner.ProcessRunOutput>,
  wanted: number | undefined,
): number | undefined {
  if (shown._tag === "None" || shown.value.code !== 0) return undefined;
  const configured = parseKeyValues(shown.value.stdout).get("CPUWeight") ?? "";
  if (configured === "[not set]") return wanted ?? DEFAULT_AGENTS_PARENT_CPU_WEIGHT;
  // An unreadable weight may be a higher one, and `idle` is a policy no server sets.
  const existing = parseCpuWeight(configured);
  if (existing === undefined || wanted === undefined) return undefined;
  return wanted > existing ? wanted : undefined;
}

/**
 * How long systemd gives a scope's processes to stop before it kills what is left. Its default
 * 90 s would outlast our leftover-agent wait.
 */
export const SCOPE_STOP_TIMEOUT = Duration.seconds(10);
// Delegation lets rootless containers (Podman, kind) manage their own cgroups.
const SCOPE_OPTIONS = [
  `--property=TimeoutStopSec=${Duration.toSeconds(SCOPE_STOP_TIMEOUT)}s`,
  "--property=Delegate=yes",
];
const STOPPING_POLL_INTERVAL = "100 millis";
const STOPPING_POLL_ATTEMPTS = 20;
const CLEAR_FAILED_INTERVAL = "1 second";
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
    if (parseCgroupCounter(events, "populated") === 0) return;
    yield* Effect.logWarning("Stopping agents left by a previous server", { slice: ownedSlice });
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
      yield* stopLeftoverAgents(systemctl);
      // Scopes take OOMPolicy from systemd 253; older managers still get scopes.
      const supportsOomPolicy = probeSucceeded(yield* probe(systemdRun, OOM_PROBE_OPTIONS));
      if (!supportsOomPolicy && !probeSucceeded(yield* probe(systemdRun, SCOPE_OPTIONS))) {
        yield* Effect.logInfo("Agent scopes are off: no systemd user manager");
        return undefined;
      }
      // Every launch retries a refused limit, so a lasting refusal warns once per slice and
      // reason until a write to that slice works again.
      const warnedRefusals = new Map<string, string | undefined>();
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
        if (result._tag === "Some" && result.value.code === 0) {
          warnedRefusals.delete(slice);
          return true;
        }
        const stderr = result._tag === "Some" ? result.value.stderr.trim() : undefined;
        if (warnedRefusals.has(slice) && warnedRefusals.get(slice) === stderr) return false;
        warnedRefusals.set(slice, stderr);
        yield* Effect.logWarning("Could not set resource limits on an agents slice", {
          slice,
          properties,
          stderr,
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
      const serverGroup = directAppSliceGroup(
        yield* fileSystem.readFileString("/proc/self/cgroup").pipe(Effect.orElseSucceed(() => "")),
      );
      const serverWeight =
        serverGroup === undefined
          ? undefined
          : parseCpuWeight(yield* readCgroupFile(serverGroup, "cpu.weight"));
      const wantedWeight =
        serverWeight === undefined
          ? undefined
          : Math.max(DEFAULT_AGENTS_PARENT_CPU_WEIGHT, Math.floor(serverWeight / 10));
      const readParentWeightToSet = run(systemctl, [
        "--user",
        "show",
        AGENTS_PARENT_SLICE,
        "--property=CPUWeight",
      ]).pipe(Effect.map((shown) => parentCpuWeightToSet(shown, wantedWeight)));
      const parentWeight = yield* readParentWeightToSet;
      const parentApplied = yield* setProperties(AGENTS_PARENT_SLICE, [
        ...(parentWeight === undefined ? [] : [`CPUWeight=${parentWeight}`]),
        ...AGENTS_PARENT_BASE_PROPERTIES,
      ]);
      // Servers that start or launch together can each read the shared slice before the other
      // writes it, leaving the lower weight, and a start can fail to read it, so every launch
      // decides again. The cgroup's live weight cannot decide this: StartupCPUWeight replaces it
      // while systemd starts up.
      const applyParentCpuWeight = Effect.gen(function* () {
        const weight = yield* readParentWeightToSet;
        if (weight === undefined) return;
        yield* setProperties(AGENTS_PARENT_SLICE, [`CPUWeight=${weight}`]);
      });
      yield* Effect.logInfo("Agent scopes are on", {
        slice: AGENT_SLICE,
        parentCpuWeight:
          parentWeight === undefined ? "preserved" : parentApplied ? parentWeight : "not applied",
        memoryPolicy: memoryPolicy === "host-managed" ? "host-managed" : "automatic",
        ...(memoryPolicy === "host-managed"
          ? {}
          : {
              max: agentSliceMemoryMax(NodeOS.totalmem()),
              agentScopeMax: scopeMemoryMax("agent", NodeOS.totalmem()),
              commandScopeMax: scopeMemoryMax("command", NodeOS.totalmem()),
            }),
        oomPolicy: supportsOomPolicy,
      });
      return {
        systemdRun,
        systemctl,
        runtimeDir,
        supportsOomPolicy,
        applyMemoryLimits,
        applyParentCpuWeight,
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
    /** A shared scope's counters at the last turn end, so each turn claims only its own kill. */
    seenOoms: number;
    seenKills: number;
    peakBytes: number | undefined;
    killed: AgentScopeMemoryKill | undefined;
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

  const forget = (systemctl: string, unit: string) =>
    clearFailed(systemctl, unit).pipe(Effect.forkIn(layerScope), Effect.asVoid);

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
        peakBytes: undefined,
        killed: undefined,
      });
    }
    if (previous !== undefined) yield* forget(systemctl, previous.unit);
    if (scopeByThread.size > MAX_TRACKED_THREADS) yield* evictOldest(systemctl);
  });

  const memoryKill: AgentScopeShape["memoryKill"] = Effect.fn("agentScope.memoryKill")(
    function* (threadId) {
      const tracked = scopeByThread.get(threadId);
      if (tracked === undefined) return undefined;
      if (tracked.killed !== undefined) return tracked.killed;
      const scope = yield* systemd;
      if (scope === undefined) return undefined;
      // Only a counter read by this call counts: one from an earlier turn's end predates this death.
      let capOoms: number | undefined;
      for (let attempt = 0; attempt < STOPPING_POLL_ATTEMPTS; attempt++) {
        const state = yield* readScope(scope.systemctl, tracked.unit);
        if (state === undefined) return undefined;
        capOoms = state.capOoms ?? capOoms;
        tracked.peakBytes = state.peakBytes ?? tracked.peakBytes;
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
        const status = classifyScope(state);
        if (status === "running") return undefined;
        if (status === "stopping") {
          yield* Effect.sleep(STOPPING_POLL_INTERVAL);
          continue;
        }
        yield* forget(scope.systemctl, tracked.unit);
        if (status === "gone") return undefined;
        const { capBytes, peakBytes } = tracked;
        // A counter read before the cgroup went is proof either way; a peak only stands in for it.
        const atCap =
          capBytes !== undefined &&
          (capOoms === undefined
            ? peakBytes !== undefined && peakBytes >= capBytes * CAP_HIT_RATIO
            : capOoms > 0);
        const killed = {
          scope: tracked.name,
          capBytes: atCap ? capBytes : undefined,
          peakBytes,
        } satisfies AgentScopeMemoryKill;
        yield* Effect.logWarning("Agent scope was killed: out of memory", {
          threadId,
          unit: tracked.unit,
          ...killed,
        });
        tracked.killed = killed;
        return killed;
      }
      return undefined;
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
    if (
      state === undefined ||
      state.loadState !== "loaded" ||
      state.activeState !== "active" ||
      state.result === "oom-kill" ||
      state.populated === false
    )
      return;
    // The kernel counts OOM kills before signaling the victim. Let OOMPolicy
    // record the result before a manual stop can overwrite it; an unreadable
    // counter cannot rule out that race. Older managers need us to stop it.
    if (scope.supportsOomPolicy && (state.oomKills === undefined || state.oomKills > 0)) return;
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
    const emptied = Effect.fn("AgentScope.stopCommand.emptied")(function* (
      state: ScopeState | undefined,
    ) {
      if (state === undefined) return false;
      // An existing cgroup whose events cannot be read may still hold the command's processes.
      if (state.populated !== false && state.controlGroup !== "") return false;
      if (state.activeState === "failed") {
        yield* clearFailed(systemctl, unit);
        return state.result === "timeout" ? ("killed" as const) : true;
      }
      return (
        state.loadState === "not-found" ||
        state.activeState === "inactive" ||
        state.populated === false
      );
    });
    const before = yield* readScope(systemctl, unit);
    const already = yield* emptied(before);
    if (already !== false) return already;
    if (before === undefined || before.loadState !== "loaded") return false;
    const stopped = yield* run(systemctl, ["--user", "stop", "--no-block", unit]);
    if (stopped._tag === "None" || stopped.value.code !== 0) return false;
    return yield* emptied(yield* readScope(systemctl, unit));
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
    const shown = yield* run(scope.systemctl, [
      "--user",
      "show",
      tracked.unit,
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
    const killed = yield* run(scope.systemctl, [
      "--user",
      "kill",
      "--signal=SIGKILL",
      tracked.unit,
    ]);
    return killed._tag === "Some" && killed.value.code === 0;
  });

  const clear: AgentScopeShape["clear"] = Effect.fn("agentScope.clear")(function* (threadId) {
    if (!scopeByThread.has(threadId)) return;
    const scope = yield* systemd;
    if (scope !== undefined) yield* track(scope.systemctl, threadId, undefined);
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
      yield* scope.applyParentCpuWeight;
      const unit = `t3code-${name}-${NodeCrypto.randomUUID().slice(0, 8)}.scope`;
      const continuing = shared === true && scope.supportsOomPolicy;
      const owned = threadId !== undefined && !continuing;
      const cap = memoryCap ?? "agent";
      const capBytes =
        cap !== "none" && scope.capsScopes ? scopeMemoryMax(cap, NodeOS.totalmem()) : undefined;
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
        slice: survivesRestart === true ? AGENT_SLICE : ownedSlice,
        unit,
        // Without an owning thread nothing reads the result, so let systemd
        // unload the unit even when it fails.
        options: [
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
          ...(capBytes === undefined
            ? []
            : [`--property=MemoryMax=${capBytes}`, "--property=MemorySwapMax=0"]),
          // A tracked shared scope stays loaded, so its peak outlives a kill that empties it.
          ...(owned || (threadId !== undefined && capBytes !== undefined) ? [] : ["--collect"]),
        ],
      };
      // systemd-run does not search the caller's cwd, so anchor a relative path to it. Keep ".."
      // as spelled: collapsing it would skip a symlinked parent directory.
      const executable = path.isAbsolute(resolved)
        ? resolved
        : `${process.cwd()}${path.sep}${resolved}`;
      return {
        ...agentScopeCommand({ command: executable, args, scope: systemdScope, shell }),
        unit,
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
