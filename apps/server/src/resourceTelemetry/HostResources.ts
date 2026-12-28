// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's FileSystem has no statfs for free disk space.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import type { HostResourcesSnapshot, HostSpaceUsage } from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import { DiskSpaceCheckError } from "../persistence/DatabaseMaintenance.ts";

export class HostResources extends Context.Service<
  HostResources,
  { readonly read: Effect.Effect<HostResourcesSnapshot> }
>()("t3/resourceTelemetry/HostResources") {}

// Linux CPU list syntax, as in Cpus_allowed_list: "0-3,8,10-11".
function parseCpuList(list: string): ReadonlySet<number> | null {
  const cpus = new Set<number>();
  for (const range of list.split(",")) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(range.trim());
    if (!match) return null;
    for (let cpu = Number(match[1]); cpu <= Number(match[2] ?? match[1]); cpu++) cpus.add(cpu);
  }
  return cpus;
}

// os.cpus() compacts online CPUs, so its indices are not CPU ids; /proc/stat lines are keyed.
function pinnedCpu(stat: string, allowed: ReadonlySet<number>) {
  const cpu = { idle: 0, total: 0, count: 0 };
  for (const [, id, fields] of stat.matchAll(/^cpu(\d+) (.+)$/gm)) {
    if (!allowed.has(Number(id))) continue;
    const counters = (fields ?? "").trim().split(/\s+/).map(Number);
    const at = (index: number) => counters[index] ?? 0;
    // user nice system idle iowait irq softirq steal
    const idle = at(3) + at(4);
    cpu.idle += idle;
    cpu.total += idle + at(0) + at(1) + at(2) + at(5) + at(6) + at(7);
    cpu.count++;
  }
  return cpu.count > 0 ? cpu : null;
}

function readCpu() {
  const cpus = NodeOS.cpus();
  const cpu = cpus.reduce(
    (sum, { times }) => ({
      idle: sum.idle + times.idle,
      total: sum.total + times.user + times.nice + times.sys + times.idle + times.irq,
    }),
    { idle: 0, total: 0 },
  );
  return { ...cpu, count: cpus.length };
}

interface VmStatPages {
  readonly pageSize: number;
  readonly free: number;
  readonly inactive: number;
  readonly speculative: number;
  readonly occupiedByCompressor: number;
}

export function parseVmStat(output: string): VmStatPages | null {
  const pages = (label: string) => {
    const value = new RegExp(`^${label}:\\s+(\\d+)\\.`, "m").exec(output)?.[1];
    return value === undefined ? null : Number(value);
  };
  const pageSize = Number(/page size of (\d+) bytes/.exec(output)?.[1] ?? Number.NaN);
  const free = pages("Pages free");
  const inactive = pages("Pages inactive");
  const speculative = pages("Pages speculative");
  const occupiedByCompressor = pages("Pages occupied by compressor");
  if (
    !(pageSize > 0) ||
    free === null ||
    inactive === null ||
    speculative === null ||
    occupiedByCompressor === null
  ) {
    return null;
  }
  return { pageSize, free, inactive, speculative, occupiedByCompressor };
}

function darwinAvailableMemory(output: string): number | null {
  const pages = parseVmStat(output);
  if (pages === null) return null;
  // vm_stat excludes speculative from free; add it once, without overlapping purgeable pages.
  const available = (pages.free + pages.inactive + pages.speculative) * pages.pageSize;
  return Number.isSafeInteger(available) ? available : null;
}

function cgroupNumber(text: string, pattern: RegExp): number | null {
  const value = pattern.exec(text)?.[1];
  return value === undefined ? null : Number(value);
}

function loadAverage(): readonly [number, number, number] {
  const [one = 0, five = 0, fifteen = 0] = NodeOS.loadavg();
  return [one, five, fifteen];
}

function spaceUsage(totalBytes: number, availableBytes: number): HostSpaceUsage | null {
  if (!Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(availableBytes)) return null;
  if (totalBytes < 0) return null;
  return { totalBytes, availableBytes: Math.min(totalBytes, Math.max(0, availableBytes)) };
}

