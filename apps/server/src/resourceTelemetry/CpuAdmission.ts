import * as NodeOS from "node:os";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import { AGENT_NICE_INCREMENT } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { startYieldingNiceSample, type YieldingNiceTimeUnreadable } from "./YieldingNiceTime.ts";
import { readDarwinProcesses, startYieldingNiceSampleDarwin } from "./YieldingNiceTimeDarwin.ts";

/**
 * The busy share per core at and above which a new `t3_command_run` command waits. It is the
 * limit agent-config's Machine health `cpu-overload` check uses (`tools/cpu-gate.mjs`).
 */
export const CPU_BUSY_SHARE_LIMIT = 0.95;

/** How long one reading watches the CPUs: the two `os.cpus()` samples it compares are this far apart. */
const CPU_SAMPLE_WINDOW = Duration.millis(500);

/** How long a reading stands, so a burst of commands shares one instead of each waiting a window. */
const CPU_READING_TTL = Duration.seconds(2);

/** The cumulative CPU times `os.cpus()` reports for each core, summed over its states. */
export interface CpuTimes {
  readonly idle: number;
  /** Time of processes running niced (nice above 0); always 0 on macOS, which counts it as user. */
  readonly nice: number;
  readonly user: number;
  readonly total: number;
}

/** The host counter that lower-priority work's user time lands in. */
export type YieldingCounter = "nice" | "user";

/** CPU time a lower-priority work sample saw, and the host counter that time must fit in. */
export interface YieldingTime {
  readonly ms: number;
  readonly within: YieldingCounter;
}

/** Starts a sample of lower-priority work; its `elapsed` is that work's CPU milliseconds since. */
export interface YieldingSample {
  readonly start: Effect.Effect<
    { readonly elapsed: Effect.Effect<number, YieldingNiceTimeUnreadable> },
    YieldingNiceTimeUnreadable
  >;
  readonly within: YieldingCounter;
}

export interface CpuSaturation {
  /** The share of the CPUs' time that a new command would have to compete with. */
  readonly busyShare: number;
  readonly nicedShare: number;
  /** The part of total CPU time attributed to threads below the new command's priority. */
  readonly excludedShare: number;
  readonly limit: number;
  readonly cores: number;
}

/** From this niced share on, the queued message names it. */
const NICED_SHARE_WORTH_NAMING = 0.1;

/** `os.cpus()` as one core's idle, nice and total ticks each, the form the share is computed from. */
export const cpuTimesOf = (cpus: ReadonlyArray<NodeOS.CpuInfo>): ReadonlyArray<CpuTimes> =>
  cpus.map(({ times }) => ({
    idle: times.idle,
    nice: times.nice,
    user: times.user,
    total: times.user + times.nice + times.sys + times.idle + times.irq,
  }));

/**
 * Shares of total CPU time in the sample window. Time no sample attributed to lower-priority work
 * stays busy, and so does attributed time beyond the host counter that work's time lands in.
 */
export function cpuShares(
  before: ReadonlyArray<CpuTimes>,
  after: ReadonlyArray<CpuTimes>,
  yielding: YieldingTime = { ms: 0, within: "nice" },
) {
  if (before.length === 0 || before.length !== after.length) return null;
  let idle = 0;
  let nice = 0;
  let user = 0;
  let total = 0;
  for (const [index, start] of before.entries()) {
    idle += after[index]!.idle - start.idle;
    nice += after[index]!.nice - start.nice;
    user += after[index]!.user - start.user;
    total += after[index]!.total - start.total;
  }
  if (!(total > 0) || idle < 0 || nice < 0 || user < 0) return null;
  const yieldable = yielding.within === "nice" ? nice : user;
  const excluded = Math.min(yieldable, Math.max(0, yielding.ms));
  const clamp = (share: number) => Math.min(1, Math.max(0, share));
  return {
    busyShare: clamp((total - idle - excluded) / total),
    nicedShare: clamp(nice / total),
    excludedShare: clamp(excluded / total),
    yieldableShare: clamp(yieldable / total),
  };
}

/**
 * Whether this machine's CPUs are saturated; only `t3_command_run` holds work on it. `delegate_task`
 * refuses on memory instead of queueing, so refusing on CPU would fail a task that only needs to
 * wait out a burst. The chat-resume queue starts one run at a time, and its work reaches the CPU
 * through commands, which this holds.
 */
export class CpuAdmission extends Context.Service<
  CpuAdmission,
  {
    /** The saturation, or null while the CPUs have room or cannot be read. */
    readonly saturation: Effect.Effect<CpuSaturation | null>;
  }
>()("t3/resourceTelemetry/CpuAdmission") {}

