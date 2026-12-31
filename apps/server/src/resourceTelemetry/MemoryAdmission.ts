import * as NodeOS from "node:os";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  AutomatedStartMemoryGuard,
  MemoryHolder,
  MemoryPressureLevel,
  MemoryShortage,
} from "@t3tools/contracts/hostMemory";
import {
  isOrchestrationV2TerminalRunStatus,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  orchestrationV2RunAwaitsMemory,
} from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerSettings from "../serverSettings.ts";
import { parseVmStat } from "./HostResources.ts";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
// Fixed hard floor below which no automated start may run (not even bounded repair or no-model
// checks), regardless of adjustable reserve settings.
const HARD_FLOOR_COMPRESSOR_SHARE = 0.5;
const HARD_FLOOR_AVAILABLE_BYTES = 512 * MIB;

/** One look at a machine's memory, as raw as its probes gave it; a failed probe leaves its part out. */
export const MemorySample = Schema.Struct({
  platform: Schema.String,
  totalBytes: Schema.Number,
  /** `os.freemem()`: on Windows, free plus standby memory. */
  freeBytes: Schema.Number,
  vmStat: Schema.optional(Schema.String),
  /** `sysctl -n kern.memorystatus_vm_pressure_level`. */
  pressureLevel: Schema.optional(Schema.String),
  meminfo: Schema.optional(Schema.String),
});
export type MemorySample = typeof MemorySample.Type;

const decodeSampleJson = Schema.decodeUnknownOption(Schema.fromJsonString(MemorySample));

/** Takes a `MemorySample` with the device host's own Node, so its memory is judged, not this machine's. */
export const SAMPLE_SCRIPT = `const os = require("node:os");
const { spawnSync } = require("node:child_process");
const run = (command, args) => {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" });
  return result.status === 0 ? result.stdout : undefined;
};
const sample = { platform: process.platform, totalBytes: os.totalmem(), freeBytes: os.freemem() };
if (process.platform === "darwin") {
  sample.vmStat = run("/usr/bin/vm_stat", []);
  sample.pressureLevel = run("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]);
}
if (process.platform === "linux") {
  try { sample.meminfo = require("node:fs").readFileSync("/proc/meminfo", "utf8"); } catch {}
}
process.stdout.write(JSON.stringify(sample));`;

const PRESSURE_LEVELS: Readonly<Record<string, MemoryPressureLevel>> = {
  "1": "normal",
  "2": "warn",
  "4": "critical",
};

/**
 * Null while memory leaves room, or when the sample cannot tell: a failed probe never holds a start
 * back. On macOS only the compressor's share and the kernel's pressure level count. The pressure
 * level alone flaps back to normal between warn readings, so the share is what holds the gate shut.
 */
export function memoryShortage(
  sample: MemorySample,
  guard: AutomatedStartMemoryGuard,
): MemoryShortage | null {
  if (!guard.enabled || !(sample.totalBytes > 0)) return null;
  const totalBytes = Math.round(sample.totalBytes);
  if (sample.platform === "darwin") {
    const pressure = PRESSURE_LEVELS[sample.pressureLevel?.trim() ?? ""] ?? null;
    const pressing = pressure === "warn" || pressure === "critical" ? pressure : null;
    const pages = sample.vmStat === undefined ? null : parseVmStat(sample.vmStat);
    if (pages === null) {
      return pressing === null ? null : { kind: "pressure", totalBytes, pressure: pressing };
    }
    const compressorBytes = pages.occupiedByCompressor * pages.pageSize;
    const effectiveShareLimit = Math.min(guard.compressorShare, HARD_FLOOR_COMPRESSOR_SHARE);
    if (compressorBytes / totalBytes < effectiveShareLimit && pressing === null) return null;
    return {
      kind: "compressor",
      totalBytes,
      compressorBytes,
      compressorShareLimit: effectiveShareLimit,
      pressure,
    };
  }
  let available = sample.freeBytes;
  if (sample.platform === "linux") {
    // Linux free memory leaves out the page cache it reclaims on demand, so it is no stand-in.
    const memAvailableKiB = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(sample.meminfo ?? "")?.[1];
    if (memAvailableKiB === undefined) return null;
    available = Number(memAvailableKiB) * 1024;
  }
  if (!Number.isFinite(available) || available < 0) return null;
  const availableBytes = Math.round(available);
  const effectiveReserveBytes = Math.max(
    Math.round(guard.reserveGiB * GIB),
    HARD_FLOOR_AVAILABLE_BYTES,
  );
  if (availableBytes >= effectiveReserveBytes) return null;
  return { kind: "available", totalBytes, availableBytes, reserveBytes: effectiveReserveBytes };
}

