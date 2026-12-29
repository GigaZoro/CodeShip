// @effect-diagnostics nodeBuiltinImport:off - run state and cgroup watches have no Effect equivalent.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";

import type {
  ServerCrashIncident,
  ServerCrashSummary,
  ServerSecurityKill,
} from "@t3tools/contracts/server";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { awaitLastWrites } from "@t3tools/shared/logging";
import { sqliteInFlight } from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";

import packageJson from "../../package.json" with { type: "json" };
import {
  SERVER_EXIT_FILE,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  type ServerExitRecord,
} from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import { ownedAgentSlice } from "../process/agentScope.ts";
import * as ProcessLauncher from "../process/ProcessLauncher.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  buildMemoryEvidence,
  evidenceFiles,
  findCgroups,
  HOST_PROBE_ROOTS,
  listMembers,
  listScopes,
  type MemoryEvidence,
  type ProbeRoots,
  readBootId,
  readEvidence,
  readGroup,
  readHostMemory,
  readOomKills,
  scopeKind,
  type Stall,
  startStallWatcher,
} from "./crashRecorderProbes.ts";
import { type CrashStoreLimits, openCrashStore } from "./crashRecorderStore.ts";
import {
  type PreviousRun,
  readSecurityKill,
  type SecurityLogUnreadError,
  SYSTEM_LOG_KEPT_MS,
} from "./securityKill.ts";

const CRASH_RECORDER_DIRECTORY = "crash-recorder";
const SAMPLE_INTERVAL = "5 seconds";
// Fine enough to read a p99 delay back from the samples; a coarser timer only sees long stalls.
const DELAY_RESOLUTION_MS = 20;
/** Sockets that close this close together are one incident. */
export const DISCONNECT_WINDOW = "2 seconds";
const SNAPSHOT_WINDOW_MS = 60_000;
const LARGEST_SNAPSHOTS = 5;
const MAX_SUMMARY_INCIDENTS = 20;
/** Asking the system log about one takes seconds, and a crash loop leaves one at each start. */
const MAX_UNEXPLAINED_CRASHES = 10;
/** Longer than the lookup for one crash may take, so only a crash loop or a stuck disk meets it. */
const PREVIOUS_END_WAIT = "30 seconds";
/** Short-lived children (git, probes) come and go; one this old has settled in the service. */
const STRAY_PROCESS_AGE_MS = 60_000;

export interface Disconnect {
  readonly endedBy: string;
  readonly closeCode?: number | undefined;
}