export function parseLinuxMeminfo(output: string) {
  const bytes = (label: string) => {
    const kilobytes = new RegExp(`^${label}:\\s+(\\d+)\\s+kB$`, "m").exec(output)?.[1];
    return kilobytes === undefined ? null : Number(kilobytes) * 1024;
  };
  const swapTotal = bytes("SwapTotal");
  const swapFree = bytes("SwapFree");
  return {
    availableMemoryBytes: bytes("MemAvailable"),
    swap: swapTotal === null || swapFree === null ? null : spaceUsage(swapTotal, swapFree),
  };
}

const SWAP_UNIT_BYTES: Readonly<Record<string, number>> = {
  K: 1024,
  M: 1024 ** 2,
  G: 1024 ** 3,
  T: 1024 ** 4,
};

/** Parses `sysctl -n vm.swapusage`: `total = 2048.00M  used = 1081.25M  free = 966.75M`. */
export function parseDarwinSwapUsage(output: string): HostSpaceUsage | null {
  const bytes = (label: string) => {
    const match = new RegExp(`\\b${label} = (\\d+(?:\\.\\d+)?)([KMGT])\\b`).exec(output);
    const unit = match ? SWAP_UNIT_BYTES[match[2]!] : undefined;
    return match && unit !== undefined ? Math.round(Number(match[1]) * unit) : null;
  };
  const total = bytes("total");
  const free = bytes("free");
  return total === null || free === null ? null : spaceUsage(total, free);
}

interface WorkspaceVolume {
  readonly volumeId?: string;
  readonly floorBytes?: number;
  readonly reservationBytes?: number;
}
export type StatFs = (
  path: string,
) => Promise<
  WorkspaceVolume & { readonly blocks: number; readonly bsize: number; readonly bavail: number }
>;

export const WorkspaceStatFs = Context.Reference<StatFs>("t3/resourceTelemetry/WorkspaceStatFs", {
  defaultValue: () => NodeFSP.statfs,
});

const GIB = 1024 ** 3;
const MAX_WORKSPACE_INSTALL_SAMPLE_BYTES = 4 * GIB;
const decodeDiskLimit = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ after: Schema.Struct({ limit_bytes: Schema.Int, total_bytes: Schema.Int }) }),
  ),
);

export const layerWorkspaceStatFs = Layer.effect(
  WorkspaceStatFs,
  Effect.gen(function* () {
    const env = yield* HostProcess.Environment;
    const home = yield* HostProcess.HomeDirectory;
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const state =
      (yield* HostProcess.Platform) === "win32"
        ? env.LOCALAPPDATA || path.join(home, "AppData", "Local")
        : env.XDG_STATE_HOME || path.join(home, ".local", "state");
    const receipt = path.join(state, "cleanup", "disk-reclaim.json");
    // The machine publishes diskSpaceVerdict here. Only its limit applies, never its old free-space reading.
    const policy = yield* Effect.gen(function* () {
      const info = yield* fs.stat(receipt);
      if (info.type !== "File" || info.size > 256 * 1024) return;
      const decoded = decodeDiskLimit(yield* fs.readFileString(receipt));
      if (Option.isNone(decoded)) return;
      const { limit_bytes: limit, total_bytes: total } = decoded.value.after;
      if (limit <= 0 || limit >= total) return;
      return { limit, total, device: (yield* fs.stat(home)).dev };
    }).pipe(
      Effect.timeout("1 second"),
      Effect.orElseSucceed(() => undefined),
    );
    const configured = env.T3_LANDING_MIN_FREE_BYTES ?? "";
    const minimum = /^\d+$/.test(configured) ? Number(configured) : 10 * GIB;
    const statfs: StatFs = async (target) => {
      const stats = await NodeFSP.statfs(target);
      const { dev } = await NodeFSP.stat(target, { bigint: true });
      const floor =
        policy?.device === dev && policy.total === stats.blocks * stats.bsize ? policy.limit : 0;
      return {
        blocks: stats.blocks,
        bsize: stats.bsize,
        bavail: stats.bavail,
        volumeId: String(dev),
        floorBytes: Math.max(GIB, minimum, floor),
      };
    };
    return statfs;
  }),
);