/**
 * True when memory has crossed the fixed hard floor below which no automated start may run, not
 * even repair tasks or run-condition checks. Between the reserve and this floor, bounded repair
 * work may start while ordinary work waits.
 */
export function isBelowMemoryHardFloor(shortage: MemoryShortage): boolean {
  if (shortage.kind === "pressure") return shortage.pressure === "critical";
  if (shortage.kind === "compressor") {
    if (shortage.pressure === "critical") return true;
    if (!(shortage.totalBytes > 0)) return false;
    return shortage.compressorBytes / shortage.totalBytes >= HARD_FLOOR_COMPRESSOR_SHARE;
  }
  return shortage.availableBytes < HARD_FLOOR_AVAILABLE_BYTES;
}

/** Canonical classification for bounded repair exemptions (`broken_main` and `incident`). */
export function isRepairCapExemption(
  exemption: string | null | undefined,
): exemption is "broken_main" | "incident" {
  return exemption === "broken_main" || exemption === "incident";
}

/** True when a command or request carries any repair memory exemption flag or cap exemption. */
export function hasRepairMemoryExemption(input: {
  readonly repairMemoryExemption?: boolean | undefined;
  readonly capExemption?: string | null | undefined;
  readonly repoCapBypass?: string | null | undefined;
}): boolean {
  return (
    input.repairMemoryExemption === true ||
    isRepairCapExemption(input.capExemption) ||
    isRepairCapExemption(input.repoCapBypass)
  );
}

/** Fail-closed liveness check for a repair thread backed by its shell projection. */
export const isActiveRepairThread = <E>(
  getThreadShell: (threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null, E>,
  threadId: ThreadId,
): Effect.Effect<boolean> =>
  getThreadShell(threadId).pipe(
    Effect.map(
      (shell) =>
        shell !== null &&
        (shell.activeRunId !== null ||
          shell.status === "queued" ||
          shell.status === "preparing" ||
          shell.status === "starting" ||
          shell.status === "running" ||
          shell.status === "waiting"),
    ),
    // Fail-closed: retain the repair reservation when thread liveness cannot be proven inactive.
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("resource-telemetry.memory-admission.repair-liveness-check-failed", {
            resourceKind: "thread",
            resourceId: threadId,
            cause,
          }).pipe(Effect.as(true)),
    ),
  );

/** Fail-closed liveness check for an admitted repair run backed by its run projection. */
export const isActiveAdmittedRepairRun = <E>(
  getRun: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<Pick<OrchestrationV2Run, "status" | "memoryAdmission"> | undefined, E>,
  threadId: ThreadId,
  runId: RunId,
): Effect.Effect<boolean> =>
  getRun(threadId, runId).pipe(
    Effect.map(
      (run) =>
        run !== undefined &&
        !isOrchestrationV2TerminalRunStatus(run.status) &&
        run.status !== "queued" &&
        !orchestrationV2RunAwaitsMemory(run),
    ),
    // Fail-closed: retain the repair reservation when run liveness cannot be proven inactive.
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("resource-telemetry.memory-admission.repair-liveness-check-failed", {
            resourceKind: "run",
            threadId,
            resourceId: runId,
            cause,
          }).pipe(Effect.as(true)),
    ),
  );

const gib = (bytes: number) => `${Number((bytes / GIB).toFixed(1))} GiB`;

/** The reading in a sentence, for agents and logs. */
export function describeMemoryShortage(shortage: MemoryShortage): string {
  if (shortage.kind === "available") {
    return `${gib(shortage.availableBytes)} of ${gib(shortage.totalBytes)} is available, under the ${gib(shortage.reserveBytes)} reserve`;
  }
  if (shortage.kind === "pressure") return `memory pressure is ${shortage.pressure}`;
  const share = (shortage.compressorBytes / shortage.totalBytes).toFixed(2);
  const compressor = `the memory compressor occupies ${gib(shortage.compressorBytes)}, ${share} of ${gib(shortage.totalBytes)} (the limit is ${shortage.compressorShareLimit})`;
  return shortage.pressure === "warn" || shortage.pressure === "critical"
    ? `memory pressure is ${shortage.pressure}, and ${compressor}`
    : compressor;
}