/** Smaller reply frames are not worth ranking as snapshot payloads. */
const LARGE_FRAME_CHARS = 256 * 1024;
// The JSON serializer writes the tag and request id first, so a large frame is never parsed.
// Effect's RpcClient emits numeric request IDs; accept both quoted strings and numbers.
const REPLY_HEAD = /^\[?\{"_tag":"(?:Chunk|Exit)","requestId":(?:"([^"]+)"|(\d+))/;

/**
 * Names the method behind each large frame one connection sends. `onRequest` goes on its RPC
 * server and `observe` around its socket, before frames are split into parts.
 */
export function observeSnapshots(onSnapshot: (method: string, bytes: number) => void) {
  const methods = new Map<string, string>();
  const measure = (chunk: unknown) => {
    if (typeof chunk !== "string" || chunk.length < LARGE_FRAME_CHARS) return;
    const match = REPLY_HEAD.exec(chunk.slice(0, 200));
    const requestId = match?.[1] ?? match?.[2];
    const method = requestId === undefined ? undefined : methods.get(requestId);
    if (method !== undefined) onSnapshot(method, Buffer.byteLength(chunk));
  };
  return {
    onRequest: <X, E, R>(
      effect: Effect.Effect<X, E, R>,
      request: { readonly id: unknown; readonly tag: string },
    ) => {
      const id = String(request.id);
      return Effect.suspend(() => {
        methods.set(id, request.tag);
        return Effect.ensuring(
          effect,
          Effect.sync(() => methods.delete(id)),
        );
      });
    },
    observe: (socket: Socket.Socket): Socket.Socket =>
      Socket.make({
        reader: socket.reader,
        writer: Effect.map(socket.writer, (writer) => ({
          write: (chunk) => {
            measure(chunk);
            return writer.write(chunk);
          },
          writeAll: (chunks) => {
            for (const chunk of chunks) measure(chunk);
            return writer.writeAll(chunks);
          },
        })),
      }),
  };
}

export class CrashRecorder extends Context.Reference<{
  readonly connectionOpened: Effect.Effect<void>;
  readonly connectionClosed: (disconnect: Disconnect) => Effect.Effect<void>;
  /** Synchronous: called from the socket writer with the length of an already encoded frame. */
  readonly snapshotSent: (method: string, bytes: number) => void;
  /** One recorder tick, on disk once it returns; the layer ticks every five seconds. */
  readonly sample: Effect.Effect<void>;
  /** Waits, within a limit, until the start says whether a security agent ended the previous run. */
  readonly summary: (limit: number) => Effect.Effect<ServerCrashSummary>;
  /**
   * The security kill that the first such start after `at`, an ISO time, came back from. The start
   * counts, not the kill: the server can write for a moment after its app was killed. Waits as
   * `summary` does, so never call it under a lock.
   */
  readonly securityKillSince: (at: string) => Effect.Effect<ServerSecurityKill | undefined>;
}>("t3/observability/CrashRecorder", {
  defaultValue: () => ({
    connectionOpened: Effect.void,
    connectionClosed: () => Effect.void,
    snapshotSent: () => undefined,
    sample: Effect.void,
    summary: () => Effect.succeed({ incidents: [] }),
    securityKillSince: () => Effect.undefined,
  }),
}) {}

interface RunState {
  readonly pid: number;
  /** What started the server: the desktop app, whose end is the one launchd logs. */
  readonly parentPid?: number | undefined;
  readonly version: string;
  readonly bootId?: string | undefined;
  readonly stoppedAt?: string | undefined;
  /** Kept with the rest, so the one write that takes over from the previous run hands them on. */
  readonly unexplained?: ReadonlyArray<UnexplainedCrash> | undefined;
}

/** A start after a crash, and the run whose end no record on disk explains yet. */
interface UnexplainedCrash {
  readonly started: StoredRecord;
  readonly run: PreviousRun;
}

type StoredRecord = Omit<ServerCrashIncident, "type" | "anonBytes" | "fileBytes" | "slabBytes"> & {
  readonly type: ServerCrashIncident["type"] | "snapshot_largest";
  readonly memory: MemoryEvidence | null;
};

interface StallMarker {
  readonly detectedAtMs?: number | undefined;
  readonly availableBytes?: number | undefined;
  readonly files?: Readonly<Record<string, string | undefined>> | undefined;
}

const SUMMARY_INCIDENT_TYPES = new Set<ServerCrashIncident["type"]>([
  "server_start",
  "stall",
  "scope_exit",
  "ws_disconnect",
  "service_membership",
]);

const isSummaryRecord = (record: unknown): record is StoredRecord => {
  const entry = record as Partial<StoredRecord> | null;
  if (
    entry === null ||
    typeof entry !== "object" ||
    typeof entry.at !== "string" ||
    typeof entry.type !== "string" ||
    !SUMMARY_INCIDENT_TYPES.has(entry.type as ServerCrashIncident["type"])
  ) {
    return false;
  }
  if (entry.type === "scope_exit" && entry.reason !== "out-of-memory") return false;
  if (entry.type === "ws_disconnect" && entry.reason !== "mass") return false;
  return true;
};

const isKilledStart = (record: unknown): record is StoredRecord =>
  isSummaryRecord(record) && record.securityKill !== undefined;

const isUnexplainedCrash = (entry: unknown): entry is UnexplainedCrash => {
  const { started, run } = (entry ?? {}) as Partial<UnexplainedCrash>;
  return (
    isSummaryRecord(started) && Array.isArray(run?.pids) && typeof run.lastSampleAtMs === "number"
  );
};

const toSummaryIncident = (record: StoredRecord): ServerCrashIncident | undefined => {
  if (!isSummaryRecord(record) || record.type === "snapshot_largest") return undefined;
  return {
    at: record.at,
    type: record.type,
    reason: record.reason,
    signal: record.signal,
    exitCode: record.exitCode,
    stalledAtExit: record.stalledAtExit,
    securityKill: record.securityKill,
    subject: record.subject,
    durationMs: record.durationMs,
    count: record.count,
    anonBytes: record.memory?.anonBytes ?? undefined,
    fileBytes: record.memory?.fileBytes ?? undefined,
    slabBytes: record.memory?.slabBytes ?? undefined,
  };
};

const isSameStart = (
  one: Pick<ServerCrashIncident, "at"> & { readonly type: string },
  other: Pick<ServerCrashIncident, "at"> & { readonly type: string },
) => one.type === "server_start" && other.type === "server_start" && one.at === other.at;

export interface CrashRecorderOptions {
  readonly directory: string;
  readonly exitFile: string;
  readonly ownedSlice: string;
  /** Where to find `/proc` and the cgroups; without them only free memory is known. */
  readonly roots?: ProbeRoots | undefined;
  readonly limits?: CrashStoreLimits;
  readonly version?: string;
  readonly pid?: number;
  readonly parentPid?: number;
  /** Looks up on macOS whether a security agent ended the previous run. */
  readonly readSecurityKill?: (
    previous: PreviousRun,
  ) => Effect.Effect<ServerSecurityKill | undefined, SecurityLogUnreadError>;
  /** Started by the service launcher, which restarts it. */
  readonly managed?: boolean;
  readonly launcherPid?: Effect.Effect<number | undefined>;
  /** Told of each stored event, and once the stall watcher is running. */
  readonly onEvent?: (type: StoredRecord["type"] | "watching") => void;
}

const readJson = async <A>(file: string): Promise<A | undefined> => {
  try {
    return JSON.parse(await NodeFSP.readFile(file, "utf8")) as A;
  } catch {
    return undefined;
  }
};

const readRunState = async (file: string) => {
  const state = await readJson<RunState>(file);
  return typeof state?.pid === "number" ? state : undefined;
};

interface StoredSample {
  /** The server that took it. */
  readonly pid?: number;
  readonly at?: string;
  readonly memory?: MemoryEvidence;
}

/** Why this server started, from what the previous one left behind. */
export function startReason(input: {
  readonly previous: RunState | undefined;
  readonly exit: ServerExitRecord | undefined;
  readonly version: string;
  readonly bootId: string | undefined;
  readonly managed: boolean;
}) {
  const { previous, exit, version, bootId, managed } = input;
  if (previous === undefined) return "unknown" as const;
  // A fatal error also runs finalizers, so the launcher's view of the exit wins over a clean stop.
  const failed =
    exit !== undefined &&
    !exit.stopRequested &&
    exit.code !== 0 &&
    exit.code !== 130 &&
    exit.code !== 143 &&
    exit.signal !== "SIGTERM" &&
    exit.signal !== "SIGINT";
  if (previous.stoppedAt !== undefined && !failed) {
    if (previous.version !== version) return "update" as const;
    return managed ? ("restart" as const) : ("manual" as const);
  }
  if (previous.bootId !== undefined && bootId !== undefined && previous.bootId !== bootId) {
    return "host-restart" as const;
  }
  return "crash" as const;
}

const make = Effect.fn("CrashRecorder.make")(function* (options: CrashRecorderOptions) {
  const platform = yield* HostProcess.Platform;
  const roots = options.roots ?? (platform === "linux" ? HOST_PROBE_ROOTS : undefined);
  const version = options.version ?? packageJson.version;
  const pid = options.pid ?? process.pid;
  const parentPid = options.parentPid ?? process.ppid;
  const runFile = NodePath.join(options.directory, "run.json");
  const stallFile = NodePath.join(options.directory, "stall.json");
  const cgroups = findCgroups(roots);
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const runFork = Effect.runForkWith(context);
  const nowSync = () => DateTime.toEpochMillis(Effect.runSyncWith(context)(DateTime.now));
  const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
  let broken = false;
  // Recording must never take the server down; one warning says it stopped working.
  const failed = (error: unknown) => {
    if (broken) return;
    broken = true;
    runFork(Effect.logWarning("crash recorder failed", { error: String(error) }));
  };
  const guard = <A>(work: () => A): A | undefined => {
    try {
      return work();
    } catch (error) {
      failed(error);
      return undefined;
    }
  };
  const guardAsync = <A>(work: () => Promise<A>) =>
    Effect.promise(() =>
      work().catch((error: unknown) => {
        failed(error);
        return undefined;
      }),
    );
  const store = yield* guardAsync(() =>
    openCrashStore(options.directory, { limits: options.limits, onError: failed }),
  );
  if (store === undefined) return CrashRecorder.defaultValue();

  const evidence = (at = nowSync()) => readEvidence(roots, cgroups.server, iso(at));
  const summaryRing: ServerCrashIncident[] = [];
  const readSecurityKill = platform === "darwin" ? options.readSecurityKill : undefined;
  /** Kept apart from the ring, which newer incidents push a start out of. */
  const killedStarts: StoredRecord[] = [];
  const orderSummary = () => {
    summaryRing.sort((one, other) => Date.parse(other.at) - Date.parse(one.at));
    summaryRing.length = Math.min(summaryRing.length, MAX_SUMMARY_INCIDENTS);
  };
  yield* guardAsync(async () => {
    // A start can be stored twice, the second time behind what was recorded since.
    const limit = MAX_SUMMARY_INCIDENTS * 2;
    const stored = await store.recent("incidents", limit);
    const seed =
      stored.length > 0 ? stored : await store.recent("events", limit, isSummaryRecord, 5_000);
    for (const record of seed) {
      const projected = toSummaryIncident(record as StoredRecord);
      // Newest first: a start recorded again with its security kill replaces the first record.
      if (projected !== undefined && !summaryRing.some((other) => isSameStart(other, projected)))
        summaryRing.push(projected);
    }
    orderSummary();
    if (readSecurityKill === undefined) return;
    const killed = await store.recent("incidents", Number.POSITIVE_INFINITY, isKilledStart);
    killedStarts.push(...killed.filter(isKilledStart));
  });
  const incident = (
    type: StoredRecord["type"],
    fields: object,
    memory: MemoryEvidence | null,
    atMs = nowSync(),
  ) =>
    guard(() => {
      const stored = { at: iso(atMs), type, ...fields, memory } as StoredRecord;
      store.append("events", stored, atMs);
      const projected = toSummaryIncident(stored);
      if (projected !== undefined) {
        store.append("incidents", stored, atMs);
        summaryRing.unshift(projected);
        if (summaryRing.length > MAX_SUMMARY_INCIDENTS) summaryRing.length = MAX_SUMMARY_INCIDENTS;
      }
      options.onEvent?.(type);
      return stored;
    });

  /** The records only grow, so the start is stored again with what ended the run before it. */
  const addSecurityKill = (start: StoredRecord, securityKill: ServerSecurityKill) =>
    guard(() => {
      const stored = { ...start, securityKill };
      const atMs = nowSync();
      store.append("events", stored, atMs);
      store.append("incidents", stored, atMs);
      killedStarts.push(stored);
      const projected = toSummaryIncident(stored);
      if (projected === undefined) return;
      const index = summaryRing.findIndex((other) => isSameStart(other, stored));
      // Missing when it is older than the others, or when its first record missed the disk.
      summaryRing.splice(index < 0 ? summaryRing.length : index, 1, projected);
      orderSummary();
    });

  const bootId = guard(() => readBootId(roots));
  // Read what the previous run left before this one writes anything.
  const previous = yield* Effect.promise(() => readRunState(runFile));
  const crash = yield* guardAsync(async (): Promise<UnexplainedCrash | undefined> => {
    const exitRecord = await readJson<ServerExitRecord>(options.exitFile);
    const exit = exitRecord?.pid === previous?.pid ? exitRecord : undefined;
    const stallMarker = await readJson<StallMarker>(stallFile);
    const reason = startReason({
      previous,
      exit,
      version,
      bootId,
      managed: options.managed ?? false,
    });
    // A start whose state the disk refused took samples too, after those of the run named here.
    const [lastSample] = (await store.recent("samples", 1, (sample) => {
      const takenBy = (sample as StoredSample | null)?.pid;
      return takenBy === undefined || takenBy === previous?.pid;
    })) as StoredSample[];
    const stallMemory =
      reason === "crash" && stallMarker?.files !== undefined
        ? readEvidence(
            roots,
            cgroups.server,
            iso(stallMarker.detectedAtMs ?? nowSync()),
            (file) => stallMarker.files?.[file],
            stallMarker.availableBytes ?? null,
          )
        : undefined;
    const started = incident(
      "server_start",
      {
        reason,
        subject: version,
        previousVersion: previous?.version,
        signal: exit?.signal ?? undefined,
        exitCode: exit?.code ?? undefined,
        stalledAtExit: stallMarker !== undefined || undefined,
      },
      previous === undefined ? evidence() : (stallMemory ?? lastSample?.memory ?? null),
    );
    await store.flush();
    const lastSampleAtMs = Date.parse(lastSample?.at ?? "");
    if (reason !== "crash" || previous === undefined || started === undefined) return undefined;
    if (Number.isNaN(lastSampleAtMs)) return undefined;
    const pids = [previous.pid, previous.parentPid].filter((id) => id !== undefined);
    return { started, run: { pids, lastSampleAtMs } };
  });
  // The evidence goes only once the record made from it is written.
  for (const file of [stallFile, options.exitFile])
    yield* guardAsync(() => NodeFSP.rm(file, { force: true }));

  // The desktop app can restart a server before the system log answers, and an answer can miss the
  // disk. So a crash stays listed until the log names nobody or a start reads its kill back.
  const listUnexplained = (): ReadonlyArray<UnexplainedCrash> => {
    const left: unknown = previous?.unexplained;
    const oldestMs = nowSync() - SYSTEM_LOG_KEPT_MS;
    const crashes = (Array.isArray(left) ? left : [])
      .filter(isUnexplainedCrash)
      .filter(
        ({ started, run }) =>
          run.lastSampleAtMs > oldestMs && !killedStarts.some((kill) => isSameStart(kill, started)),
      );
    if (crash !== undefined) crashes.push(crash);
    // The first ones stay: what began a crash loop explains more than the crashes within it.
    const excess = crashes.length - MAX_UNEXPLAINED_CRASHES;
    if (excess > 0) crashes.splice(MAX_UNEXPLAINED_CRASHES - 1, excess);
    return crashes;
  };
  let unexplained = readSecurityKill === undefined ? undefined : listUnexplained();
  let stoppedAt: string | undefined;
  const stateJson = () =>
    JSON.stringify({
      pid,
      parentPid,
      version,
      bootId,
      stoppedAt,
      unexplained,
    } satisfies RunState);
  const stateLock = yield* Semaphore.make(1);
  /** Replaces the state of the previous run or its own, never that of a server started since. */
  const writeState = stateLock.withPermits(1)(
    Effect.gen(function* () {
      const saved = yield* Effect.promise(() => readRunState(runFile));
      if (saved !== undefined && saved.pid !== pid && saved.pid !== previous?.pid) return;
      yield* writeFileStringAtomically({ filePath: runFile, contents: stateJson() });
    }).pipe(
      Effect.provide(context),
      Effect.catchCause((cause) => Effect.sync(() => failed(Cause.squash(cause)))),
    ),
  );
  // An atomic write cannot be interrupted, so a stop waits for a fiber of its own, not for the disk.
  const saveState = Effect.forkDetach(writeState, { startImmediately: true }).pipe(
    Effect.flatMap(Fiber.await),
    Effect.asVoid,
  );
  // Only now, so a stop before this leaves the crash for the next start to find again.
  yield* saveState;

  /** Done once this start names what ended the runs before it, cannot, or took too long. */
  const previousEndRead = yield* Deferred.make<void>();
  yield* Effect.gen(function* () {
    if (readSecurityKill === undefined || unexplained === undefined) return;
    for (const crash of unexplained) {
      yield* readSecurityKill(crash.run).pipe(
        Effect.flatMap((kill) => {
          if (kill !== undefined) return Effect.sync(() => addSecurityKill(crash.started, kill));
          unexplained = unexplained?.filter((other) => other !== crash);
          return saveState;
        }),
        Effect.catchCause((cause) => Effect.logWarning("security-kill.log-unread", cause)),
      );
    }
  }).pipe(
    Effect.ensuring(Deferred.succeed(previousEndRead, undefined)),
    Effect.forkScoped({ startImmediately: true }),
  );
  // One limit from the start on, so callers that ask one after another do not each wait it out.
  yield* Effect.sleep(PREVIOUS_END_WAIT).pipe(
    Effect.andThen(Deferred.succeed(previousEndRead, undefined)),
    Effect.forkScoped,
  );

  interface TrackedScope {
    readonly firstSeenMs: number;
    anonPeakBytes: number;
    memory: MemoryEvidence | null;
    peakBytes: number | null;
    oomKills: number;
    reportedOomKills: number;
    reportedExit: boolean;
    watcher?: NodeFS.FSWatcher | undefined;
  }
  const scopes = new Map<string, TrackedScope>();

  const reportScopeOom = (directory: string, scope: TrackedScope) => {
    const delta = scope.oomKills - scope.reportedOomKills;
    if (delta <= 0) return;
    scope.reportedOomKills = scope.oomKills;
    const unit = NodePath.basename(directory);
    incident(
      "scope_exit",
      {
        subject: scopeKind(unit),
        unit,
        reason: "out-of-memory",
        // The kernel's OOM killer only sends SIGKILL; other exits are seen by the spawner.
        signal: "SIGKILL",
        count: delta,
        durationMs: Math.max(0, Math.round(nowSync() - scope.firstSeenMs)),
        anonPeakBytes: scope.anonPeakBytes,
        peakBytes: scope.peakBytes,
      },
      scope.memory,
    );
  };

  const reportScopeExit = (directory: string, scope: TrackedScope) => {
    if (scope.reportedOomKills > 0 || scope.reportedExit) return;
    scope.reportedExit = true;
    const unit = NodePath.basename(directory);
    incident(
      "scope_exit",
      {
        subject: scopeKind(unit),
        unit,
        reason: "exited",
        count: 0,
        durationMs: Math.max(0, Math.round(nowSync() - scope.firstSeenMs)),
        anonPeakBytes: scope.anonPeakBytes,
        peakBytes: scope.peakBytes,
      },
      scope.memory,
    );
  };

  const inspectScope = (directory: string) => {
    const reading = readGroup(directory);
    let scope = scopes.get(directory);
    if (reading.anonBytes === null && reading.oomKills === null) return reading;
    if (scope === undefined) {
      scope = {
        firstSeenMs: nowSync(),
        anonPeakBytes: 0,
        memory: null,
        peakBytes: null,
        oomKills: 0,
        reportedOomKills: 0,
        reportedExit: false,
      };
      scopes.set(directory, scope);
      // An OOM stop can remove the cgroup before the next tick; only Linux cgroupfs supports this.
      if (platform === "linux") {
        const tracked = scope;
        try {
          tracked.watcher = NodeFS.watch(
            NodePath.join(directory, "memory.events"),
            { persistent: false },
            () =>
              guard(() => {
                // Avoid 6 sync reads on routine high/max reclaim notifications.
                const kills = readOomKills(directory);
                if (kills !== null && kills > tracked.oomKills) inspectScope(directory);
              }),
          );
          tracked.watcher.on("error", () => undefined);
        } catch {}
      }
    }
    const anon = reading.anonBytes ?? 0;
    // After a kill the memory is already freed, so keep the split from before it.
    const killed = (reading.oomKills ?? 0) > scope.oomKills;
    if (!killed || scope.memory === null) {
      scope.memory = {
        capturedAt: iso(nowSync()),
        anonBytes: reading.anonBytes,
        fileBytes: reading.fileBytes,
        slabBytes: reading.slabBytes,
        memAvailableBytes: readHostMemory(roots).memAvailableBytes,
      };
    }
    scope.anonPeakBytes = Math.max(scope.anonPeakBytes, anon);
    scope.peakBytes = reading.peakBytes ?? scope.peakBytes;
    scope.oomKills = Math.max(scope.oomKills, reading.oomKills ?? 0);
    if (scope.oomKills > scope.reportedOomKills) reportScopeOom(directory, scope);
    return reading;
  };

  const sampleScopes = () => {
    if (cgroups.scopes === undefined) return [];
    const present = new Set(listScopes(cgroups.scopes, options.ownedSlice));
    const rows = Array.from(present, (directory) => {
      const reading = inspectScope(directory);
      return {
        unit: NodePath.basename(directory),
        anonBytes: reading.anonBytes,
        fileBytes: reading.fileBytes,
        slabBytes: reading.slabBytes,
        oomKills: reading.oomKills,
        ...(reading.oomEvents ? { oomEvents: reading.oomEvents } : {}),
        ...(reading.memoryHighEvents ? { memoryHighEvents: reading.memoryHighEvents } : {}),
        ...(reading.memoryMaxEvents ? { memoryMaxEvents: reading.memoryMaxEvents } : {}),
        ...(reading.pressure === undefined ? {} : { pressure: reading.pressure }),
        ...(reading.dyingDescendants ? { dyingDescendants: reading.dyingDescendants } : {}),
      };
    });
    for (const [directory, scope] of scopes) {
      if (present.has(directory)) continue;
      // The watcher may not have run yet; read once more in case the cgroup still answers.
      inspectScope(directory);
      reportScopeExit(directory, scope);
      scope.watcher?.close();
      scopes.delete(directory);
    }
    return rows;
  };

  const strays = new Map<number, { readonly sinceMs: number; reported: boolean }>();
  const checkMembership = (launcherPid: number | undefined) => {
    if (roots === undefined || !cgroups.isService || cgroups.server === undefined) return;
    const members = listMembers(roots, cgroups.server);
    const byPid = new Map(members.map((member) => [member.pid, member]));
    const expected = new Set<number>(launcherPid === undefined ? [] : [launcherPid]);
    for (let current = byPid.get(pid); current !== undefined;) {
      expected.add(current.pid);
      current = expected.has(current.parentPid) ? undefined : byPid.get(current.parentPid);
    }
    expected.add(pid);
    // Long-lived helpers spawned directly by the server inside t3code.service (Linux cuts comm at 15 chars).
    const inhibitors = new Set<number>();
    for (const member of members) {
      if (member.comm.startsWith("t3-resource-mon")) expected.add(member.pid);
      else if (expected.has(member.parentPid) && member.comm === "cloudflared") {
        expected.add(member.pid);
      } else if (expected.has(member.parentPid) && member.comm === "systemd-inhibit") {
        expected.add(member.pid);
        inhibitors.add(member.pid);
      }
    }
    for (const member of members) {
      if (inhibitors.has(member.parentPid) && member.comm === "tail") expected.add(member.pid);
    }
    const now = nowSync();
    const fresh: Array<{ readonly pid: number; readonly comm: string }> = [];
    for (const member of members) {
      if (expected.has(member.pid)) continue;
      const seen = strays.get(member.pid) ?? { sinceMs: now, reported: false };
      strays.set(member.pid, seen);
      if (!seen.reported && now - seen.sinceMs >= STRAY_PROCESS_AGE_MS) {
        seen.reported = true;
        fresh.push({ pid: member.pid, comm: member.comm });
      }
    }
    for (const stray of strays.keys()) if (!byPid.has(stray)) strays.delete(stray);
    if (fresh.length === 0) return;
    incident(
      "service_membership",
      {
        count: fresh.length,
        subject: [...new Set(fresh.map((stray) => stray.comm))].slice(0, 5).join(", "),
        processes: fresh.slice(0, 10),
      },
      evidence(),
    );
  };

  const largest: Array<{ readonly method: string; readonly bytes: number }> = [];
  let snapshotWindowMs = nowSync();
  const flushSnapshots = () => {
    if (largest.length === 0) return;
    incident("snapshot_largest", { entries: largest.splice(0) }, null);
  };

  let usage = process.resourceUsage();
  const delay = NodePerfHooks.monitorEventLoopDelay({ resolution: DELAY_RESOLUTION_MS });
  delay.enable();
  // The histogram records the whole timer interval, in nanoseconds.
  const delayMs = (intervalNs: number) =>
    delay.count === 0 ? 0 : Math.max(0, Math.round(intervalNs / 1e6) - DELAY_RESOLUTION_MS);
  const watcher = guard(() =>
    startStallWatcher({
      files: evidenceFiles(roots, cgroups.server),
      markerFile: stallFile,
      onStall: (stall: Stall) => {
        incident(
          "stall",
          { durationMs: stall.durationMs, sqlite: sqliteInFlight() },
          readEvidence(
            roots,
            cgroups.server,
            iso(stall.detectedAtMs),
            (file) => stall.files[file],
            stall.availableBytes,
          ),
        );
      },
    }),
  );

  void watcher?.watching.then(() => options.onEvent?.("watching"));

  const tick = Effect.gen(function* () {
    const launcherPid = yield* options.launcherPid ?? Effect.undefined;
    guard(() => {
      const now = nowSync();
      const at = iso(now);
      const next = process.resourceUsage();
      const host = readHostMemory(roots);
      const server = cgroups.server === undefined ? undefined : readGroup(cgroups.server);
      const record = {
        at,
        pid,
        memory: buildMemoryEvidence(host, server, at),
        host,
        server,
        slice: cgroups.scopes === undefined ? undefined : readGroup(cgroups.scopes),
        scopes: sampleScopes(),
        loopDelayP99Ms: delayMs(delay.percentile(99)),
        loopDelayMaxMs: delayMs(delay.max),
        diskWriteMaxMs: store.takeSlowestWriteMs(),
        faults: {
          minor: next.minorPageFault - usage.minorPageFault,
          major: next.majorPageFault - usage.majorPageFault,
        },
        sqlite: sqliteInFlight(),
      };
      usage = next;
      delay.reset();
      store.append("samples", record, now);
      checkMembership(launcherPid);
      if (now - snapshotWindowMs >= SNAPSHOT_WINDOW_MS) {
        snapshotWindowMs = now;
        flushSnapshots();
      }
    });
  });
  const flush = Effect.promise(() => store.flush());
  const sample = Effect.andThen(tick, flush);

  let connected = 0;
  let pending:
    | {
        readonly atMs: number;
        readonly connectedBefore: number;
        readonly memory: MemoryEvidence;
        readonly ends: Record<string, number>;
        count: number;
      }
    | undefined;
  const flushDisconnects = () => {
    if (pending === undefined) return;
    const { atMs, count, connectedBefore, ends, memory } = pending;
    pending = undefined;
    incident(
      "ws_disconnect",
      {
        count,
        connectedBefore,
        reason: count >= 3 && count * 2 >= connectedBefore ? "mass" : "single",
        subject: Object.keys(ends).join(", "),
        ends,
      },
      memory,
      atMs,
    );
  };

  const layerScope = yield* Effect.scope;
  yield* sample;
  // Ticks go on while the disk holds a write, so the samples from that time are not lost.
  yield* Effect.sleep(SAMPLE_INTERVAL).pipe(
    Effect.andThen(tick),
    Effect.forever,
    Effect.forkScoped,
  );
  yield* Effect.addFinalizer(() =>
    awaitLastWrites(
      "crash recorder",
      Effect.gen(function* () {
        yield* guardAsync(async () => {
          delay.disable();
          await watcher?.stop();
          // Sockets closing during server shutdown are expected teardown, not a mass disconnect.
          pending = undefined;
          flushSnapshots();
          for (const scope of scopes.values()) scope.watcher?.close();
          await store.flush();
          await NodeFSP.rm(stallFile, { force: true });
        });
        stoppedAt = iso(nowSync());
        yield* saveState;
      }),
    ),
  );

  return CrashRecorder.of({
    connectionOpened: Effect.sync(() => {
      connected++;
    }),
    connectionClosed: Effect.fn("CrashRecorder.connectionClosed")(function* ({
      endedBy,
      closeCode,
    }: Disconnect) {
      const end = closeCode === undefined ? endedBy : `${endedBy} ${closeCode}`;
      const opening = pending === undefined;
      pending ??= {
        atMs: nowSync(),
        connectedBefore: connected,
        memory: evidence(),
        ends: {},
        count: 0,
      };
      pending.count++;
      pending.ends[end] = (pending.ends[end] ?? 0) + 1;
      connected = Math.max(0, connected - 1);
      if (!opening) return;
      yield* Effect.sleep(DISCONNECT_WINDOW).pipe(
        Effect.andThen(Effect.sync(flushDisconnects)),
        Effect.forkIn(layerScope),
      );
    }),
    snapshotSent: (method, bytes) => {
      if (largest.length === LARGEST_SNAPSHOTS && largest.at(-1)!.bytes >= bytes) return;
      largest.push({ method, bytes });
      largest.sort((a, b) => b.bytes - a.bytes);
      largest.length = Math.min(largest.length, LARGEST_SNAPSHOTS);
    },
    sample,
    summary: Effect.fn("CrashRecorder.summary")((limit: number) =>
      Deferred.await(previousEndRead).pipe(
        Effect.map(() => ({ incidents: summaryRing.slice(0, limit) })),
      ),
    ),
    securityKillSince: Effect.fn("CrashRecorder.securityKillSince")((at: string) =>
      Deferred.await(previousEndRead).pipe(
        Effect.map(() => {
          const startedMs = (start: StoredRecord) => Date.parse(start.at);
          const [first] = killedStarts
            .filter((start) => startedMs(start) > Date.parse(at))
            .sort((one, other) => startedMs(one) - startedMs(other));
          return first?.securityKill;
        }),
      ),
    ),
  });
});

export const layerWith = (options: CrashRecorderOptions) =>
  Layer.effect(CrashRecorder, make(options));

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { logsDir, baseDir, stateDir } = yield* ServerConfig.ServerConfig;
    const environment = yield* HostProcess.Environment;
    const launcher = yield* ProcessLauncher.ProcessLauncher;
    const processRunner = yield* ProcessRunner.ProcessRunner;
    return layerWith({
      directory: NodePath.join(logsDir, CRASH_RECORDER_DIRECTORY),
      exitFile: NodePath.join(baseDir, SERVER_EXIT_FILE),
      ownedSlice: ownedAgentSlice(stateDir),
      managed: environment[SERVICE_LAUNCHER_CONTEXT_ENV] !== undefined,
      launcherPid: launcher.currentPid,
      readSecurityKill: (previous) =>
        readSecurityKill(previous).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
        ),
    });
  }),
);
