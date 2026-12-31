import { compareQuotaRoom, quotaTier } from "@t3tools/shared/usageLimits";
import { newestInPlace, supersedes, type VersionStanding } from "./autoModelVersions.ts";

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

export interface QuotaRow extends VersionStanding {
  readonly paid: boolean;
  readonly signIn: boolean;
  readonly sameDriver: boolean;
  /** Distance from the requested capability tier. Lower is closer. */
  readonly tierDistance: number;
  /** At a usage limit now. It counts toward its provider's room but cannot be chosen. */
  readonly usedUp: boolean;
  /** Anonymous driver group. Older snapshots and drivers without a preference omit it. */
  readonly modelPreference?: { readonly group: number; readonly preferred: boolean };
  /** When a usable plan allowance is lost at its weekly reset, however far away. */
  readonly planResetMs: number | null;
  /** Its week reset after the last reading, and only a turn can read the new one. */
  readonly unreadWeek: boolean;
  /** Nothing is pending or reserved on its pools, so a reading is current. */
  readonly settled: boolean;
  readonly accepted: number | null;
  readonly prospective: number | null;
  readonly draining: boolean;
  readonly room: number | null;
  /** Request-local ordinal for aliases drawing on the same set of meters. */
  readonly pool: number;
  /** Request-local ordinal for accounts of the same provider. */
  readonly provider: number;
  /** Jobs Auto gave its account in the last hour. */
  readonly starts: number;
  /** The newest result of Auto's jobs here in the last hour, a refused start included, is a failure. */
  readonly lastJobFailed: boolean;
  readonly last: number | null;
  /** The request's lot, which settles what nothing else does. Without a request, order does. */
  readonly tie: number | null;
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
  // Its week reset unread. Older clients reject a decision with a reason they do not know.
  | "available_capacity"
  | "upcoming_reset"
  | "depletion_balance"
  | "provider_rotation";

const HOUR = 3_600_000;

/**
 * When allowance that a turn can still use is lost: the plan's own final day, else a refill.
 * Room after the forecast charge and the pending workflow must survive in every intersecting pool.
 */
function usefulAutoQuotaReset(candidate: QuotaRow, time: AutoQuotaPolicyTime): number | null {
  const windows = candidate.budgets;
  const reset = candidate.planResetMs;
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
  /** Fixed work until then leaves the meter a turn to spare. */
  const spares = (w: PoolBudget, endMs: number) =>
    w.remaining - w.reserved - w.fixedPerHour! * ((endMs - time.nowMs) / HOUR) >= 1;
  if (windows.some((w) => !spares(w, chargeBy))) return null;
  // The plan's final day comes before a refill. A meter that refills sooner only has to
  // carry its fixed work until then.
  if (weekly !== null)
    return windows.every((w) =>
      spares(w, w.refill === null ? weekly : Math.min(w.resetAtMs ?? weekly, weekly)),
    )
      ? weekly
      : null;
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
    // A turn spent on this refill also draws on the meters that reset later. Where fixed work
    // needs all of one, the refill has nothing to give.
    if (
      windows.some(
        (w) =>
          w.resetAtMs !== null &&
          (w.resetAtMs <= deadline ? w.refill === null : !spares(w, w.resetAtMs)),
      )
    )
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
// Pools of one group share a score, and used-up pools still count toward it.
function balanced(
  routes: QuotaRow[],
  pools: QuotaRow[],
  groupOf: (row: QuotaRow) => number,
  time: AutoQuotaPolicyTime,
) {
  const roomiest = (rows: QuotaRow[]) =>
    minimum(rows, (row) => {
      const known = pools.flatMap((p) =>
        groupOf(p) === groupOf(row) && p.room !== null ? [p.room] : [],
      );
      return known.length ? -known.reduce((sum, room) => sum + room, 0) / known.length : 0;
    });
  const arrivals = time.flexibleArrivalsPerHour;
  const priced = pools.filter(
    (r) => r.budgets?.length && r.budgets.every((w) => w.fixedPerHour !== null),
  );
  if (
    arrivals === null ||
    !(arrivals > 0) ||
    time.epochStartMs > time.nowMs ||
    routes.some((r) => !priced.includes(r) || r.budgets!.some((w) => w.remaining <= w.reserved))
  ) {
    return roomiest(routes);
  }
  const elapsedHours = (time.nowMs - time.epochStartMs) / HOUR;
  const constraints = priced.map((r) =>
    r.budgets!.map((w) => ({
      jobs: Math.max(0, w.remaining - w.reserved) + r.starts + w.fixedPerHour! * elapsedHours,
      fixed: w.fixedPerHour!,
    })),
  );
  const rate = (index: number, pace: number) =>
    Math.max(0, Math.min(...constraints[index]!.map((p) => p.jobs * pace - p.fixed)));
  let low = 0;
  let high = Math.max(
    ...constraints.flatMap((meters, i) =>
      routes.includes(priced[i]!) ? meters.map((p) => (arrivals + p.fixed) / p.jobs) : [],
    ),
  );
  for (let n = 0; n < 48; n++) {
    const mid = (low + high) / 2;
    if (priced.reduce((sum, _, i) => sum + rate(i, mid), 0) >= arrivals) high = mid;
    else low = mid;
  }
  const scores = routes.map((route) => {
    let starts = 1;
    let target = 0;
    for (const [i, pool] of priced.entries()) {
      if (groupOf(pool) !== groupOf(route)) continue;
      starts += pool.starts;
      target += rate(i, high);
    }
    return target > 0 ? starts / target : Infinity;
  });
  const best = Math.min(...scores);
  return roomiest(routes.filter((_, i) => scores[i]! <= best + Math.max(1, best) * 1e-9));
}

/** Rows of one group take a single turn between them. */
function leastRecent(
  rows: QuotaRow[],
  pools: QuotaRow[],
  groupOf: (row: QuotaRow) => number,
  tie: (row: QuotaRow) => number,
) {
  // A route with no verifiable payer cannot claim to be the least recently used.
  const recent = minimum(rows, (row) => {
    const known = pools.flatMap((p) =>
      groupOf(p) === groupOf(row) && p.last !== null ? [p.last] : [],
    );
    return known.length ? Math.max(...known) : Infinity;
  });
  return minimum(recent, tie)[0]!;
}

/** One route for each allowance, so its aliases answer once. */
function onePerPool(rows: QuotaRow[], tie: (row: QuotaRow) => number) {
  return [...Map.groupBy(rows, (r) => r.pool).values()].map(
    (group) => minimum(byRoom(group), tie)[0]!,
  );
}

export function rankQuota(input: QuotaRanking) {
  let routes = input.rows.filter((r) => !r.usedUp);
  if (!routes.length) return null;
  const decision: { reason: AutoQuotaReason; alternative: QuotaRow | null } = {
    reason: "only_available",
    alternative: null,
  };
  const isRival = (r: QuotaRow | null) =>
    r !== null && routes.every((route) => route.provider !== r.provider);
  const keep = (
    next: QuotaRow[],
    why: AutoQuotaReason,
    passed = routes.filter((r) => !next.includes(r)),
  ) => {
    routes = next;
    decision.reason = why;
    // Another account of the chosen provider says less than a provider passed over before it.
    const rival = passed.find(isRival);
    if (rival || !isRival(decision.alternative)) decision.alternative = rival ?? passed[0] ?? null;
  };
  const narrow = (next: QuotaRow[], why: AutoQuotaReason) => {
    if (next.length < routes.length) keep(next, why);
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
  /** Ready, then running dry, then just failed. */
  const risk = (r: QuotaRow) => (r.lastJobFailed ? 2 : Number(r.draining));
  const current = routes;
  const outdated = (r: QuotaRow) => current.some((other) => supersedes(other, r, risk));
  const newestFirst = newestInPlace(current, risk);
  // Every row keeps its place in the input, except that a newer version has the one it took.
  const places = new Map(newestFirst.map((r, i) => [r, input.rows.indexOf(current[i]!)]));
  const tie = (r: QuotaRow) => r.tie ?? places.get(r) ?? input.rows.indexOf(r);
  routes = newestFirst.filter((r) => !outdated(r));
  const eligible = routes;
  const expiry = new Map<QuotaRow, number | null>();
  const leastProspective = Math.min(...routes.map((r) => r.prospective ?? Infinity));
  // No reset moves work onto a draining route or one that costs a future workflow more.
  // An unknown cost is not a higher one: an unread week never has a cost, and only a turn
  // can read it. A broken login uses no allowance, so a reset would send it every job.
  const givesWay = (r: QuotaRow) =>
    risk(r) > 0 || (r.prospective !== null && r.prospective > leastProspective);
  // A provider spends first the account whose unused week is lost first. Another of its accounts
  // can do the same work later, even if a session of that one refills sooner.
  const weekEnd = (r: QuotaRow) =>
    !givesWay(r) &&
    r.planResetMs !== null &&
    r.planResetMs > input.nowMs &&
    (r.room === null ? r.settled : r.room > 0)
      ? r.planResetMs
      : Infinity;
  const firstWeekEnd = new Map(
    [...Map.groupBy(eligible, (r) => r.provider)].map(([provider, rows]) => [
      provider,
      Math.min(...rows.map(weekEnd)),
    ]),
  );
  const nextInLine = (r: QuotaRow) => weekEnd(r) === firstWeekEnd.get(r.provider);
  const finalDay = (r: QuotaRow) =>
    r.planResetMs !== null && expiry.get(r) === r.planResetMs ? r.planResetMs : Infinity;
  let weekDecided = uncertain;
  if (!uncertain) {
    for (const route of routes)
      expiry.set(route, givesWay(route) ? null : usefulAutoQuotaReset(route, input));
    // Final-day plan allowance that would otherwise expire unused comes first.
    narrow(minimum(routes, finalDay), "upcoming_reset");
    // One turn reads the new week, and other work goes on in the usual order meanwhile. Without
    // it nothing would learn when that week ends, and all of it could be lost. A turn that fails
    // reads nothing, so one job an hour keeps a broken login from taking all the work.
    const unread = routes.filter(
      (r) => r.unreadWeek && r.settled && r.starts === 0 && !givesWay(r),
    );
    if (unread.length) narrow(unread, "available_capacity");
    weekDecided = unread.length > 0 || routes.some((r) => finalDay(r) < Infinity);
    // A refill counts only for an account its provider would give the job to. Any other refill
    // would stay unspent and keep taking work from the other providers.
    if (!weekDecided)
      narrow(
        minimum(routes, (r) => (nextInLine(r) ? expiry.get(r) : null) ?? Infinity),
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
  const preferModel = (rows: QuotaRow[]): QuotaRow[] => {
    const modelRanks = new Map<number, number>();
    const modelRank = (row: QuotaRow) =>
      2 * quotaTier(row) + Number(!row.modelPreference?.preferred);
    for (const row of rows) {
      if (!row.modelPreference) continue;
      const { group } = row.modelPreference;
      modelRanks.set(group, Math.min(modelRanks.get(group) ?? Infinity, modelRank(row)));
    }
    return rows.filter(
      (row) => !row.modelPreference || modelRank(row) === modelRanks.get(row.modelPreference.group),
    );
  };
  routes = onePerPool(preferModel(routes), tie);
  let comparisonFailure: "accepted_workflow" | "missing_budget" | undefined;
  /** Keep the routes of the best group. `pools` is everything that counts toward a group. */
  const choose = (groupOf: (row: QuotaRow) => number, pools: QuotaRow[]) => {
    if (new Set(routes.map(groupOf)).size === 1) return;
    if (uncertain) comparisonFailure = "accepted_workflow";
    else if (routes.every((r) => r.room === null)) comparisonFailure = "missing_budget";
    const best = comparisonFailure ? routes : balanced(routes, pools, groupOf, input);
    const group = groupOf(leastRecent(best, pools, groupOf, tie));
    keep(
      routes.filter((r) => groupOf(r) === group),
      comparisonFailure ? "provider_rotation" : "depletion_balance",
    );
  };
  // Compare providers by all their accounts together, used-up ones included. The
  // order in which one spends its accounts must not change its share of the work.
  const { signIn } = eligible[0]!;
  const spent = input.rows.flatMap((r) =>
    // An account on credits has used up its plan too.
    (r.usedUp || r.paid) &&
    !eligible.includes(r) &&
    r.signIn === signIn &&
    r.tierDistance === distance &&
    !outdated(r)
      ? [
          {
            ...r,
            tie: tie(r),
            room: 0,
            budgets: r.budgets?.map((b) => ({ ...b, remaining: 0 })) ?? null,
          },
        ]
      : [],
  );
  const siblings = [...eligible, ...spent].filter(
    (r) => r.room !== null && !routes.some((route) => route.pool === r.pool),
  );
  choose((r) => r.provider, [...routes, ...onePerPool(siblings, tie)]);
  if (!weekDecided) {
    const { provider } = routes[0]!;
    const due = eligible.filter((r) => r.provider === provider && weekEnd(r) < Infinity);
    const first = onePerPool(preferModel(due.filter(nextInLine)), tie);
    const isFirst = (r: QuotaRow) => first.some((next) => next.pool === r.pool);
    const later = onePerPool([...due, ...routes], tie).filter((r) => !isFirst(r));
    // Weeks that end together leave the choice made above in place.
    const kept = routes.filter(isFirst);
    const explained = kept.length === routes.length && isRival(decision.alternative);
    if (first.length && later.length && !explained) {
      const why = comparisonFailure ? "provider_rotation" : "upcoming_reset";
      keep(kept.length ? kept : first, why, later);
      if (!comparisonFailure) for (const r of due) expiry.set(r, r.planResetMs);
    }
  }
  choose((r) => r.pool, routes);
  const winner = routes[0]!;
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