// A timeout cannot stop statfs. Keep two of libuv's default four workers available even
// when different worktrees on a network drive all stall. Only a native completion frees a slot.
function makeProbePool(statfs: StatFs) {
  const inFlight = new Map<string, ReturnType<StatFs>>();
  const available = Latch.makeUnsafe(true);
  const probe = (path: string): Effect.Effect<Awaited<ReturnType<StatFs>>, DiskSpaceCheckError> =>
    Effect.tryPromise({
      try: (): Promise<Awaited<ReturnType<StatFs>> | null> => {
        const pending = inFlight.get(path);
        if (pending) return pending;
        if (inFlight.size >= 2) return Promise.resolve(null);
        const read = statfs(path).finally(() => {
          inFlight.delete(path);
          available.openUnsafe();
        });
        inFlight.set(path, read);
        if (inFlight.size >= 2) available.closeUnsafe();
        return read;
      },
      catch: (cause) => new DiskSpaceCheckError({ path, cause }),
    }).pipe(
      Effect.filterOrElse(
        (stats) => stats !== null,
        () => Effect.andThen(available.await, probe(path)),
      ),
    );
  return probe;
}

const diskProbes = new WeakMap<StatFs, ReturnType<typeof makeProbePool>>();

function probePoolOf(statfs: StatFs) {
  const probe = diskProbes.get(statfs) ?? makeProbePool(statfs);
  diskProbes.set(statfs, probe);
  return probe;
}

const isMissingPath = ({ cause }: DiskSpaceCheckError) =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT";

/** Whether a folder is known to be gone. A slow or failing drive does not say so. */
export const makeMissingFolderCheck = Effect.gen(function* () {
  const probe = probePoolOf(yield* WorkspaceStatFs);
  return (path: string): Effect.Effect<boolean> =>
    probe(path).pipe(
      Effect.as(false),
      Effect.timeout("1 second"),
      Effect.catchTags({
        DiskSpaceCheckError: (error) => Effect.succeed(isMissingPath(error)),
        TimeoutError: () => Effect.succeed(false),
      }),
    );
});

export type VolumeSpace = HostSpaceUsage & WorkspaceVolume;

/** Whether a volume has less free space than this machine keeps for itself. */
export const isBelowDiskFloor = ({ availableBytes, floorBytes = GIB }: VolumeSpace) =>
  availableBytes < floorBytes;

/** Free space on the nearest existing directory's drive; fails when it does not answer within a second. */
export function makeDiskSpaceProbe(statfs: StatFs) {
  const probe = probePoolOf(statfs);
  const read = (path: string, dirname?: Path.Path["dirname"]): ReturnType<typeof probe> =>
    probe(path).pipe(
      Effect.catch((error) => {
        if (dirname && isMissingPath(error)) {
          const parent = dirname(path);
          if (parent !== path) return read(parent, dirname);
        }
        return Effect.fail(error);
      }),
    );
  return (path: string, dirname?: Path.Path["dirname"]) =>
    read(path, dirname).pipe(
      Effect.timeout("1 second"),
      Effect.map(
        ({ blocks, bsize, bavail, volumeId, floorBytes, reservationBytes }): VolumeSpace | null => {
          const usage = spaceUsage(blocks * bsize, bavail * bsize);
          return usage === null || volumeId === undefined
            ? usage
            : {
                ...usage,
                volumeId,
                ...(floorBytes === undefined ? {} : { floorBytes }),
                ...(reservationBytes === undefined ? {} : { reservationBytes }),
              };
        },
      ),
    );
}

/** Like the probe, but logs a failure and answers null. */
export function makeDiskSpaceReader(statfs: StatFs = NodeFSP.statfs) {
  const probe = makeDiskSpaceProbe(statfs);
  return (path: string, dirname?: Path.Path["dirname"]): Effect.Effect<VolumeSpace | null> =>
    probe(path, dirname).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not read disk space", { cause }).pipe(Effect.as(null)),
      ),
    );
}

export interface DiskShortage {
  readonly volume: "repository" | "worktree";
  readonly freeBytes: number;
  readonly floorBytes?: number;
  readonly reservedBytes?: number;
}

