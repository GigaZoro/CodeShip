// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - /proc and cgroup files are read synchronously in microseconds, and the stall watcher is a thread.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";

export interface ProbeRoots {
  readonly proc: string;
  readonly cgroup: string;
}

export const HOST_PROBE_ROOTS: ProbeRoots = { proc: "/proc", cgroup: "/sys/fs/cgroup" };

const read = (file: string): string | undefined => {
  try {
    return NodeFS.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

/** `key value` lines (cgroup stat files) or `Key: value kB` lines (/proc/meminfo, in bytes). */
function parseCounters(text: string | undefined): Record<string, number> {
  const counters: Record<string, number> = {};
  for (const line of (text ?? "").split("\n")) {
    const match = /^([\w()]+):?\s+(\d+)( kB)?$/.exec(line);
    if (match !== null) counters[match[1]!] = Number(match[2]) * (match[3] ? 1024 : 1);
  }
  return counters;
}

const pressure = (text: string | undefined) => {
  const totals: Record<string, number> = {};
  for (const [, kind, avg10] of (text ?? "").matchAll(/^(some|full) avg10=([\d.]+)/gm)) {
    totals[kind!] = Number(avg10);
  }
  return Object.keys(totals).length === 0 ? undefined : totals;
};

/**
 * Anonymous memory is what a process really holds. `memory.current` and `memory.peak` also
 * count page cache and reclaimable slab, which read as a leak that is not there.
 */
export interface MemoryEvidence {
  readonly capturedAt: string;
  readonly anonBytes: number | null;
  readonly fileBytes: number | null;
  readonly slabBytes: number | null;
  readonly memAvailableBytes: number | null;
}

type Read = (file: string) => string | undefined;

/** Without `/proc` only the available memory is known, which Node reads without opening a file. */
export function readHostMemory(
  roots: ProbeRoots | undefined,
  from: Read = read,
  availableBytes: number | null = process.availableMemory(),
) {
  const host = roots === undefined ? {} : parseCounters(from(NodePath.join(roots.proc, "meminfo")));
  return {
    memAvailableBytes: roots === undefined ? availableBytes : (host.MemAvailable ?? null),
    anonPagesBytes: host.AnonPages ?? null,
    cachedBytes: host.Cached ?? null,
    sReclaimableBytes: host.SReclaimable ?? null,
  };
}

export function readGroup(directory: string, from: Read = read) {
  const stat = parseCounters(from(NodePath.join(directory, "memory.stat")));
  const events = parseCounters(from(NodePath.join(directory, "memory.events")));
  const peakText = from(NodePath.join(directory, "memory.peak"))?.trim();
  const peakValue = peakText === undefined || peakText === "" ? NaN : Number(peakText);
  const descendants = parseCounters(from(NodePath.join(directory, "cgroup.stat")));
  return {
    anonBytes: stat.anon ?? null,
    fileBytes: stat.file ?? null,
    slabBytes: stat.slab_reclaimable ?? null,
    peakBytes: Number.isFinite(peakValue) ? peakValue : null,
    oomEvents: events.oom ?? null,
    oomKills: events.oom_kill ?? null,
    memoryHighEvents: events.high ?? null,
    memoryMaxEvents: events.max ?? null,
    pressure: pressure(from(NodePath.join(directory, "memory.pressure"))),
    dyingDescendants: descendants.nr_dying_descendants,
  };
}

export type GroupReading = ReturnType<typeof readGroup>;

/** The server's own cgroup, and the slice that holds every agent and command scope. */
export function findCgroups(roots: ProbeRoots | undefined) {
  const none = { server: undefined, scopes: undefined, isService: false };
  if (roots === undefined) return none;
  const match = /^0::(\/.*)$/m.exec(read(NodePath.join(roots.proc, "self", "cgroup")) ?? "");
  if (match === null) return none;
  const server = match[1]!;
  const appSlice = /^.*\/app\.slice(?=\/|$)/.exec(server)?.[0];
  return {
    server: NodePath.join(roots.cgroup, server),
    scopes:
      appSlice === undefined
        ? undefined
        : NodePath.join(roots.cgroup, appSlice, "app-t3code.slice"),
    isService: server.endsWith(".service"),
  };
}

export function readOomKills(directory: string, from: Read = read): number | null {
  const events = parseCounters(from(NodePath.join(directory, "memory.events")));
  return events.oom_kill ?? null;
}

export function buildMemoryEvidence(
  host: ReturnType<typeof readHostMemory>,
  reading: ReturnType<typeof readGroup> | undefined,
  capturedAt: string,
): MemoryEvidence {
  const split =
    reading !== undefined && reading.anonBytes !== null
      ? reading
      : {
          anonBytes: host.anonPagesBytes,
          fileBytes: host.cachedBytes,
          slabBytes: host.sReclaimableBytes,
        };
  return {
    capturedAt,
    anonBytes: split.anonBytes,
    fileBytes: split.fileBytes,
    slabBytes: split.slabBytes,
    memAvailableBytes: host.memAvailableBytes,
  };
}

/** The split for an incident: the server's cgroup where there is one, else the whole host. */
export function readEvidence(
  roots: ProbeRoots | undefined,
  group: string | undefined,
  capturedAt: string,
  from?: Read,
  availableBytes?: number | null,
): MemoryEvidence {
  const host = readHostMemory(roots, from, availableBytes);
  const reading = group === undefined ? undefined : readGroup(group, from);
  return buildMemoryEvidence(host, reading, capturedAt);
}

/**
 * Every CodeShip scope under the slice. Another server's own agent slice is skipped, so a dev
 * instance's scopes are not recorded here.
 */
export function listScopes(slice: string, ownedSlice: string): string[] {
  const scopes: string[] = [];
  const walk = (directory: string, depth: number) => {
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const path = NodePath.join(directory, entry.name);
      if (entry.name.startsWith("t3code-") && entry.name.endsWith(".scope")) scopes.push(path);
      else if (
        depth < 3 &&
        entry.name.endsWith(".slice") &&
        (!/^app-t3code-agents-[0-9a-f]{12}\.slice$/.test(entry.name) || entry.name === ownedSlice)
      ) {
        walk(path, depth + 1);
      }
    }
  };
  walk(slice, 0);
  return scopes;
}

/** `t3code-command-1a2b3c4d.scope` is a `command` scope. */
export const scopeKind = (unit: string) =>
  unit.replace(/^t3code-/, "").replace(/(-[0-9a-f]{8})?\.scope$/, "");

export interface CgroupMember {
  readonly pid: number;
  readonly comm: string;
  readonly parentPid: number;
}

export function listMembers(roots: ProbeRoots, group: string): CgroupMember[] {
  const members: CgroupMember[] = [];
  for (const line of (read(NodePath.join(group, "cgroup.procs")) ?? "").split("\n")) {
    const pid = Number(line);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const stat = read(NodePath.join(roots.proc, String(pid), "stat"));
    // The command name is in parentheses and may itself hold spaces or parentheses.
    const match = /^\d+ \((.*)\) \S (\d+) /s.exec(stat ?? "");
    if (match !== null) members.push({ pid, comm: match[1]!, parentPid: Number(match[2]) });
  }
  return members;
}

export function readBootId(roots: ProbeRoots | undefined): string | undefined {
  if (roots === undefined) return undefined;
  return read(NodePath.join(roots.proc, "sys", "kernel", "random", "boot_id"))?.trim();
}

/** What {@link readEvidence} reads, for a thread to collect while the main one is blocked. */
export const evidenceFiles = (roots: ProbeRoots | undefined, group: string | undefined) => [
  ...(roots === undefined ? [] : [NodePath.join(roots.proc, "meminfo")]),
  ...(group === undefined ? [] : [NodePath.join(group, "memory.stat")]),
];

const STALL_THRESHOLD_MS = 2000;
const HEARTBEAT_MS = 500;

// A thread, because a blocked event loop cannot notice itself. A gap in its own ticks means the
// machine slept or starved both threads, which is not a main-thread stall.
const stallWatcherSource = `
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const beatMs = new BigInt64Array(workerData.beatMs);
const clockOffset = Number(Atomics.load(beatMs, 0)) - performance.now();
const mainNow = () => performance.now() + clockOffset;
let tickAt = mainNow();
let sleepFloor = tickAt;
let stalled;
const read = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return undefined; } };
parentPort.postMessage(null);
setInterval(() => {
  const now = mainNow();
  if (now - tickAt > workerData.thresholdMs && stalled === undefined) sleepFloor = now;
  tickAt = now;
  const lastBeat = Math.max(sleepFloor, Number(Atomics.load(beatMs, 0)));
  if (stalled !== undefined) {
    if (lastBeat > stalled.beatAt) {
      parentPort.postMessage({
        ...stalled.evidence,
        durationMs: Math.max(0, Math.round(lastBeat - stalled.beatAt)),
      });
      stalled = undefined;
      try { fs.rmSync(workerData.markerFile, { force: true }); } catch {}
    }
  } else if (now - lastBeat >= workerData.thresholdMs) {
    stalled = {
      beatAt: lastBeat,
      evidence: {
        detectedAtMs: Date.now(),
        availableBytes: process.availableMemory(),
        files: Object.fromEntries(workerData.files.map((file) => [file, read(file)])),
      },
    };
    // Outlives a kill during the stall, so the next start can say the server was stuck.
    try { fs.writeFileSync(workerData.markerFile, JSON.stringify(stalled.evidence), { mode: 0o600 }); } catch {}
  }
}, workerData.heartbeatMs);
`;

export interface Stall {
  readonly detectedAtMs: number;
  readonly durationMs: number;
  readonly availableBytes: number;
  /** Raw text of the files read while the main thread was blocked. */
  readonly files: Readonly<Record<string, string | undefined>>;
}

export function startStallWatcher(options: {
  readonly files: ReadonlyArray<string>;
  readonly markerFile: string;
  readonly onStall: (stall: Stall) => void;
  readonly thresholdMs?: number;
}) {
  const beatMs = new BigInt64Array(new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT));
  Atomics.store(beatMs, 0, BigInt(Math.round(performance.now())));
  const worker = new NodeWorkerThreads.Worker(stallWatcherSource, {
    eval: true,
    workerData: {
      beatMs: beatMs.buffer,
      files: options.files,
      markerFile: options.markerFile,
      thresholdMs: options.thresholdMs ?? STALL_THRESHOLD_MS,
      heartbeatMs: HEARTBEAT_MS,
    },
  });
  worker.unref();
  const watching = Promise.withResolvers<void>();
  worker.on("message", (stall: Stall | null) => {
    if (stall === null) watching.resolve();
    else options.onStall(stall);
  });
  // A lost watcher only loses stall records.
  worker.on("error", () => undefined);
  // The global timer, since the heartbeat has to follow this thread's real event loop.
  const heartbeat = setInterval(() => {
    Atomics.store(beatMs, 0, BigInt(Math.round(performance.now())));
  }, HEARTBEAT_MS);
  heartbeat.unref();
  return {
    /** Resolves once the thread is watching. */
    watching: watching.promise,
    stop: () => {
      clearInterval(heartbeat);
      return worker.terminate();
    },
  };
}
