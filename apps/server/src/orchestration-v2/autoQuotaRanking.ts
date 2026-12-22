import { compareQuotaRoom, quotaTier } from "@t3tools/shared/usageLimits";

/** Anonymous inputs shared by live selection and bounded offline replays. */
export interface PoolBudget {
  readonly remaining: number;
  readonly full: number;
  readonly reserved: number;
  readonly fixedPerHour: number | null;
  readonly resetAtMs: number | null;
  readonly refill: number | null;
  readonly chargeDelayMs: number | null;
}

export interface QuotaRow {
  readonly paid: boolean;
  readonly signIn: boolean;
  readonly sameDriver: boolean;
  /** Distance from the requested capability tier. Lower is closer. */
  readonly tierDistance: number;
  /** Anonymous driver group. Older snapshots and drivers without a preference omit it. */
  readonly modelPreference?: { readonly group: number; readonly preferred: boolean };
  /** A usable plan allowance that is lost at this final-day weekly reset. */
  readonly expiringPlanResetMs: number | null;
  /** Nothing is pending or reserved on its pools, so a reading is current. */
  readonly settled: boolean;
  readonly accepted: number | null;
  readonly prospective: number | null;
  readonly draining: boolean;
  readonly room: number | null;
  /** Request-local ordinal for aliases drawing on the same set of meters. */
  readonly pool: number;
  readonly starts: number;
  readonly last: number | null;
  readonly tie: number;
  readonly budgets: readonly PoolBudget[] | null;
}

export interface AutoQuotaPolicyTime {
  readonly nowMs: number;
  readonly epochStartMs: number;
  readonly expiryHorizonMs: number;
  readonly flexibleArrivalsPerHour: number | null;
}

export interface QuotaRanking extends AutoQuotaPolicyTime {
  readonly rows: readonly QuotaRow[];
}

type AutoQuotaReason =
  | "only_available"
  | "ordinary_allowance"
  | "tools_available"
  | "independent_review"
  | "workflow_required"
  | "workflow_headroom"
  | "available_capacity"
  | "upcoming_reset"
  | "depletion_balance"
  | "provider_rotation";

const HOUR = 3_600_000;

/** Room after the forecast charge and the pending workflow must survive in every intersecting pool. */
function usefulAutoQuotaReset(candidate: QuotaRow, time: AutoQuotaPolicyTime): number | null {
  const windows = candidate.budgets;
  const reset = candidate.expiringPlanResetMs;
  const weekly =
    reset !== null && reset > time.nowMs && reset - time.nowMs <= time.expiryHorizonMs
      ? reset
      : null;
  if (!windows?.length) {
    // A stream can name the deadline before we have a cost history. Don't
    // keep sending turns against the same unrefreshed balance.
    return candidate.settled ? weekly : null;
  }
  if (windows.some((w) => w.chargeDelayMs === null || w.fixedPerHour === null)) return null;
  const chargeBy = time.nowMs + Math.max(...windows.map((w) => w.chargeDelayMs!));
  if (windows.some((w) => w.resetAtMs !== null && w.resetAtMs <= chargeBy)) return null;
  if (
    windows.some(
      (w) => w.remaining - w.reserved - w.fixedPerHour! * ((chargeBy - time.nowMs) / HOUR) < 1,
    )
  )
    return null;
  const deadlines = [
    ...new Set(
      windows.flatMap((w) =>
        w.resetAtMs !== null &&
        w.refill !== null &&
        w.resetAtMs > chargeBy &&
        w.resetAtMs <= time.nowMs + time.expiryHorizonMs
          ? [w.resetAtMs]
          : [],
      ),
    ),
  ].sort((a, b) => a - b);
  for (const deadline of deadlines) {
    if (windows.some((w) => w.resetAtMs !== null && w.resetAtMs <= deadline && w.refill === null))
      continue;
    // A cost that might post after an earlier refill cannot be assumed to vanish at that refill.
    const room = (serve: number) =>
      Math.min(
        ...windows.map((w) => {
          const elapsed = (deadline - time.nowMs) / HOUR;
          let after = w.remaining - serve - w.fixedPerHour! * elapsed;
          if (
            w.resetAtMs !== null &&
            w.resetAtMs > chargeBy &&
            w.resetAtMs <= deadline &&
            w.refill !== null
          ) {
            const atReset =
              w.remaining - serve - w.fixedPerHour! * ((w.resetAtMs - time.nowMs) / HOUR);
            if (atReset < w.reserved) return -Infinity;
            after =
              Math.min(w.full, atReset + w.refill) -
              w.fixedPerHour! * ((deadline - w.resetAtMs) / HOUR);
          }
          return after - w.reserved;
        }),
      );
    const served = room(1);
    if (served >= 1 && Math.abs(served - room(0)) <= 1e-8) return deadline;
  }
  // The provider can report a weekly reset before we have observed a refill.
  // Keep the charge-time check above and leave all reserved and fixed work room.
  if (
    weekly !== null &&
    windows.every(
      (w) => w.remaining - w.reserved - w.fixedPerHour! * ((weekly - time.nowMs) / HOUR) >= 1,
    )
  )
    return weekly;
  return null;
}