// Reading memory starts processes on macOS, so a queue that waits on it takes a shortage as
// standing for this long before it reads memory again, however often it looks.
export const SHORTAGE_RECHECK_MS = 15_000;

interface HeldShortage {
  /** On the clock the reader was given. */
  readonly readAtMs: number;
  readonly shortage: MemoryShortage;
}

/**
 * Reads `shortage` for a queue that looks often: a shortage it finds stands, unread, until
 * `recheckMs` after it was read. Room is read again every time. `refresh` samples immediately and
 * updates (or clears) the cached shortage.
 */
export const holdShortage = (
  shortage: Effect.Effect<MemoryShortage | null>,
  recheckMs: number = SHORTAGE_RECHECK_MS,
) => {
  let held: HeldShortage | null = null;
  const read = Effect.fnUntraced(function* (nowMs: number) {
    if (held !== null && nowMs - held.readAtMs < recheckMs) return held;
    const found = yield* shortage;
    held = found === null ? null : { readAtMs: nowMs, shortage: found };
    return held;
  });
  const refresh = Effect.fnUntraced(function* (nowMs: number) {
    const found = yield* shortage;
    held = found === null ? null : { readAtMs: nowMs, shortage: found };
    return held;
  });
  return Object.assign(read, { refresh });
};

const UNIT_BYTES: Readonly<Record<string, number>> = {
  "": 1,
  B: 1,
  K: 1024,
  M: 1024 ** 2,
  G: 1024 ** 3,
  T: 1024 ** 4,
};

const largest = (holders: ReadonlyArray<MemoryHolder | null>): MemoryHolder | null =>
  holders.reduce<MemoryHolder | null>(
    (best, holder) =>
      holder !== null && (best === null || holder.bytes > best.bytes) ? holder : best,
    null,
  );

/** `top -l 1 -stats pid,mem,command` on macOS, whose MEM is the footprint, such as `9907M+`. */
export function parseTopLargestHolder(output: string): MemoryHolder | null {
  const lines = output.split("\n");
  const header = lines.findIndex((line) => /^\s*PID\s+MEM\s+COMMAND\b/.test(line));
  if (header === -1) return null;
  return largest(
    lines.slice(header + 1).map((line) => {
      const match = /^\s*(\d+)\s+(\d+(?:\.\d+)?)([BKMGT]?)[+-]?\s+(\S.*?)\s*$/.exec(line);
      if (match === null) return null;
      const bytes = Math.round(Number(match[2]) * UNIT_BYTES[match[3]!]!);
      return { pid: Number(match[1]), bytes, name: match[4]! };
    }),
  );
}

/** `<pid> <size> <name>` lines: Linux `ps` gives the size in KiB, the Windows probe in bytes. */
export function parseProcessListLargestHolder(
  output: string,
  unitBytes: number,
): MemoryHolder | null {
  return largest(
    output.split("\n").map((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
      if (match === null) return null;
      return { pid: Number(match[1]), bytes: Number(match[2]) * unitBytes, name: match[3]! };
    }),
  );
}

export interface RepairMemoryStartClaim {
  readonly admitted: boolean;
  /** Upgrades a healthy-memory start tracker into the exclusive low-memory slot if no other repair is busy. */
  readonly upgrade?: () => Effect.Effect<boolean>;
  /** True when another machine-wide repair (excluding this reservation) is starting or active. */
  readonly isOtherRepairBusy?: Effect.Effect<boolean>;
  /** Binds this in-flight reservation to a live resource and its liveness check. */
  readonly bind: <E = never>(
    resourceId: string,
    isStillActive?: (resourceId: string) => Effect.Effect<boolean, E>,
  ) => Effect.Effect<void>;
  /** Releases an unbound reservation on launch failure or abort (no-op after `bind`). */
  readonly release: Effect.Effect<void>;
}

interface RepairMemoryGateState {
  readonly starting: symbol | null;
  readonly healthyStarting: ReadonlySet<symbol>;
  readonly active: ReadonlyMap<string, () => Effect.Effect<boolean>>;
}

