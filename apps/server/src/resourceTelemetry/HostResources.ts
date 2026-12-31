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
import * as Schema from "effect/Schema";
import { landingCheckoutsRoot } from "@t3tools/shared/machineCheckPolicy";
import * as Path from "effect/Path";
import {
  claimWorkspaceCapacity,
  workspaceDemand,
  type WorkspaceOperation,
  type WorkspaceClaims,
} from "@t3tools/shared/workspaceCapacity";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import { DiskSpaceCheckError } from "../persistence/DatabaseMaintenance.ts";

class WorkspaceCapacityCheckError extends Schema.TaggedError<WorkspaceCapacityCheckError>()(
  "WorkspaceCapacityCheckError",
  { cause: Schema.Defect() },
) {}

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
  readonly rollbackBytes?: number;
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
const WORKSPACE_CLAIM_TIMEOUT = "10 seconds";
const ledgerFolders = new WeakMap<StatFs, string>();
export const layerWorkspaceStatFs = Layer.effect(
  WorkspaceStatFs,
  Effect.gen(function* () {
    const env = yield* HostProcess.Environment;
    const home = yield* HostProcess.HomeDirectory;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const statfs: StatFs = async (target) => {
      const stats = await NodeFSP.statfs(target);
      const { dev } = await NodeFSP.stat(target, { bigint: true });
      return {
        blocks: stats.blocks,
        bsize: stats.bsize,
        bavail: stats.bavail,
        volumeId: String(dev),
      };
    };
    ledgerFolders.set(statfs, path.join(landingCheckoutsRoot(home, env, platform), "capacity"));
    return statfs;
  }),
);