function minimum<T>(items: readonly T[], score: (item: T) => number): T[] {
  const values = items.map(score);
  const best = Math.min(...values);
  return items.filter((_, i) => values[i] === best);
}

function byRoom(rows: QuotaRow[]) {
  const best = rows.reduce((a, b) => (compareQuotaRoom(a, b) <= 0 ? a : b));
  return rows.filter((row) => compareQuotaRoom(row, best) === 0);
}

// Equalize time to the first binding meter only when every remaining route has
// comparable turn costs. Otherwise compare percentage points after commitments.
function balanced(routes: QuotaRow[], time: AutoQuotaPolicyTime) {
  const arrivals = time.flexibleArrivalsPerHour;
  if (
    arrivals === null ||
    !(arrivals > 0) ||
    time.epochStartMs > time.nowMs ||
    routes.some(
      (r) =>
        !r.budgets?.length ||
        r.budgets.some((w) => w.fixedPerHour === null || w.remaining <= w.reserved),
    )
  ) {
    return byRoom(routes);
  }
  const elapsedHours = (time.nowMs - time.epochStartMs) / HOUR;
  const constraints = routes.map((r) =>
    r.budgets!.map((w) => ({
      jobs: Math.max(0, w.remaining - w.reserved) + r.starts + w.fixedPerHour! * elapsedHours,
      fixed: w.fixedPerHour!,
    })),
  );
  const rate = (index: number, pace: number) =>
    Math.max(0, Math.min(...constraints[index]!.map((p) => p.jobs * pace - p.fixed)));
  let low = 0;
  let high = Math.max(
    ...constraints.flatMap((pools) => pools.map((p) => (arrivals + p.fixed) / p.jobs)),
  );
  for (let n = 0; n < 48; n++) {
    const mid = (low + high) / 2;
    if (routes.reduce((sum, _, i) => sum + rate(i, mid), 0) >= arrivals) high = mid;
    else low = mid;
  }
  const scores = routes.map((r, i) => {
    const target = rate(i, high);
    return target > 0 ? (r.starts + 1) / target : Infinity;
  });
  const best = Math.min(...scores);
  return byRoom(routes.filter((_, i) => scores[i]! <= best + Math.max(1, best) * 1e-9));
}

function tieBreak(rows: QuotaRow[]) {
  // A route with no verifiable payer cannot claim to be the least recently used.
  const recent = minimum(rows, (r) => r.last ?? Infinity);
  return minimum(recent, (r) => r.tie)[0]!;
}