export const makeRepairStartGate = Effect.gen(function* () {
  const lock = yield* Semaphore.make(1);
  const stateRef = yield* Ref.make<RepairMemoryGateState>({
    starting: null,
    healthyStarting: new Set(),
    active: new Map(),
  });
  const wrapCheck = <E>(
    resourceId: string,
    check?: (id: string) => Effect.Effect<boolean, E>,
  ): (() => Effect.Effect<boolean>) =>
    check === undefined
      ? () => Effect.succeed(false)
      : () =>
          // Fail-closed: retain the holder when its liveness cannot be proven inactive.
          check(resourceId).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning(
                    "resource-telemetry.memory-admission.repair-liveness-check-failed",
                    {
                      resourceKind: "gate-holder",
                      resourceId,
                      cause,
                    },
                  ).pipe(Effect.as(true)),
            ),
          );

  // Untraced internal helpers: share the enclosing gate operation's span.
  const pruneActive = Effect.fnUntraced(function* (stopAtFirstActive: boolean) {
    const entries = [...(yield* Ref.get(stateRef)).active.entries()];
    if (entries.length === 0) return false;
    const inactive: Array<readonly [string, () => Effect.Effect<boolean>]> = [];
    let busy = false;
    for (const [resourceId, isStillActive] of entries) {
      const active = yield* isStillActive();
      if (active) {
        busy = true;
        if (stopAtFirstActive) break;
      } else {
        inactive.push([resourceId, isStillActive]);
      }
    }
    if (inactive.length > 0) {
      yield* Ref.update(stateRef, (state) => {
        const next = new Map(state.active);
        for (const [resourceId, check] of inactive) {
          if (next.get(resourceId) === check) next.delete(resourceId);
        }
        return { ...state, active: next };
      });
    }
    return busy;
  });

  const holderIsBusy = Effect.fnUntraced(function* (ignoreToken?: symbol) {
    const state = yield* Ref.get(stateRef);
    if (state.starting !== null && state.starting !== ignoreToken) return true;
    for (const token of state.healthyStarting) {
      if (token !== ignoreToken) return true;
    }
    return yield* pruneActive(true);
  });

  const isRepairBusy = lock.withPermits(1)(holderIsBusy());

  const withoutToken = (tokens: ReadonlySet<symbol>, token: symbol): ReadonlySet<symbol> => {
    if (!tokens.has(token)) return tokens;
    const next = new Set(tokens);
    next.delete(token);
    return next;
  };

  const makeClaim = <E>(
    token: symbol,
    defaultCheck?: (resourceId: string) => Effect.Effect<boolean, E>,
  ): RepairMemoryStartClaim => ({
    admitted: true,
    upgrade: Effect.fnUntraced(function* () {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const state = yield* Ref.get(stateRef);
          if (state.starting === token) return true;
          if (!state.healthyStarting.has(token)) return false;
          if (yield* holderIsBusy(token)) return false;
          yield* Ref.update(stateRef, (current) => {
            if (current.starting !== null || !current.healthyStarting.has(token)) return current;
            return {
              ...current,
              starting: token,
              healthyStarting: withoutToken(current.healthyStarting, token),
            };
          });
          return (yield* Ref.get(stateRef)).starting === token;
        }),
      );
    }),
    isOtherRepairBusy: lock.withPermits(1)(holderIsBusy(token)),
    bind: <BE = never>(
      resourceId: string,
      boundCheck?: (id: string) => Effect.Effect<boolean, BE>,
    ) => {
      const wrapped =
        boundCheck !== undefined
          ? wrapCheck(resourceId, boundCheck)
          : wrapCheck(resourceId, defaultCheck);
      return lock.withPermits(1)(
        Effect.gen(function* () {
          yield* pruneActive(false);
          yield* Ref.update(stateRef, (state) => {
            const holdsStarting = state.starting === token;
            const holdsHealthy = state.healthyStarting.has(token);
            if (!holdsStarting && !holdsHealthy) return state;
            const nextActive = new Map(state.active);
            nextActive.set(resourceId, wrapped);
            return {
              starting: holdsStarting ? null : state.starting,
              healthyStarting: withoutToken(state.healthyStarting, token),
              active: nextActive,
            };
          });
        }),
      );
    },
    release: Ref.update(stateRef, (state) => {
      const holdsStarting = state.starting === token;
      const holdsHealthy = state.healthyStarting.has(token);
      if (!holdsStarting && !holdsHealthy) return state;
      return {
        ...state,
        starting: holdsStarting ? null : state.starting,
        healthyStarting: withoutToken(state.healthyStarting, token),
      };
    }),
  });

  const trackActiveRepair = Effect.fn("MemoryAdmission.trackActiveRepair")(function* <E = never>(
    resourceId: string,
    isStillActive: (id: string) => Effect.Effect<boolean, E>,
  ) {
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        yield* pruneActive(false);
        const wrapped = wrapCheck(resourceId, isStillActive);
        yield* Ref.update(stateRef, (state) => {
          const next = new Map(state.active);
          next.set(resourceId, wrapped);
          return { ...state, active: next };
        });
      }),
    );
  });

  const trackRepairStart = Effect.fn("MemoryAdmission.trackRepairStart")(function* <
    E = never,
  >(input?: { readonly isStillActive?: (resourceId: string) => Effect.Effect<boolean, E> }) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const token = Symbol("repair-healthy-start");
        yield* Ref.update(stateRef, (state) => {
          const nextHealthy = new Set(state.healthyStarting);
          nextHealthy.add(token);
          return { ...state, healthyStarting: nextHealthy };
        });
        return makeClaim(token, input?.isStillActive);
      }),
    );
  });

  const claimRepairStart = Effect.fn("MemoryAdmission.claimRepairStart")(function* <
    E = never,
  >(input?: { readonly isStillActive?: (resourceId: string) => Effect.Effect<boolean, E> }) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        if (yield* holderIsBusy()) {
          return { admitted: false, bind: () => Effect.void, release: Effect.void };
        }
        const token = Symbol("repair-memory-start");
        yield* Ref.update(stateRef, (state) => ({ ...state, starting: token }));
        return makeClaim(token, input?.isStillActive);
      }),
    );
  });
  return { claimRepairStart, trackRepairStart, trackActiveRepair, isRepairBusy };
});

