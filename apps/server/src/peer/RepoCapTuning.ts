import type { WaitForTurnCounts } from "@t3tools/shared/landingMetrics";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export const REPO_CONCURRENCY_ADMISSION_SERVICE_ID = "t3/peer/RepoConcurrencyAdmission" as const;

class RepoConcurrencyAdmissionMarker extends Context.Service<
  RepoConcurrencyAdmissionMarker,
  object
>()(REPO_CONCURRENCY_ADMISSION_SERVICE_ID) {}

/** Whether `RepoConcurrencyAdmission` is provided in the current Effect context (leaf-safe, avoids ESM cycles). */
export const hasRepoConcurrencyAdmission: Effect.Effect<boolean> = Effect.serviceOption(
  RepoConcurrencyAdmissionMarker,
).pipe(Effect.map(Option.isSome));

/**
 * Derives the per-repository implementation cap from the fleet's landing metrics (AB#8051).
 * Pure: the caller supplies one completed day of fleet numbers and the stored state.
 */

export const REPO_CAP_MIN = 3;
export const REPO_CAP_MAX = 8;
export const REPO_CAP_INITIAL = 4;
export const REPO_IMPLEMENTATION_CAP_ENV = "T3CODE_REPO_IMPLEMENTATION_CAP";

const RAISE_MIN_FREE_CHECK_SLOTS = 2;
// Move faster when sustained spare capacity or a long queue makes the daily signal clear.
const FAST_RAISE_MIN_FREE_CHECK_SLOTS = 4;
const FAST_STEP = 2;

/** One completed UTC day of fleet landing numbers. */
export interface RepoCapDay {
  /** YYYY-MM-DD, the `date` of the landing-metrics report's day. */
  readonly date: string;
  /** The fleet's pooled landing-turn waits as threshold counts; `count` 0 when no attempt waited that day. */
  readonly waitForTurn: WaitForTurnCounts;
  /** Fewest free check slots seen fleet-wide that day; null when none was sampled. */
  readonly freeCheckSlots: number | null;
}

export interface RepoCapState {
  readonly cap: number;
  /** The newest day already decided. Each completed UTC day can adjust the cap once, by up to two slots. */
  readonly decidedDate: string | null;
}

export const initialRepoCapState: RepoCapState = { cap: REPO_CAP_INITIAL, decidedDate: null };

export const clampRepoCap = (cap: number): number =>
  Math.min(REPO_CAP_MAX, Math.max(REPO_CAP_MIN, Math.round(cap)));

/** `T3CODE_REPO_IMPLEMENTATION_CAP` as a strict positive integer; null when unset or invalid. */
export function parseRepoCapOverride(raw: string | undefined): number | null {
  const trimmed = raw?.trim() ?? "";
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Decides `day` once it has ended (`day.date < today`, both UTC YYYY-MM-DD). Raises the cap when waits are
 * short and check slots stayed free all day, and lowers it when waits are long. Stronger signals move two slots.
 */
export function stepRepoCap(state: RepoCapState, day: RepoCapDay, today: string): RepoCapState {
  if (day.date >= today) return state;
  if (state.decidedDate !== null && day.date <= state.decidedDate) return state;
  const cap = clampRepoCap(state.cap);
  const { count, below2Min, below10Min, atMost30Min, atMost60Min } = day.waitForTurn;
  const half = Math.ceil(count / 2);
  const slots = day.freeCheckSlots;
  let next = cap;
  if (count > 0 && below10Min >= half && slots !== null && slots >= RAISE_MIN_FREE_CHECK_SLOTS) {
    next += below2Min >= half && slots >= FAST_RAISE_MIN_FREE_CHECK_SLOTS ? FAST_STEP : 1;
  } else if (count > 0 && atMost30Min < half) {
    next -= atMost60Min < half ? FAST_STEP : 1;
  }
  return { cap: clampRepoCap(next), decidedDate: day.date };
}

/** A day a machine decided, and the cap it reached by it, as published to linked machines. */
export interface RepoCapDecision {
  readonly cap: number;
  readonly decidedDate: string;
}

/**
 * Takes the newest decision any linked machine made, the lower cap on the same day, so a machine that
 * sat out days of admissions catches up to the fleet instead of admitting against its own stale cap.
 */
export function adoptFleetDecision(
  state: RepoCapState,
  peers: ReadonlyArray<RepoCapDecision>,
): RepoCapState {
  let best = state;
  for (const peer of peers) {
    const newer = best.decidedDate === null || peer.decidedDate > best.decidedDate;
    const sameDayLower = peer.decidedDate === best.decidedDate && peer.cap < best.cap;
    if (newer || sameDayLower)
      best = { cap: clampRepoCap(peer.cap), decidedDate: peer.decidedDate };
  }
  return best;
}

/**
 * Pools one day's waitForTurn counts from every machine that reported. Counts add where medians do not, so a
 * machine that is offline changes who is covered, never what the covered machines' waits were.
 */
export function poolWaitForTurn(machines: ReadonlyArray<WaitForTurnCounts>): WaitForTurnCounts {
  const total = { count: 0, below2Min: 0, below10Min: 0, atMost30Min: 0, atMost60Min: 0 };
  for (const machine of machines) {
    total.count += machine.count;
    total.below2Min += machine.below2Min;
    total.below10Min += machine.below10Min;
    total.atMost30Min += machine.atMost30Min;
    total.atMost60Min += machine.atMost60Min;
  }
  return total;
}
