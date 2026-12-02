/**
 * Derives the per-repository implementation cap from the fleet's landing metrics (AB#8051).
 * Pure: the caller supplies one completed day of fleet numbers and the stored state.
 */

export const REPO_CAP_MIN = 3;
export const REPO_CAP_MAX = 8;
export const REPO_CAP_INITIAL = 4;
export const REPO_IMPLEMENTATION_CAP_ENV = "T3CODE_REPO_IMPLEMENTATION_CAP";
const RAISE_BELOW_WAIT_FOR_TURN_MS = 10 * 60_000;
const LOWER_ABOVE_WAIT_FOR_TURN_MS = 30 * 60_000;
const RAISE_MIN_FREE_CHECK_SLOTS = 2;
// Move faster when sustained spare capacity or a long queue makes the daily signal clear.
const FAST_RAISE_BELOW_WAIT_FOR_TURN_MS = 2 * 60_000;
const FAST_RAISE_MIN_FREE_CHECK_SLOTS = 4;
const FAST_LOWER_ABOVE_WAIT_FOR_TURN_MS = 60 * 60_000;
const FAST_STEP = 2;

/** One completed UTC day of fleet landing numbers. */
export interface RepoCapDay {
  /** YYYY-MM-DD, the `date` of the landing-metrics report's day. */
  readonly date: string;
  /** Fleet p50 of the landing-turn wait; null when no attempt waited that day. */
  readonly waitForTurnP50Ms: number | null;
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
  const wait = day.waitForTurnP50Ms;
  const slots = day.freeCheckSlots;
  let next = cap;
  if (
    wait !== null &&
    wait < RAISE_BELOW_WAIT_FOR_TURN_MS &&
    slots !== null &&
    slots >= RAISE_MIN_FREE_CHECK_SLOTS
  ) {
    next +=
      wait < FAST_RAISE_BELOW_WAIT_FOR_TURN_MS && slots >= FAST_RAISE_MIN_FREE_CHECK_SLOTS
        ? FAST_STEP
        : 1;
  } else if (wait !== null && wait > LOWER_ABOVE_WAIT_FOR_TURN_MS) {
    next -= wait > FAST_LOWER_ABOVE_WAIT_FOR_TURN_MS ? FAST_STEP : 1;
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
 * Fleet p50 of one day's waitForTurn from each machine's report: the median of the machines' p50s, each weighted
 * by how many attempts waited there. Exact with one machine; with several it approximates the pooled median,
 * which the reports cannot give since they carry no samples.
 */
export function fleetWaitForTurnP50Ms(
  machines: ReadonlyArray<{ readonly count: number; readonly p50Ms: number | null }>,
): number | null {
  const weighted = machines
    .flatMap((machine) =>
      machine.p50Ms !== null && machine.count > 0
        ? [{ p50Ms: machine.p50Ms, count: machine.count }]
        : [],
    )
    .toSorted((a, b) => a.p50Ms - b.p50Ms);
  const total = weighted.reduce((sum, machine) => sum + machine.count, 0);
  if (total === 0) return null;
  let seen = 0;
  for (const machine of weighted) {
    seen += machine.count;
    if (seen * 2 >= total) return machine.p50Ms;
  }
  return null;
}