export class MemoryAdmission extends Context.Service<
  MemoryAdmission,
  {
    /** This machine's shortage, or null while an automated start may go ahead. */
    readonly shortage: Effect.Effect<MemoryShortage | null>;
    /** Another machine's shortage, sampled by running `node -e SAMPLE_SCRIPT` there. */
    readonly shortageOn: (
      runNode: (
        args: ReadonlyArray<string>,
      ) => Effect.Effect<{ readonly code: number; readonly stdout: string }>,
    ) => Effect.Effect<MemoryShortage | null>;
    /**
     * The process holding the most of this machine's memory, or null when the process list cannot
     * be read. Reading it starts a process that takes a second or more on macOS.
     */
    readonly largestHolder: Effect.Effect<MemoryHolder | null>;
    /**
     * Claims the single machine-wide concurrent repair slot permitted between the memory reserve
     * and the hard floor across scheduled, local MCP, and remote MCP starts.
     */
    readonly claimRepairStart?: <E = never>(input?: {
      readonly isStillActive?: (resourceId: string) => Effect.Effect<boolean, E>;
    }) => Effect.Effect<RepairMemoryStartClaim>;
    /** Tracks an in-flight repair started under healthy memory so a mid-launch drop into reserve counts it. */
    readonly trackRepairStart?: <E = never>(input?: {
      readonly isStillActive?: (resourceId: string) => Effect.Effect<boolean, E>;
    }) => Effect.Effect<RepairMemoryStartClaim>;
    /** Registers a repair started under healthy memory so a later drop into reserve counts it. */
    readonly trackActiveRepair?: <E = never>(
      resourceId: string,
      isStillActive: (resourceId: string) => Effect.Effect<boolean, E>,
    ) => Effect.Effect<void>;
    /** True while any machine-wide repair reservation is starting or bound to an active resource. */
    readonly isRepairBusy?: Effect.Effect<boolean>;
  }
>()("t3/resourceTelemetry/MemoryAdmission") {}

export type RepairMemoryAdmissionDecision =
  | {
      readonly admitted: true;
      readonly claim: RepairMemoryStartClaim | null;
      readonly shortage: MemoryShortage | null;
    }
  | { readonly admitted: false; readonly shortage: MemoryShortage };

