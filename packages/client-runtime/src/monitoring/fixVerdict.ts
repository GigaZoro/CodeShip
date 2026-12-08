import type {
  MonitoringFindingCode,
  MonitoringFixOutcomeBucket,
  MonitoringFixOutcomeResult,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const DAY_MS = 86_400_000;
/** Two-sided alpha = 0.05 (z = 1.959964) and 80% power (z = 0.841621). */
const Z_ALPHA_TWO_SIDED = 1.959963984540054;
const Z_POWER_80 = 0.8416212335729143;
const DEFAULT_DROP_FRACTION = 0.4;
const MAX_MEASURE_DAYS = 90;
const LOWER_MIN_BASELINE_EQUIVALENT_EVENTS = 45;
const ALPHA = 0.05;
const BACK_MIN_BUCKET_CHATS = 5;
const BACK_MIN_BUCKET_HITS = 2;

/** Codes driven by external limits rather than our setup; trend verdicts are not meaningful. */
export const NOT_MEASURABLE_CODES: ReadonlySet<MonitoringFindingCode> = new Set(["usage_limit"]);

export type FixVerdict =
  | {
      readonly kind: "not_measurable";
      readonly analyzerVersionChanged: boolean;
    }
  | {
      readonly kind: "not_settled";
      readonly analyzerVersionChanged: boolean;
    }
  | {
      readonly kind: "held_unanalyzed";
      readonly unanalyzed: number;
      readonly analyzerVersionChanged: boolean;
    }
  | {
      readonly kind: "too_rare";
      readonly daysNeeded: number | null;
      readonly requiredChats: number | null;
      readonly analyzerVersionChanged: boolean;
    }
  | {
      readonly kind: "too_early";
      readonly checkDueAt: string | null;
      readonly daysNeeded: number | null;
      readonly requiredChats: number | null;
      readonly afterChats: number;
      readonly analyzerVersionChanged: boolean;
    }
  | {
      readonly kind: "not_seen";
      readonly afterChats: number;
      readonly baselineHit: number;
      readonly baselineChats: number;
      readonly analyzerVersionChanged: boolean;
    }
  | {
      readonly kind: "lower";
      readonly afterHit: number;
      readonly afterChats: number;
      readonly baselineHit: number;
      readonly baselineChats: number;
      readonly pValue: number;
      readonly analyzerVersionChanged: boolean;
    }
  | {
      readonly kind: "no_change";
      readonly afterHit: number;
      readonly afterChats: number;
      readonly baselineHit: number;
      readonly baselineChats: number;
      readonly pValue: number;
      readonly analyzerVersionChanged: boolean;
    }
  | {
      readonly kind: "back";
      readonly afterHit: number;
      readonly afterChats: number;
      readonly baselineHit: number;
      readonly baselineChats: number;
      readonly analyzerVersionChanged: boolean;
    };

/**
 * Chats needed per window to detect a relative drop `dropFraction` (default 40%) from baseline
 * hit rate `baselineRate` with two-sided alpha = 0.05 and 80% power.
 * - 10% rate, 40 chats/day -> ~721 chats (~18 days)
 * - 2% rate, 10 chats/day -> ~3,861 chats (~386 days -> too rare)
 */
export function requiredChatsForDrop(
  baselineRate: number,
  dropFraction = DEFAULT_DROP_FRACTION,
): number {
  if (!Number.isFinite(baselineRate) || baselineRate <= 0 || baselineRate >= 1) {
    return Number.POSITIVE_INFINITY;
  }
  const targetRate = baselineRate * (1 - dropFraction);
  const delta = baselineRate - targetRate;
  if (delta <= 0) return Number.POSITIVE_INFINITY;
  const pooled = (baselineRate + targetRate) / 2;
  const termA = Z_ALPHA_TWO_SIDED * Math.sqrt(2 * pooled * (1 - pooled));
  const termB =
    Z_POWER_80 * Math.sqrt(baselineRate * (1 - baselineRate) + targetRate * (1 - targetRate));
  return Math.ceil(((termA + termB) / delta) ** 2);
}

const logFactorialCache: number[] = [0, 0];

function logFactorial(n: number): number {
  if (n < 0) return 0;
  for (let i = logFactorialCache.length; i <= n; i += 1) {
    logFactorialCache.push(logFactorialCache[i - 1]! + Math.log(i));
  }
  return logFactorialCache[n]!;
}

function logChoose(n: number, k: number): number {
  if (k < 0 || k > n) return Number.NEGATIVE_INFINITY;
  return logFactorial(n) - logFactorial(k) - logFactorial(n - k);
}

/**
 * Exact two-sided Fisher test p-value for comparing two proportions:
 * group 1 has `hitA` of `totalA`, group 2 has `hitB` of `totalB`.
 */
export function twoSidedFisherExactPValue(
  hitA: number,
  totalA: number,
  hitB: number,
  totalB: number,
): number {
  if (totalA <= 0 || totalB <= 0) return 1;
  const a = Math.max(0, Math.min(totalA, Math.round(hitA)));
  const b = Math.max(0, Math.min(totalB, Math.round(hitB)));
  const total = totalA + totalB;
  const totalHits = a + b;
  const minA = Math.max(0, totalHits - totalB);
  const maxA = Math.min(totalA, totalHits);
  const denom = logChoose(total, totalHits);
  const logProb = (x: number) => logChoose(totalA, x) + logChoose(totalB, totalHits - x) - denom;
  const observed = logProb(a);
  const threshold = observed + 1e-12;
  let sum = 0;
  for (let x = minA; x <= maxA; x += 1) {
    const lp = logProb(x);
    if (lp <= threshold) sum += Math.exp(lp);
  }
  return Math.min(1, sum);
}

function oneSidedUpperFisherPValue(
  baselineHit: number,
  baselineTotal: number,
  recentHit: number,
  recentTotal: number,
): number {
  if (baselineTotal <= 0 || recentTotal <= 0) return 1;
  const a = Math.max(0, Math.min(baselineTotal, Math.round(baselineHit)));
  const c = Math.max(0, Math.min(recentTotal, Math.round(recentHit)));
  const total = baselineTotal + recentTotal;
  const totalHits = a + c;
  const maxC = Math.min(recentTotal, totalHits);
  const denom = logChoose(total, totalHits);
  let sum = 0;
  for (let x = c; x <= maxC; x += 1) {
    sum += Math.exp(logChoose(recentTotal, x) + logChoose(baselineTotal, totalHits - x) - denom);
  }
  return Math.min(1, sum);
}

/**
 * True when the last two consecutive post-fix windows both sit above the baseline rate and show a
 * statistically elevated resurgence (either significantly higher than baseline or rebounding after
 * an earlier lower stretch).
 */
function isBackOverTwoWindows(
  baselineHit: number,
  baselineChats: number,
  buckets: ReadonlyArray<MonitoringFixOutcomeBucket>,
): boolean {
  const populated = buckets.filter((bucket) => bucket.chats >= BACK_MIN_BUCKET_CHATS);
  if (populated.length < 2) return false;
  const prev = populated[populated.length - 2]!;
  const last = populated[populated.length - 1]!;
  if (prev.chatsHit < BACK_MIN_BUCKET_HITS || last.chatsHit < BACK_MIN_BUCKET_HITS) return false;

  const baselineRate = baselineHit / baselineChats;
  const prevRate = prev.chatsHit / prev.chats;
  const lastRate = last.chatsHit / last.chats;
  if (!(prevRate > baselineRate && lastRate > baselineRate)) return false;

  const recentChats = prev.chats + last.chats;
  const recentHits = prev.chatsHit + last.chatsHit;
  if (oneSidedUpperFisherPValue(baselineHit, baselineChats, recentHits, recentChats) < ALPHA) {
    return true;
  }

  // Also trigger "Back" if an earlier post-fix phase had significantly dropped and the last two
  // consecutive windows climbed back above baseline.
  const earlier = populated.slice(0, -2);
  if (earlier.length === 0) return false;
  const earlierChats = earlier.reduce((sum, bucket) => sum + bucket.chats, 0);
  const earlierHits = earlier.reduce((sum, bucket) => sum + bucket.chatsHit, 0);
  if (earlierChats === 0) return false;
  const earlierRate = earlierHits / earlierChats;
  return (
    earlierRate < baselineRate &&
    twoSidedFisherExactPValue(baselineHit, baselineChats, earlierHits, earlierChats) < ALPHA
  );
}

/**
 * Pure, honest verdict for a fix chat computed from live `fixOutcome` counts.
 * Never claims "fixed", never reads display snapshots, and guards against noise with exact
 * two-proportion tests, rule of three, and power estimates.
 */
export function fixVerdict(
  outcome: MonitoringFixOutcomeResult,
  options: { readonly nowMs?: number } = {},
): FixVerdict | null {
  const analyzerVersionChanged = outcome.analyzerVersionChanged;
  if (outcome.code !== null && NOT_MEASURABLE_CODES.has(outcome.code)) {
    return { kind: "not_measurable", analyzerVersionChanged };
  }
  if (outcome.status === "not_found") return null;
  if (outcome.status === "not_settled") {
    return { kind: "not_settled", analyzerVersionChanged };
  }
  if (outcome.status === "held_unanalyzed" || outcome.integrity.unanalyzed > 0) {
    return {
      kind: "held_unanalyzed",
      unanalyzed: outcome.integrity.unanalyzed,
      analyzerVersionChanged,
    };
  }
  const baseline = outcome.baseline;
  const after = outcome.after;
  if (
    baseline === null ||
    after === null ||
    outcome.baselineTooEarly ||
    outcome.status === "too_early"
  ) {
    return {
      kind: "too_early",
      checkDueAt: null,
      daysNeeded: null,
      requiredChats: null,
      afterChats: after?.chats ?? 0,
      analyzerVersionChanged,
    };
  }

  const baselineRate = baseline.chats > 0 ? baseline.chatsHit / baseline.chats : 0;
  const dailyChats = baseline.days > 0 ? baseline.chats / baseline.days : 0;

  if (baselineRate <= 0 || dailyChats <= 0) {
    return {
      kind: "too_rare",
      daysNeeded: null,
      requiredChats: null,
      analyzerVersionChanged,
    };
  }

  const requiredChats = requiredChatsForDrop(baselineRate);
  const daysNeeded = requiredChats / dailyChats;

  if (!Number.isFinite(daysNeeded) || daysNeeded > MAX_MEASURE_DAYS) {
    return {
      kind: "too_rare",
      daysNeeded: Number.isFinite(daysNeeded) ? daysNeeded : null,
      requiredChats: Number.isFinite(requiredChats) ? requiredChats : null,
      analyzerVersionChanged,
    };
  }

  // Check resurgence ("Back") over two consecutive post-fix windows first.
  if (isBackOverTwoWindows(baseline.chatsHit, baseline.chats, outcome.afterBuckets)) {
    return {
      kind: "back",
      afterHit: after.chatsHit,
      afterChats: after.chats,
      baselineHit: baseline.chatsHit,
      baselineChats: baseline.chats,
      analyzerVersionChanged,
    };
  }

  // Rule of three: zero hits since the fix, once 3 / n < baselineRate / 2.
  if (after.chatsHit === 0 && after.chats > 0 && 3 / after.chats < baselineRate / 2) {
    return {
      kind: "not_seen",
      afterChats: after.chats,
      baselineHit: baseline.chatsHit,
      baselineChats: baseline.chats,
      analyzerVersionChanged,
    };
  }

  const afterRate = after.chats > 0 ? after.chatsHit / after.chats : 0;
  const pValue = twoSidedFisherExactPValue(
    baseline.chatsHit,
    baseline.chats,
    after.chatsHit,
    after.chats,
  );
  const baselineEquivalentEvents = after.chats * baselineRate;

  // Lower: statistically significant drop with at least ~45 baseline-equivalent events.
  if (
    afterRate < baselineRate &&
    baselineEquivalentEvents >= LOWER_MIN_BASELINE_EQUIVALENT_EVENTS &&
    pValue < ALPHA
  ) {
    return {
      kind: "lower",
      afterHit: after.chatsHit,
      afterChats: after.chats,
      baselineHit: baseline.chatsHit,
      baselineChats: baseline.chats,
      pValue,
      analyzerVersionChanged,
    };
  }

  // No change: reached the powered sample size without showing a significant drop.
  if (after.chats >= requiredChats) {
    return {
      kind: "no_change",
      afterHit: after.chatsHit,
      afterChats: after.chats,
      baselineHit: baseline.chatsHit,
      baselineChats: baseline.chats,
      pValue,
      analyzerVersionChanged,
    };
  }

  // Too early: estimate when enough post-fix chats will have accumulated.
  const remainingChats = Math.max(1, requiredChats - after.chats);
  const remainingDays = Math.ceil(remainingChats / dailyChats);
  const anchorMs =
    options.nowMs ??
    (Number.isFinite(Date.parse(after.until))
      ? Date.parse(after.until)
      : Date.parse(baseline.until));
  const checkDueAt = Number.isFinite(anchorMs)
    ? DateTime.formatIso(DateTime.makeUnsafe(anchorMs + remainingDays * DAY_MS))
    : null;

  return {
    kind: "too_early",
    checkDueAt,
    daysNeeded,
    requiredChats,
    afterChats: after.chats,
    analyzerVersionChanged,
  };
}