export const make = Effect.fn("CpuAdmission.make")(function* (
  sample: Effect.Effect<ReadonlyArray<CpuTimes>>,
  options: {
    readonly limit?: number;
    readonly window?: Duration.Duration;
    readonly ttl?: Duration.Duration;
    readonly yielding?: YieldingSample;
  } = {},
) {
  const limit = options.limit ?? CPU_BUSY_SHARE_LIMIT;
  const window = options.window ?? CPU_SAMPLE_WINDOW;
  const ttlMs = Duration.toMillis(options.ttl ?? CPU_READING_TTL);
  const reading = yield* Semaphore.make(1);
  let last: { readonly atMs: number; readonly saturation: CpuSaturation | null } | null = null;
  let yieldingReadFailing = false;
  const yielding = options.yielding;
  const yieldingMs = yielding?.start.pipe(
    Effect.flatMap(({ elapsed }) => Effect.sleep(window).pipe(Effect.andThen(elapsed))),
    Effect.tap(() => Effect.sync(() => void (yieldingReadFailing = false))),
    Effect.catch((cause) => {
      // One warning per outage while queued commands repeat the reading.
      const log = yieldingReadFailing ? Effect.logDebug : Effect.logWarning;
      yieldingReadFailing = true;
      return log("CPU admission cannot read lower-priority work, so its time counts as busy", {
        cause,
      }).pipe(Effect.as(null));
    }),
  );
  const read = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (last !== null && now - last.atMs < ttlMs) return last.saturation;
    const before = yield* sample;
    yield* Effect.sleep(window);
    const after = yield* sample;
    const within = yielding?.within ?? "nice";
    let shares = cpuShares(before, after, { ms: 0, within });
    // Idle hosts and loads with no time in the yielding counter need only the per-core samples.
    if (
      yieldingMs !== undefined &&
      shares !== null &&
      shares.busyShare >= limit &&
      shares.yieldableShare > 0
    ) {
      const elapsed = yield* yieldingMs;
      if (elapsed !== null) {
        shares = cpuShares(after, yield* sample, { ms: elapsed, within }) ?? shares;
      }
    }
    const saturation: CpuSaturation | null =
      shares !== null && shares.busyShare >= limit
        ? {
            busyShare: shares.busyShare,
            nicedShare: shares.nicedShare,
            excludedShare: shares.excludedShare,
            limit,
            cores: after.length,
          }
        : null;
    last = { atMs: yield* Clock.currentTimeMillis, saturation };
    return saturation;
  });
  return CpuAdmission.of({
    // Concurrent callers queue behind the one reading and then share its result.
    saturation: reading.withPermits(1)(read).pipe(Effect.withSpan("CpuAdmission.saturation")),
  });
});

/**
 * AgentScope launches commands at the server's nice level plus its increment. Only work with a
 * higher nice value can provide room: Linux threads read from /proc, macOS processes from ps.
 * Other platforms keep the aggregate busy reading.
 */
export const layer = Layer.effect(
  CpuAdmission,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const sample = Effect.sync(() => cpuTimesOf(NodeOS.cpus()));
    const commandNice = () => NodeOS.getPriority() + AGENT_NICE_INCREMENT;
    if (platform === "linux") {
      return yield* make(sample, {
        yielding: {
          within: "nice",
          start: Effect.suspend(() => startYieldingNiceSample(commandNice())),
        },
      });
    }
    if (platform === "darwin") {
      const readProcesses = yield* readDarwinProcesses;
      return yield* make(sample, {
        yielding: {
          within: "user",
          start: Effect.suspend(() => startYieldingNiceSampleDarwin(commandNice(), readProcesses)),
        },
      });
    }
    return yield* make(sample);
  }),
);

/** Tests: the CPUs always read `saturation`; the default has room. */
export const layerTest = (saturation: CpuSaturation | null = null) =>
  Layer.succeed(CpuAdmission, CpuAdmission.of({ saturation: Effect.succeed(saturation) }));

/** The reading in a sentence, for agents and logs. */
export const describeCpuSaturation = ({
  busyShare,
  nicedShare,
  excludedShare,
  limit,
  cores,
}: CpuSaturation) => {
  const niced = nicedShare >= NICED_SHARE_WORTH_NAMING;
  const lowerPriority = [
    ...(niced ? [`${nicedShare.toFixed(2)} niced`] : []),
    ...(niced || excludedShare > 0
      ? [`${excludedShare.toFixed(2)} excluded from the busy share as lower-priority work`]
      : []),
  ];
  return (
    `the CPUs are ${busyShare.toFixed(2)} busy across ${cores} ${cores === 1 ? "core" : "cores"}, at or over the ${limit} limit` +
    (lowerPriority.length === 0 ? "" : ` (${lowerPriority.join(", ")})`)
  );
};