/**
 * Single memory-admission policy across scheduled runs, MCP launches/delegations, and queued
 * memory admission: tracks healthy repair starts, admits one concurrent repair between reserve
 * and hard floor, and refuses below the hard floor or when another repair is busy.
 */
export const admitRepairMemoryStart = Effect.fn("MemoryAdmission.admitRepairMemoryStart")(
  function* <E = never>(input: {
    readonly admission: MemoryAdmission["Service"];
    readonly capExemption?: string | null | undefined;
    readonly liveShortage?: MemoryShortage | null | undefined;
    readonly existingClaim?: RepairMemoryStartClaim | null | undefined;
    readonly isOtherBusy?: Effect.Effect<boolean> | undefined;
    readonly isStillActive?: ((resourceId: string) => Effect.Effect<boolean, E>) | undefined;
  }) {
    const admitted = (
      claim: RepairMemoryStartClaim | null,
      shortage: MemoryShortage | null,
    ): RepairMemoryAdmissionDecision => ({ admitted: true, claim, shortage });
    const refused = (shortage: MemoryShortage): RepairMemoryAdmissionDecision => ({
      admitted: false,
      shortage,
    });
    const shortage =
      input.liveShortage === undefined ? yield* input.admission.shortage : input.liveShortage;
    const isRepair = isRepairCapExemption(input.capExemption);
    if (shortage === null) {
      if (input.existingClaim?.admitted === true) {
        return admitted(input.existingClaim, null);
      }
      if (isRepair && input.admission.trackRepairStart !== undefined) {
        const claim = yield* input.admission.trackRepairStart(
          input.isStillActive === undefined ? undefined : { isStillActive: input.isStillActive },
        );
        return admitted(claim, null);
      }
      return admitted(null, null);
    }
    if (!isRepair || isBelowMemoryHardFloor(shortage)) {
      return refused(shortage);
    }
    if (input.existingClaim?.admitted === true) {
      if (input.existingClaim.upgrade === undefined) {
        return admitted(input.existingClaim, shortage);
      }
      const otherBusy = input.isOtherBusy === undefined ? false : yield* input.isOtherBusy;
      if (!otherBusy && (yield* input.existingClaim.upgrade())) {
        return admitted(input.existingClaim, shortage);
      }
      return refused(shortage);
    }
    if (input.isOtherBusy !== undefined && (yield* input.isOtherBusy)) {
      return refused(shortage);
    }
    if (input.admission.claimRepairStart === undefined) {
      return admitted(null, shortage);
    }
    const claim = yield* input.admission.claimRepairStart(
      input.isStillActive === undefined ? undefined : { isStillActive: input.isStillActive },
    );
    return claim.admitted ? admitted(claim, shortage) : refused(shortage);
  },
);

const make = Effect.fn("makeMemoryAdmission")(function* (
  sampleHere: Effect.Effect<MemorySample>,
  largestHolderHere: Effect.Effect<MemoryHolder | null>,
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  // A setting that cannot be read never holds a start back either.
  const guard = settings.getSettings.pipe(
    Effect.map((current) => current.automatedStartMemoryGuard),
    Effect.tapError((cause) =>
      Effect.logWarning("Could not read the memory guard setting", { cause }),
    ),
    Effect.option,
  );
  const judge = Effect.fnUntraced(function* (sample: Effect.Effect<MemorySample | null>) {
    const current = yield* guard;
    if (Option.isNone(current) || !current.value.enabled) return null;
    const taken = yield* sample;
    return taken === null ? null : memoryShortage(taken, current.value);
  });
  const { claimRepairStart, trackRepairStart, trackActiveRepair, isRepairBusy } =
    yield* makeRepairStartGate;
  return MemoryAdmission.of({
    shortage: judge(sampleHere).pipe(Effect.withSpan("MemoryAdmission.shortage")),
    shortageOn: Effect.fn("MemoryAdmission.shortageOn")(function* (runNode) {
      return yield* judge(
        runNode(["-e", SAMPLE_SCRIPT]).pipe(
          Effect.map((result) =>
            result.code === 0 ? Option.getOrNull(decodeSampleJson(result.stdout)) : null,
          ),
          Effect.tap((sample) =>
            sample === null
              ? Effect.logWarning("Could not read a device host's memory")
              : Effect.void,
          ),
        ),
      );
    }),
    largestHolder: largestHolderHere.pipe(Effect.withSpan("MemoryAdmission.largestHolder")),
    claimRepairStart,
    trackRepairStart,
    trackActiveRepair,
    isRepairBusy,
  });
});