export function rankQuota(input: QuotaRanking) {
  if (!input.rows.length) return null;
  let routes = [...input.rows];
  const decision: { reason: AutoQuotaReason; alternative: QuotaRow | null } = {
    reason: "only_available",
    alternative: null,
  };
  const narrow = (next: QuotaRow[], why: AutoQuotaReason) => {
    if (next.length === routes.length) return;
    decision.alternative = routes.find((r) => !next.includes(r)) ?? null;
    decision.reason = why;
    routes = next;
  };
  narrow(
    minimum(routes, (r) => Number(r.paid)),
    "ordinary_allowance",
  );
  narrow(
    minimum(routes, (r) => Number(r.signIn)),
    "tools_available",
  );
  const loss = Math.min(...routes.map((r) => r.accepted ?? Infinity));
  narrow(
    routes.filter((r) => r.accepted === loss || (loss !== 0 && r.accepted === null)),
    "workflow_required",
  );
  narrow(
    minimum(routes, (r) => Number(r.sameDriver)),
    "independent_review",
  );
  const uncertain = routes.some((r) => r.accepted === null);
  // Only a driver already at the nearest tier may offer its adjustable-effort model.
  // Keep its other routes through the allowance and workflow checks for fallback.
  const distance = Math.min(...routes.map((row) => row.tierDistance));
  const groupsAtTier = new Set(
    routes.flatMap((row) =>
      row.tierDistance === distance && row.modelPreference ? [row.modelPreference.group] : [],
    ),
  );
  routes = routes.filter(
    (row) =>
      row.tierDistance === distance ||
      (row.modelPreference?.preferred && groupsAtTier.has(row.modelPreference.group)),
  );
  const eligible = routes;
  const expiry = new Map<QuotaRow, number | null>();
  if (!uncertain) {
    // Final-day plan allowance that would otherwise expire unused comes first,
    // but never for a draining route or one that costs a future workflow more.
    const leastProspective = Math.min(...routes.map((r) => r.prospective ?? Infinity));
    for (const route of routes)
      expiry.set(
        route,
        route.draining || route.prospective !== leastProspective
          ? null
          : usefulAutoQuotaReset(route, input),
      );
    narrow(
      minimum(routes, (r) => expiry.get(r) ?? Infinity),
      "upcoming_reset",
    );
    narrow(minimum(routes, quotaTier), "depletion_balance");
    // A possible future exchange can break a tie within a tier. It never
    // consumes a reservation or forces us down to a worse tier.
    narrow(
      minimum(routes, (r) => r.prospective ?? 0),
      "workflow_headroom",
    );
  }
  // Uncertain reservations skip global scoring. Even then a model preference
  // must not replace a healthy route with an unread or draining one.
  const modelRanks = new Map<number, number>();
  const modelRank = (row: QuotaRow) => 2 * quotaTier(row) + Number(!row.modelPreference?.preferred);
  for (const row of routes) {
    if (!row.modelPreference) continue;
    const { group } = row.modelPreference;
    modelRanks.set(group, Math.min(modelRanks.get(group) ?? Infinity, modelRank(row)));
  }
  routes = routes.filter(
    (row) => !row.modelPreference || modelRank(row) === modelRanks.get(row.modelPreference.group),
  );
  const groups = Map.groupBy(routes, (r) => r.pool);
  const representatives = [...groups.values()].map((group) => tieBreak(byRoom(group)));
  routes = representatives;
  const comparisonFailure =
    routes.length > 1
      ? uncertain
        ? ("accepted_workflow" as const)
        : routes.every((r) => r.room === null)
          ? ("missing_budget" as const)
          : undefined
      : undefined;
  if (routes.length > 1 && !comparisonFailure) narrow(balanced(routes, input), "depletion_balance");
  const winner = tieBreak(routes);
  if (routes.length > 1) {
    decision.reason = comparisonFailure ? "provider_rotation" : "depletion_balance";
    decision.alternative = routes.find((r) => r !== winner)!;
  }
  const { reason, alternative } = decision;
  return {
    winner,
    eligible,
    reason,
    alternative,
    comparisonUnavailable: comparisonFailure !== undefined,
    ...(comparisonFailure ? { comparisonFailure } : {}),
    effectiveResetAtMs: expiry.get(winner) ?? null,
    alternativeResetAtMs: alternative ? (expiry.get(alternative) ?? null) : null,
  };
}