export function describeDiskShortage(
  { volume, freeBytes, floorBytes = GIB, reservedBytes = 0 }: DiskShortage,
  retry: "manual" | "automatic" = "manual",
) {
  const gib = (bytes: number) => Math.ceil((bytes / GIB) * 100) / 100;
  if (retry === "automatic") {
    return `This request will retry automatically when the ${volume} volume has at least ${gib(floorBytes + reservedBytes)} GiB free.`;
  }
  const installs = reservedBytes ? ` plus ${gib(reservedBytes)} GiB for workspace setup` : "";
  return `The ${volume} volume has ${freeBytes} bytes free. Free up space until at least ${gib(floorBytes)} GiB${installs} is available and retry.`;
}

interface VolumeBudget {
  reserved: number;
  generation: number;
  readonly samples: number[];
}

interface DiskReservation {
  holders: number;
  readonly claims: Map<
    VolumeBudget,
    {
      readonly bytes: number;
      readonly generation: number;
      readonly before: number;
      readonly read: Effect.Effect<VolumeSpace | null>;
      readonly id: string;
    }
  >;
}

// Every service in one server uses the same probe. A fresh server starts from live free space.
const budgets = new WeakMap<StatFs, Map<string, VolumeBudget>>();
const currentReservation = Context.Reference<DiskReservation | undefined>(
  "t3/resourceTelemetry/WorkspaceDiskReservation",
  { defaultValue: () => undefined },
);

const acquireReservation = Effect.map(currentReservation, (current) => {
  const reservation: DiskReservation =
    current && current.holders > 0 ? current : { holders: 0, claims: new Map() };
  reservation.holders++;
  return reservation;
});

const releaseReservation = (reservation: DiskReservation) =>
  Effect.sync(() => {
    if (--reservation.holders > 0) return;
    for (const [budget, claim] of reservation.claims) budget.reserved -= claim.bytes;
    reservation.claims.clear();
  });

// A launch hands off to background preparation and then to a terminal. Keep one charge
// through those transitions, including when the launching fiber has already returned.
export function withWorkspaceDiskReservation<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    acquireReservation,
    (reservation) => Effect.provideService(effect, currentReservation, reservation),
    releaseReservation,
  );
}

/** Retain the claim until the caller's scope closes, even if its repository seat ends first. */
export function retainWorkspaceDiskReservation<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return Effect.map(Effect.acquireRelease(acquireReservation, releaseReservation), (reservation) =>
    Effect.provideService(effect, currentReservation, reservation),
  );
}

export function withNewWorkspaceDiskReservation<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return withWorkspaceDiskReservation(effect).pipe(
    Effect.provideService(currentReservation, undefined),
  );
}

/** Releases the current reservation's claims early, even while outer holders still await setup. */
export const releaseWorkspaceDiskReservation = Effect.gen(function* () {
  const reservation = yield* currentReservation;
  if (!reservation) return;
  for (const [budget, claim] of reservation.claims) budget.reserved -= claim.bytes;
  reservation.claims.clear();
});

export const recordWorkspaceInstall = Effect.gen(function* () {
  const reservation = yield* currentReservation;
  if (!reservation) return;
  for (const [budget, claim] of reservation.claims) {
    // Overlapping installs would charge the same blocks to multiple samples.
    if (budget.generation !== claim.generation) continue;
    const after = yield* claim.read;
    if (budget.generation !== claim.generation || after?.volumeId !== claim.id) continue;
    const used = claim.before - after.availableBytes;
    if (used <= 0) continue;
    // Cap whole-volume deltas so unrelated disk writes during setup cannot deadlock workspace creation.
    budget.samples.push(Math.min(used, MAX_WORKSPACE_INSTALL_SAMPLE_BYTES));
    if (budget.samples.length > 32) budget.samples.shift();
  }
});

