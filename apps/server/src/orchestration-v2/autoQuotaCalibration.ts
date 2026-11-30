import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { usageAccountKey } from "@t3tools/provider-core/server/usageLimits";

export function autoQuotaSeriesKey(
  definitionKey: string,
  selection: ModelSelection,
  workClass: string,
): string {
  const options = (selection.options ?? [])
    .map(({ id, value }) => [id, value] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return usageAccountKey(JSON.stringify([definitionKey, selection.model, options, workClass]))!;
}

/** Storage partitions a series by entitlement generation, native pool definition, model, options and work class. */
export interface AutoQuotaInterval {
  readonly series: string;
  readonly before: {
    readonly atMs: number;
    readonly usedPercent: number;
    readonly resetAtMs: number | null;
  };
  readonly after: {
    readonly atMs: number;
    readonly usedPercent: number;
    readonly resetAtMs: number | null;
  };
  /** Only unique, charged turns of this work class count. Interrupted turns can incur a charge. */
  readonly flexibleTurns: number;
  readonly pinnedTurns: number;
  readonly otherFixedActivity: boolean;
  /** False for missing starts, overlapping unresolved requests or flexible work of an unpriced class. */
  readonly localCoverageComplete: boolean;
  /** Earliest participating native start; the observed charge arrived no later than the after read. */
  readonly earliestStartMs: number | null;
}

export interface AutoQuotaCalibration {
  readonly series: string;
  readonly percentPerTurn: number;
  readonly fixedTurnsPerHour: number | null;
  readonly chargeDelayMs: number | null;
  readonly intervals: number;
}

export interface AutoQuotaMeterRead {
  readonly definitionKey: string;
  readonly atMs: number;
  readonly usedPercent: number;
  readonly resetAtMs: number | null;
}

export interface AutoQuotaTurnCharge {
  readonly id: string;
  readonly series: string | null;
  readonly flexible: boolean;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
}

/** The caller supplies every possibly applicable turn on the entitlement, including other work classes. */
export function autoQuotaChargeIntervals(input: {
  readonly definitionKey: string;
  readonly series: string;
  readonly samples: readonly AutoQuotaMeterRead[];
  readonly turns: readonly AutoQuotaTurnCharge[];
  readonly coveredSinceMs: number;
  readonly nowMs: number;
}): AutoQuotaInterval[] {
  const reads = new Map<number, AutoQuotaMeterRead | null>();
  for (const read of input.samples) {
    if (
      read.definitionKey !== input.definitionKey ||
      read.atMs < input.coveredSinceMs ||
      read.atMs > input.nowMs
    )
      continue;
    const prior = reads.get(read.atMs);
    reads.set(
      read.atMs,
      prior === undefined ||
        (prior?.usedPercent === read.usedPercent && prior.resetAtMs === read.resetAtMs)
        ? read
        : null,
    );
  }
  const ordered = [...reads.entries()].sort(([a], [b]) => a - b);
  const turns = new Map<string, AutoQuotaTurnCharge>();
  const conflicting = new Set<string>();
  for (const turn of input.turns) {
    const previous = turns.get(turn.id);
    if (
      previous &&
      (previous.series !== turn.series ||
        previous.flexible !== turn.flexible ||
        previous.startedAtMs !== turn.startedAtMs ||
        previous.endedAtMs !== turn.endedAtMs)
    )
      conflicting.add(turn.id);
    turns.set(turn.id, turn);
  }
  if (conflicting.size) return [];
  const sortedTurns = [...turns.values()].sort((a, b) => a.startedAtMs - b.startedAtMs);
  const active = new Map<string, AutoQuotaTurnCharge>();
  let nextTurn = 0;
  const intervals: AutoQuotaInterval[] = [];
  for (let i = 1; i < ordered.length; i++) {
    const before = ordered[i - 1]![1];
    const after = ordered[i]![1];
    if (!before || !after) continue;
    let flexibleTurns = 0,
      pinnedTurns = 0;
    let localCoverageComplete = true,
      otherFixedActivity = false;
    let earliestStartMs: number | null = null;
    while (nextTurn < sortedTurns.length && sortedTurns[nextTurn]!.startedAtMs < after.atMs) {
      const turn = sortedTurns[nextTurn++]!;
      active.set(turn.id, turn);
    }
    for (const turn of active.values()) {
      if (turn.endedAtMs !== null && turn.endedAtMs <= before.atMs) {
        active.delete(turn.id);
        continue;
      }
      if (
        turn.startedAtMs < before.atMs ||
        turn.endedAtMs === null ||
        turn.endedAtMs > after.atMs ||
        turn.endedAtMs < turn.startedAtMs
      )
        localCoverageComplete = false;
      if (turn.series !== input.series) {
        if (turn.flexible) localCoverageComplete = false;
        else otherFixedActivity = true;
      } else if (turn.flexible) flexibleTurns++;
      else pinnedTurns++;
      earliestStartMs = Math.min(earliestStartMs ?? turn.startedAtMs, turn.startedAtMs);
    }
    intervals.push({
      series: input.series,
      before,
      after,
      flexibleTurns,
      pinnedTurns,
      otherFixedActivity,
      localCoverageComplete,
      earliestStartMs,
    });
  }
  return intervals;
}

/** A drop over a quiet boundary proves at least that much refill; it does not prove a full renewal. */
export function observedAutoQuotaRefill(
  series: string,
  history: readonly AutoQuotaInterval[],
  sinceMs: number,
  nowMs: number,
): number | null {
  const drops = new Map<number, number>();
  for (const r of history) {
    const reset = r.before.resetAtMs;
    if (
      r.series !== series ||
      !r.localCoverageComplete ||
      r.otherFixedActivity ||
      r.flexibleTurns + r.pinnedTurns !== 0 ||
      reset === null ||
      r.after.resetAtMs === null ||
      r.after.resetAtMs <= reset ||
      r.before.atMs < sinceMs ||
      r.before.atMs >= reset ||
      r.after.atMs < reset ||
      r.after.atMs > nowMs ||
      reset - r.before.atMs > 10 * 60_000 ||
      r.after.atMs - reset > 10 * 60_000 ||
      r.before.usedPercent > 100 ||
      r.after.usedPercent < 0 ||
      r.before.usedPercent <= r.after.usedPercent
    )
      continue;
    const drop = r.before.usedPercent - r.after.usedPercent;
    drops.set(reset, Math.min(drops.get(reset) ?? drop, drop));
  }
  return drops.size >= 2 ? Math.min(...drops.values()) : null;
}

function median(values: number[]): number {
  const ordered = values.toSorted((a, b) => a - b);
  return (
    (ordered[Math.floor((ordered.length - 1) / 2)]! + ordered[Math.floor(ordered.length / 2)]!) / 2
  );
}

export function estimateAutoQuotaConsumption(
  series: string,
  history: readonly AutoQuotaInterval[],
  sinceMs: number,
  nowMs: number,
): AutoQuotaCalibration | null {
  const intervals = history
    .filter(
      ({ series: key, before, after, localCoverageComplete, flexibleTurns, pinnedTurns }) =>
        key === series &&
        localCoverageComplete &&
        Number.isSafeInteger(flexibleTurns) &&
        flexibleTurns >= 0 &&
        Number.isSafeInteger(pinnedTurns) &&
        pinnedTurns >= 0 &&
        before.atMs >= sinceMs &&
        after.atMs > before.atMs &&
        after.atMs <= nowMs &&
        before.resetAtMs !== null &&
        before.resetAtMs === after.resetAtMs &&
        after.atMs < before.resetAtMs &&
        before.usedPercent >= 0 &&
        after.usedPercent >= before.usedPercent &&
        after.usedPercent < 100,
    )
    .toSorted((a, b) => a.before.atMs - b.before.atMs || a.after.atMs - b.after.atMs);
  let end = -Infinity;
  const unique = intervals.filter((interval) => {
    if (interval.before.atMs < end) return false;
    end = interval.after.atMs;
    return true;
  });
  const costs = unique.flatMap((r) => {
    const count = r.flexibleTurns + r.pinnedTurns;
    const delta = r.after.usedPercent - r.before.usedPercent;
    return count > 0 && delta > 0 && !r.otherFixedActivity ? [delta / count] : [];
  });
  if (costs.length < 3) return null;
  const center = median(costs);
  const consistent = costs.filter((value) => value >= center / 2 && value <= 2 * center);
  if (consistent.length < 3 || consistent.length < 0.75 * costs.length) return null;
  const percentPerTurn = median(consistent);
  let fixedPercent = 0;
  let durationMs = 0;
  const delays: number[] = [];
  for (const r of unique) {
    const delta = r.after.usedPercent - r.before.usedPercent;
    durationMs += r.after.atMs - r.before.atMs;
    fixedPercent += Math.max(0, delta - r.flexibleTurns * percentPerTurn);
    if (
      delta > 0 &&
      !r.otherFixedActivity &&
      r.flexibleTurns + r.pinnedTurns === 1 &&
      r.earliestStartMs !== null &&
      r.earliestStartMs >= r.before.atMs &&
      r.earliestStartMs <= r.after.atMs
    ) {
      delays.push(r.after.atMs - r.earliestStartMs);
    }
  }
  delays.sort((a, b) => a - b);
  return {
    series,
    percentPerTurn,
    fixedTurnsPerHour:
      durationMs >= 30 * 60_000 ? ((fixedPercent / percentPerTurn) * 3_600_000) / durationMs : null,
    chargeDelayMs: delays.length >= 3 ? delays[Math.ceil(delays.length * 0.9) - 1]! : null,
    intervals: consistent.length,
  };
}