const probeThisMachine = Effect.fn("MemoryAdmission.probeThisMachine")(function* () {
  const platform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const probe = (command: string, args: ReadonlyArray<string>, timeout: Duration.Input) =>
    spawner
      .string(
        ChildProcess.make(command, args, {
          stdin: "ignore",
          stderr: "ignore",
          env: { LC_ALL: "C" },
          extendEnv: true,
          forceKillAfter: "1 second",
        }),
      )
      .pipe(
        Effect.timeout(timeout),
        Effect.tapError((cause) =>
          Effect.logWarning("Could not read this machine's memory", { command, cause }),
        ),
        Effect.orElseSucceed(() => undefined),
      );
  const holderProbe =
    platform === "darwin"
      ? {
          command: "/usr/bin/top",
          args: ["-l", "1", "-o", "mem", "-n", "5", "-stats", "pid,mem,command"],
          parse: parseTopLargestHolder,
        }
      : platform === "linux"
        ? {
            command: "ps",
            args: ["-A", "-o", "pid=,rss=,comm="],
            parse: (output: string) => parseProcessListLargestHolder(output, 1024),
          }
        : platform === "win32"
          ? {
              command: windowsPowerShellPath(hostEnv),
              args: [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 1 | ForEach-Object { "$($_.Id) $($_.WorkingSet64) $($_.ProcessName)" }',
              ],
              parse: (output: string) => parseProcessListLargestHolder(output, 1),
            }
          : null;
  const largestHolder =
    holderProbe === null
      ? Effect.succeed(null)
      : // PowerShell alone can take several seconds to start on a busy Windows machine.
        probe(holderProbe.command, holderProbe.args, "30 seconds").pipe(
          Effect.map((output) => (output === undefined ? null : holderProbe.parse(output))),
        );
  // A machine that is already swapping starts processes slowly, and a timeout admits the start.
  const sampleProbe = (command: string, args: ReadonlyArray<string>) =>
    probe(command, args, "5 seconds");
  const sample = Effect.gen(function* () {
    const base = { platform, totalBytes: NodeOS.totalmem(), freeBytes: NodeOS.freemem() };
    if (platform === "darwin") {
      const [vmStat, pressureLevel] = yield* Effect.all(
        [
          sampleProbe("/usr/bin/vm_stat", []),
          sampleProbe("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]),
        ],
        { concurrency: 2 },
      );
      return {
        ...base,
        ...(vmStat === undefined ? {} : { vmStat }),
        ...(pressureLevel === undefined ? {} : { pressureLevel }),
      };
    }
    if (platform === "linux") {
      const meminfo = yield* fs
        .readFileString("/proc/meminfo")
        .pipe(Effect.orElseSucceed(() => undefined));
      return meminfo === undefined ? base : { ...base, meminfo };
    }
    return base;
  });
  return { sample, largestHolder };
});

export const layer = Layer.effect(
  MemoryAdmission,
  Effect.gen(function* () {
    const here = yield* probeThisMachine();
    return yield* make(here.sample, here.largestHolder);
  }),
);

/** Tests: this machine always reads `sample`, judged by the setting in place. */
export const layerFromSample = (sample: MemorySample, holder: MemoryHolder | null = null) =>
  Layer.effect(MemoryAdmission, make(Effect.succeed(sample), Effect.succeed(holder)));

/** Tests: every machine reports `shortage`; the default admits every start. */
export const layerTest = (
  shortage: MemoryShortage | null = null,
  holder: MemoryHolder | null = null,
) =>
  Layer.effect(
    MemoryAdmission,
    Effect.gen(function* () {
      const { claimRepairStart, trackRepairStart, trackActiveRepair, isRepairBusy } =
        yield* makeRepairStartGate;
      return MemoryAdmission.of({
        shortage: Effect.succeed(shortage),
        shortageOn: Effect.fn("MemoryAdmission.shortageOn")(() => Effect.succeed(shortage)),
        largestHolder: Effect.succeed(holder),
        claimRepairStart,
        trackRepairStart,
        trackActiveRepair,
        isRepairBusy,
      });
    }),
  );