// A third probe can measure a healthy drive even with two hung mounts. Retain one of
// libuv's four default workers for other I/O until native completions free a slot.
const PROBE_LIMIT = 3;
function makeProbePool(statfs: StatFs) {
  const inFlight = new Map<string, ReturnType<StatFs>>();
  const available = Latch.makeUnsafe(true);
  const probe = (path: string): Effect.Effect<Awaited<ReturnType<StatFs>>, DiskSpaceCheckError> =>
    Effect.tryPromise({
      try: (): Promise<Awaited<ReturnType<StatFs>> | null> => {
        const pending = inFlight.get(path);
        if (pending) return pending;
        if (inFlight.size >= PROBE_LIMIT) return Promise.resolve(null);
        const read = statfs(path).finally(() => {
          inFlight.delete(path);
          available.openUnsafe();
        });
        inFlight.set(path, read);
        if (inFlight.size >= PROBE_LIMIT) available.closeUnsafe();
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

// Nothing exists below a file either; POSIX says so with ENOTDIR.
const isMissingPath = ({ cause }: DiskSpaceCheckError) =>
  cause instanceof Error &&
  "code" in cause &&
  (cause.code === "ENOENT" || cause.code === "ENOTDIR");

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

/** Free space on the nearest existing directory's drive, or null if unavailable within a second. */
export function makeDiskSpaceReader(statfs: StatFs = NodeFSP.statfs) {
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
  return (
    path: string,
    dirname?: Path.Path["dirname"],
  ): Effect.Effect<(HostSpaceUsage & WorkspaceVolume) | null> =>
    read(path, dirname).pipe(
      Effect.timeout("1 second"),
      Effect.map(({ blocks, bsize, bavail, volumeId, rollbackBytes, reservationBytes }) => {
        const usage = bsize > 0 && blocks > 0 ? spaceUsage(blocks * bsize, bavail * bsize) : null;
        return usage === null || volumeId === undefined
          ? usage
          : {
              ...usage,
              volumeId,
              ...(rollbackBytes === undefined ? {} : { rollbackBytes }),
              ...(reservationBytes === undefined ? {} : { reservationBytes }),
            };
      }),
      Effect.catch((cause) =>
        Effect.logWarning("Could not read disk space", { reason: cause._tag }).pipe(
          Effect.as(null),
        ),
      ),
    );
}

export interface DiskShortage {
  readonly volume: "repository" | "worktree";
  readonly freeBytes: number;
  readonly rollbackBytes?: number;
  readonly reservedBytes?: number;
  readonly unavailable?: true;
}

export function describeDiskShortage(
  { volume, freeBytes, rollbackBytes = 0, reservedBytes = 0, unavailable }: DiskShortage,
  retry: "manual" | "automatic" = "manual",
) {
  const gib = (bytes: number) => Math.ceil((bytes / GIB) * 100) / 100;
  if (retry === "automatic")
    return unavailable
      ? `This request will retry automatically when space on the ${volume} volume can be verified.`
      : `This request will retry automatically when the ${volume} volume has at least ${gib(reservedBytes + rollbackBytes)} GiB free.`;
  if (unavailable)
    return `Could not verify space on the ${volume} volume. Check the volume and retry.`;
  return `The ${volume} volume has ${freeBytes} bytes free. The operation and other active work need ${gib(reservedBytes)} GiB plus ${gib(rollbackBytes)} GiB for rollback. Free up space and retry.`;
}

interface VolumeBudget {
  generation: number;
  active: number;
  readonly samples: number[];
}

interface DiskReservation {
  holders: number;
  readonly leases: WorkspaceClaims;
  readonly claims: Map<
    VolumeBudget,
    {
      readonly generation: number;
      readonly before: number;
      readonly read: Effect.Effect<(HostSpaceUsage & WorkspaceVolume) | null>;
      readonly id: string;
    }
  >;
}

const budgets = new WeakMap<
  StatFs,
  {
    readonly volumes: Map<string, VolumeBudget>;
    readonly local: Map<string, number>;
  }
>();
const currentReservation = Context.Reference<DiskReservation | undefined>(
  "t3/resourceTelemetry/WorkspaceDiskReservation",
  { defaultValue: () => undefined },
);

const acquireReservation = Effect.map(currentReservation, (current) => {
  const reservation: DiskReservation =
    current && current.holders > 0 ? current : { holders: 0, claims: new Map(), leases: new Map() };
  reservation.holders++;
  return reservation;
});

const releaseReservationClaims = (reservation: DiskReservation) =>
  Effect.suspend(() => {
    for (const budget of reservation.claims.keys()) budget.active--;
    reservation.claims.clear();
    // Every scheduled run ends here, most without a claim. Those must not wait.
    if (reservation.leases.size === 0) return Effect.void;
    return Effect.promise(() => {
      const released = Array.from(reservation.leases.values(), (lease) => lease.release());
      reservation.leases.clear();
      return Promise.all(released);
    });
  });

const releaseReservation = (reservation: DiskReservation) =>
  Effect.suspend(() =>
    --reservation.holders > 0 ? Effect.void : releaseReservationClaims(reservation),
  );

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
  yield* releaseReservationClaims(reservation);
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
  const book = budgets.get(statfs) ?? {
    volumes: new Map<string, VolumeBudget>(),
    local: new Map<string, number>(),
  };
  budgets.set(statfs, book);
  const readDisk = makeDiskSpaceReader(statfs);
  return Effect.fn("HostResources.checkWorkspaceDisk")(function* (
    repository: string | ReadonlyArray<string>,
    worktree?: string,
    request:
      | number
      | "existing"
      | {
          readonly operation: WorkspaceOperation;
          readonly peakBytes?: number;
          readonly rollbackBytes?: number;
        } = 1,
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
    const count = typeof request === "number" ? request : 1;
    const operation =
      typeof request === "object"
        ? request.operation
        : request === "existing"
          ? request
          : roots.length === 0
            ? "setup"
            : "checkout";
    const unavailable = (volume: DiskShortage["volume"]): DiskShortage => ({
      volume,
      freeBytes: 0,
      unavailable: true,
    });
    const byVolume = new Map<
      string,
      {
        id: string;
        freeBytes: number;
        volume: DiskShortage["volume"];
        read: (typeof reads)[number]["read"];
        space: HostSpaceUsage & WorkspaceVolume;
      }
    >();
    for (const [index, space] of spaces.entries()) {
      const { volume, read } = reads[index]!;
      if (space === null) {
        if (operation !== "existing") return unavailable(volume);
        continue;
      }
      const id = space.volumeId ?? String(index);
      const previous = byVolume.get(id);
      const freeBytes = Math.min(previous?.freeBytes ?? Infinity, space.availableBytes);
      byVolume.set(id, { id, freeBytes, volume, read, space });
    }
    if (byVolume.size === 0) return null;
    const readDemands = Effect.try({
      try: () =>
        Array.from(byVolume.values(), (input) => {
          const { id, space, volume } = input;
          const budget = book.volumes.get(id) ?? { active: 0, generation: 0, samples: [] };
          book.volumes.set(id, budget);
          const samples = budget.samples.toSorted((a, b) => a - b);
          const p90 = samples[Math.ceil(samples.length * 0.9) - 1];
          const kind = volume === "repository" && worktree !== undefined ? "metadata" : operation;
          const overrides =
            typeof request === "object" && kind !== "metadata" ? request : undefined;
          const learned = kind === "setup" || kind === "checkout" ? p90 : undefined;
          const demand =
            kind === "existing"
              ? workspaceDemand(kind)
              : workspaceDemand(
                  kind,
                  count,
                  overrides?.peakBytes ?? space.reservationBytes ?? learned,
                  overrides?.rollbackBytes ?? space.rollbackBytes,
                );
          return { ...input, ...demand, budget, kind };
        }),
      catch: (cause) => new WorkspaceCapacityCheckError({ cause }),
    });
    const claim = Effect.fnUntraced(function* (reservation: DiskReservation | undefined) {
      const demands = yield* readDemands;
      const refusal = yield* Effect.tryPromise({
        try: (signal) =>
          claimWorkspaceCapacity(
            demands,
            reservation?.leases,
            ledgerFolders.get(statfs),
            book.local,
            signal,
          ),
        catch: (cause) => new WorkspaceCapacityCheckError({ cause }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: WORKSPACE_CLAIM_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new WorkspaceCapacityCheckError({ cause: "The disk did not answer in time" }),
            ),
        }),
      );
      if (refusal) {
        const { volume, freeBytes, rollbackBytes } = refusal.demand;
        return { volume, freeBytes, rollbackBytes, reservedBytes: refusal.reservedBytes };
      }
      if (reservation) {
        for (const { budget, kind, id, read, freeBytes } of demands) {
          if (reservation.claims.has(budget)) {
            if (count > 1) budget.generation++;
            continue;
          }
          budget.generation++;
          reservation.claims.set(budget, {
            before: freeBytes,
            read,
            id,
            generation:
              budget.active > 0 || count > 1 || kind === "metadata" ? -1 : budget.generation,
          });
          budget.active++;
        }
      }
      return null;
    });
    const current = yield* currentReservation;
    // Holding the reservation through its own claim keeps the last holder from releasing it halfway.
    const result = yield* (
      current && current.holders > 0
        ? withWorkspaceDiskReservation(Effect.flatMap(currentReservation, claim))
        : claim(undefined)
    ).pipe(
      Effect.catch((error) =>
        Effect.logError("Could not verify workspace disk reservations", {
          cause: error.cause,
          operation,
          folder: ledgerFolders.get(statfs),
        }).pipe(Effect.as(operation === "existing" ? null : unavailable(reads[0]!.volume))),
      ),
    );
    return result;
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