export const makeWorkspaceDiskCheck = Effect.gen(function* () {
  const path = yield* Path.Path;
  const statfs = yield* WorkspaceStatFs;
  const volumes = budgets.get(statfs) ?? new Map<string, VolumeBudget>();
  budgets.set(statfs, volumes);
  const readDisk = makeDiskSpaceReader(statfs);
  return Effect.fn("HostResources.checkWorkspaceDisk")(function* (
    repository: string | ReadonlyArray<string>,
    worktree?: string,
    installs: number | "existing" = 1,
  ): Effect.fn.Return<DiskShortage | null> {
    const roots = typeof repository === "string" ? [repository] : [...new Set(repository)];
    const reads = [
      ...roots.map((root) => ({
        volume: "repository" as const,
        read: readDisk(root, path.dirname),
      })),
      ...(worktree === undefined
        ? []
        : [{ volume: "worktree" as const, read: readDisk(worktree, path.dirname) }]),
    ];
    const spaces = yield* Effect.forEach(reads, ({ read }) => read, { concurrency: 2 });
    const current = yield* currentReservation;
    const reservation = current && current.holders > 0 ? current : undefined;
    // Compare and book synchronously after the probes. No fiber can slip between the two.
    const pending: DiskReservation["claims"] = new Map();
    for (const [index, space] of spaces.entries()) {
      if (space === null) continue;
      const { volume, read } = reads[index]!;
      const { availableBytes: freeBytes, volumeId: id } = space;
      // Keep the small Git safety margin on existing checkouts, including landing work.
      const floorBytes = installs === "existing" ? GIB : (space.floorBytes ?? GIB);
      if (installs === "existing" || id === undefined) {
        if (freeBytes < floorBytes) return { volume, freeBytes };
        continue;
      }
      const budget = volumes.get(id) ?? { reserved: 0, generation: 0, samples: [] };
      volumes.set(id, budget);
      const samples = budget.samples.toSorted((a, b) => a - b);
      const p90 = samples[Math.ceil(samples.length * 0.9) - 1] ?? GIB;
      const held = reservation?.claims.get(budget);
      const bytes = held ? 0 : installs * (space.reservationBytes ?? Math.max(GIB, p90));
      const reservedBytes = budget.reserved - (held?.bytes ?? 0) + bytes;
      if (freeBytes < floorBytes + reservedBytes)
        return { volume, freeBytes, floorBytes, reservedBytes };
      if (bytes > 0 && reservation && !pending.has(budget)) {
        pending.set(budget, {
          bytes,
          id,
          read,
          before: freeBytes,
          generation: budget.reserved > 0 || installs > 1 ? -1 : budget.generation + 1,
        });
      }
    }
    if (!reservation) return null;
    for (const [budget, claim] of pending) {
      budget.generation++;
      budget.reserved += claim.bytes;
      reservation.claims.set(budget, claim);
    }
    return null;
  });
});

const make = Effect.fn("makeHostResources")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { baseDir } = yield* ServerConfig.ServerConfig;

  const readCommand = (command: string, args: ReadonlyArray<string>) =>
    spawner
      .string(
        ChildProcess.make(command, args, {
          stdin: "ignore",
          stderr: "ignore",
          forceKillAfter: "1 second",
        }),
      )
      .pipe(
        Effect.timeout("1 second"),
        Effect.orElseSucceed(() => ""),
      );

  const readDisk = makeDiskSpaceReader()(baseDir);

  const readFile = (path: string) => fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));

  const sample = Effect.fn("HostResources.sample")(function* () {
    // cgroup v2 only; limits of the server's own cgroup, which is `/` inside a container.
    const cgroupPath =
      platform === "linux"
        ? /^0::(\/.*)$/m.exec(yield* readFile("/proc/self/cgroup"))?.[1]
        : undefined;
    const cgroup =
      cgroupPath === undefined ? null : `/sys/fs/cgroup${cgroupPath.replace(/\/$/, "")}`;
    const cpuMax = cgroup
      ? /^(\d+) (\d+)$/.exec((yield* readFile(`${cgroup}/cpu.max`)).trim())
      : null;
    const readCpuUsage = () =>
      cpuMax
        ? Effect.map(readFile(`${cgroup}/cpu.stat`), (stat) =>
            cgroupNumber(stat, /^usage_usec (\d+)$/m),
          )
        : Effect.succeed(null);
    // Affinity (cpuset) pins the server to some CPUs; idle CPUs outside it are of no use.
    const allowedCpus =
      platform === "linux"
        ? parseCpuList(
            /^Cpus_allowed_list:\s*(\S+)$/m.exec(yield* readFile("/proc/self/status"))?.[1] ?? "",
          )
        : null;

    const sampleCpu = () =>
      allowedCpus
        ? Effect.map(readFile("/proc/stat"), (stat) => pinnedCpu(stat, allowedCpus) ?? readCpu())
        : Effect.sync(readCpu);

    const previousCpu = yield* sampleCpu();
    const previousUsage = yield* readCpuUsage();
    const startedAt = yield* Clock.currentTimeMillis;
    yield* Effect.sleep("200 millis");
    const cpu = yield* sampleCpu();
    const usage = yield* readCpuUsage();
    const elapsedMicros = ((yield* Clock.currentTimeMillis) - startedAt) * 1000;
    const totalDelta = cpu.total - previousCpu.total;
    const idleDelta = cpu.idle - previousCpu.idle;
    let cpuCount = cpu.count;
    const hostUtilization =
      previousCpu.count === cpu.count && totalDelta > 0 && idleDelta >= 0
        ? Math.min(1, Math.max(0, 1 - idleDelta / totalDelta))
        : null;
    let cpuUtilization = hostUtilization;
    if (cpuMax) {
      const capacity = Math.min(Number(cpuMax[1]) / Number(cpuMax[2]), cpu.count);
      cpuCount = Math.max(1, Math.floor(capacity));
      const cgroupIdle =
        previousUsage !== null && usage !== null && elapsedMicros > 0
          ? capacity - (usage - previousUsage) / elapsedMicros
          : null;
      // Agents can run in sibling cgroups (agentScope.ts), so a busy host still counts.
      const hostIdle = hostUtilization === null ? null : cpu.count * (1 - hostUtilization);
      const idle =
        cgroupIdle === null || hostIdle === null
          ? (cgroupIdle ?? hostIdle)
          : Math.min(cgroupIdle, hostIdle);
      cpuUtilization = idle === null ? null : Math.min(1, Math.max(0, 1 - idle / capacity));
    }

    let totalMemoryBytes = NodeOS.totalmem();
    // On Windows libuv returns GlobalMemoryStatusEx.ullAvailPhys, including standby memory.
    let availableMemoryBytes = NodeOS.freemem();
    let swap: HostSpaceUsage | null = null;
    if (platform === "linux") {
      const meminfo = parseLinuxMeminfo(yield* readFile("/proc/meminfo"));
      availableMemoryBytes = meminfo.availableMemoryBytes ?? availableMemoryBytes;
      swap = meminfo.swap;
    } else if (platform === "darwin") {
      const [vmStat, swapUsage] = yield* Effect.all(
        [
          readCommand("/usr/bin/vm_stat", []),
          readCommand("/usr/sbin/sysctl", ["-n", "vm.swapusage"]),
        ],
        { concurrency: "unbounded" },
      );
      availableMemoryBytes = darwinAvailableMemory(vmStat) ?? availableMemoryBytes;
      swap = parseDarwinSwapUsage(swapUsage);
    }
    const memoryMax = cgroup
      ? cgroupNumber(yield* readFile(`${cgroup}/memory.max`), /^(\d+)$/m)
      : null;
    const memoryCurrent =
      memoryMax === null
        ? null
        : cgroupNumber(yield* readFile(`${cgroup}/memory.current`), /^(\d+)$/m);
    // Without usage, a capped total would read as a near-empty cgroup; keep host values instead.
    if (memoryMax !== null && memoryCurrent !== null) {
      totalMemoryBytes = Math.min(totalMemoryBytes, memoryMax);
      // inactive_file is page cache the kernel reclaims before hitting memory.max.
      const stat = yield* readFile(`${cgroup}/memory.stat`);
      const reclaimable = cgroupNumber(stat, /^inactive_file (\d+)$/m) ?? 0;
      availableMemoryBytes = Math.min(
        availableMemoryBytes,
        memoryMax - (memoryCurrent - reclaimable),
      );
    }
    return {
      sampledAt: DateTime.toEpochMillis(yield* DateTime.now),
      cpuUtilization,
      cpuCount,
      availableMemoryBytes: Math.min(totalMemoryBytes, Math.max(0, availableMemoryBytes)),
      totalMemoryBytes,
      loadAverage: platform === "win32" ? null : loadAverage(),
      swap,
      disk: yield* readDisk,
      uptimeSeconds: Math.floor(NodeOS.uptime()),
    };
  });

  const cache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "host") => sample(),
    timeToLive: "5 seconds",
  });
  return HostResources.of({ read: Cache.get(cache, "host") });
});

export const layer = Layer.effect(HostResources, make());
