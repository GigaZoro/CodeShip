import { usageAccountKey } from "@t3tools/provider-core/server/usageLimits";
import { prefersTieredAutoModel, type AutoModelVersion } from "@t3tools/shared/serverSettings";
import { ACTIVE_RUN_HEADROOM_PENALTY } from "@t3tools/shared/usageLimits";
import { versionStandings } from "./autoModelVersions.ts";
import {
  rankQuota,
  type QuotaRanking,
  type PoolBudget,
  type AutoQuotaPolicyTime,
} from "./autoQuotaRanking.ts";
import type { AutoQuotaEntitlement, AutoQuotaRoute } from "./autoQuotaCapacity.ts";
import { autoQuotaSeriesKey, type AutoQuotaCalibration } from "./autoQuotaCalibration.ts";

export type { AutoQuotaPolicyTime } from "./autoQuotaRanking.ts";

export type AutoQuotaRefill =
  | { readonly kind: "renew" }
  | { readonly kind: "add"; readonly percent: number };

export interface AutoQuotaPoolFacts {
  readonly calibration: AutoQuotaCalibration | null;
  /** Charged work not reflected in this specific reading, in comparable turns. */
  readonly activeRuns?: number;
  readonly outstandingTurns: number | null;
  readonly protectedTurns: number | null;
  /** A provider-declared or historically verified lower bound on the next refill. */
  readonly refill: AutoQuotaRefill | null;
}

export interface AutoQuotaRouteFacts {
  readonly pools: ReadonlyMap<string, AutoQuotaPoolFacts>;
  /** False when native fallback pools can charge separately and the actual debit path is uncertain. */
  readonly knownChargePath: boolean;
  readonly needsSignIn: boolean;
  readonly acceptedContributionsLost: number | null;
  readonly prospectiveContributionsLost: number | null;
  readonly flexibleStartsInEpoch: number;
  readonly lastJobFailed: boolean;
  readonly lastProviderStart: number | null;
  readonly lastEntitlementStart: number | null;
  readonly lastInstanceStart: number | null;
}

export interface AutoQuotaCandidate {
  readonly entitlement: AutoQuotaEntitlement;
  readonly route: AutoQuotaRoute;
  readonly facts: AutoQuotaRouteFacts;
  readonly budgets: readonly PoolBudget[] | null;
}

/** What a candidate's model is worth to this request, whatever allowance it has. */
export interface AutoModelStanding {
  readonly tierDistance: number;
  readonly version: AutoModelVersion | null;
}

const nonnegative = (n: number | null): n is number => n !== null && Number.isFinite(n) && n >= 0;

export function prepareAutoQuotaCandidates(
  accounts: readonly AutoQuotaEntitlement[],
  workClass: string,
  factsFor: (account: AutoQuotaEntitlement, route: AutoQuotaRoute) => AutoQuotaRouteFacts,
): AutoQuotaCandidate[] {
  return accounts.flatMap((entitlement) =>
    entitlement.routes.map((route) => {
      const facts = factsFor(entitlement, route);
      const budgets: PoolBudget[] = [];
      if (
        entitlement.key !== null &&
        route.inventory === "measured" &&
        !route.onCredits &&
        facts.knownChargePath
      ) {
        for (const window of route.windows) {
          if (window.definitionKey === null) break;
          const meter = facts.pools.get(window.definitionKey);
          const cost = meter?.calibration;
          if (
            !meter ||
            !cost ||
            cost.series !== autoQuotaSeriesKey(window.definitionKey, route.selection, workClass) ||
            !Number.isFinite(cost.percentPerTurn) ||
            cost.percentPerTurn <= 0 ||
            !nonnegative(meter.outstandingTurns) ||
            !nonnegative(meter.protectedTurns) ||
            window.evidence !== "measured" ||
            !nonnegative(window.remainingPercent)
          )
            break;
          const full = 100 / cost.percentPerTurn;
          const refill = meter.refill;
          budgets.push({
            remaining: Math.max(
              0,
              window.remainingPercent / cost.percentPerTurn - meter.outstandingTurns,
            ),
            full: Math.max(0, full - meter.outstandingTurns),
            reserved: meter.protectedTurns,
            fixedPerHour: nonnegative(cost.fixedTurnsPerHour) ? cost.fixedTurnsPerHour : null,
            resetAtMs: window.resetsAt === null ? null : Date.parse(window.resetsAt),
            refill:
              refill?.kind === "renew"
                ? full
                : refill?.kind === "add" && nonnegative(refill.percent) && refill.percent <= 100
                  ? refill.percent / cost.percentPerTurn
                  : null,
            chargeDelayMs: nonnegative(cost.chargeDelayMs) ? cost.chargeDelayMs : null,
          });
        }
      }
      return {
        entitlement,
        route,
        facts,
        budgets: budgets.length && budgets.length === route.windows.length ? budgets : null,
      };
    }),
  );
}

export const canStartNow = ({ route }: AutoQuotaCandidate) => route.recovery.kind === "ready";

/** Sorting makes the signature independent of the provider's display order. */
export function quotaPoolSignature(candidate: AutoQuotaCandidate) {
  const { entitlement, route } = candidate;
  return JSON.stringify([
    entitlement.driver,
    entitlement.key,
    route.windows.map((window) => window.definitionKey ?? window.id).sort(),
  ]);
}

// Normalize every route to percentage points for mixed or unpriced comparisons.
// A unit cost is a ranking estimate only. Workflow commitments always use real prices.
function headroom(candidate: AutoQuotaCandidate) {
  const { route, facts, budgets } = candidate;
  const unread = { room: null, draining: route.softDraining === true };
  if (
    !facts.knownChargePath ||
    !candidate.entitlement.key ||
    route.onCredits ||
    route.inventory !== "measured" ||
    !route.windows.length
  )
    return unread;
  let room = 100;
  let draining = route.softDraining === true;
  for (const [i, window] of route.windows.entries()) {
    if (
      window.definitionKey === null ||
      window.evidence !== "measured" ||
      !nonnegative(window.remainingPercent)
    )
      return unread;
    const meter = facts.pools.get(window.definitionKey);
    if (!meter || !nonnegative(meter.outstandingTurns) || !nonnegative(meter.protectedTurns))
      return unread;
    const budget = budgets?.[i];
    const cost = budget ? meter.calibration!.percentPerTurn : 1;
    const jobs = budget
      ? budget.remaining - budget.reserved
      : window.remainingPercent - meter.outstandingTurns - meter.protectedTurns;
    if (jobs < 1) draining = true;
    // A running turn is already outstanding. Charge only the extra load penalty.
    const penalty = (meter.activeRuns ?? 0) * Math.max(0, ACTIVE_RUN_HEADROOM_PENALTY - cost);
    room = Math.min(room, Math.max(0, jobs * cost - penalty));
  }
  return { room, draining };
}

export function quotaRanking(
  candidates: readonly AutoQuotaCandidate[],
  time: AutoQuotaPolicyTime,
  reviewOfDriver?: AutoQuotaEntitlement["driver"],
  standingOf?: (candidate: AutoQuotaCandidate) => AutoModelStanding,
  requestId?: string,
): QuotaRanking {
  const pools = new Map<string, number>();
  const providers = new Map<string, number>();
  const standings = candidates.map(
    (candidate) => standingOf?.(candidate) ?? { tierDistance: 0, version: null },
  );
  const versions = versionStandings(standings.map(({ version }) => version));
  // Only drivers with a tiered model need a request-local group in the replay.
  const preferred = new Set(
    candidates.filter(({ entitlement, route }) =>
      prefersTieredAutoModel(entitlement.driver, route.selection.model),
    ),
  );
  const groups = new Map<AutoQuotaEntitlement["driver"], number>();
  for (const { entitlement } of preferred) {
    if (!groups.has(entitlement.driver)) groups.set(entitlement.driver, groups.size);
  }
  const rows = candidates.map((candidate, index) => {
    const { tierDistance } = standings[index]!;
    const { entitlement, route, facts, budgets } = candidate;
    const group = groups.get(entitlement.driver);
    const signature = quotaPoolSignature(candidate);
    const pool = pools.get(signature) ?? pools.size;
    pools.set(signature, pool);
    const provider = providers.get(entitlement.driver) ?? providers.size;
    providers.set(entitlement.driver, provider);
    // Aliases share one score so adding another login for the same allowance
    // cannot change its odds. Equivalent profiles keep catalog order.
    const tie = requestId
      ? Number.parseInt(usageAccountKey(JSON.stringify([requestId, signature]))!.slice(0, 12), 16)
      : null;
    return {
      paid: route.onCredits,
      signIn: facts.needsSignIn,
      sameDriver: entitlement.driver === reviewOfDriver,
      tierDistance,
      ...versions[index]!,
      usedUp: !canStartNow(candidate),
      ...(group === undefined
        ? {}
        : { modelPreference: { group, preferred: preferred.has(candidate) } }),
      planResetMs: route.planResetMs ?? null,
      unreadWeek: route.unreadWeek === true,
      settled:
        facts.knownChargePath &&
        [...facts.pools.values()].every(
          (pool) => pool.outstandingTurns === 0 && pool.protectedTurns === 0,
        ),
      accepted: facts.acceptedContributionsLost,
      prospective: facts.prospectiveContributionsLost,
      ...headroom(candidate),
      pool,
      provider,
      starts: facts.flexibleStartsInEpoch,
      lastJobFailed: facts.lastJobFailed,
      last: entitlement.key === null ? null : (facts.lastEntitlementStart ?? 0),
      tie,
      budgets,
    };
  });
  return { ...time, rows };
}

export function chooseAutoQuotaRoute(
  candidates: readonly AutoQuotaCandidate[],
  time: AutoQuotaPolicyTime,
  reviewOfDriver?: AutoQuotaEntitlement["driver"],
  standingOf?: (candidate: AutoQuotaCandidate) => AutoModelStanding,
  requestId?: string,
) {
  const replay = quotaRanking(candidates, time, reviewOfDriver, standingOf, requestId);
  const result = rankQuota(replay);
  if (!result) return null;
  return {
    winner: candidates[replay.rows.indexOf(result.winner)]!,
    alternative: result.alternative ? candidates[replay.rows.indexOf(result.alternative)]! : null,
    reason: result.reason,
    effectiveResetAtMs: result.effectiveResetAtMs,
    alternativeResetAtMs: result.alternativeResetAtMs,
    comparisonUnavailable: result.comparisonUnavailable,
    comparisonFailure: result.comparisonFailure,
    replay,
  };
}

// Retained exclusively as a counterfactual for offline comparisons.
function minimum<T>(items: readonly T[], score: (item: T) => number): T[] {
  const values = items.map(score);
  const best = Math.min(...values);
  return items.filter((_, i) => values[i] === best);
}

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function rotatedAutoQuotaRoute(routes: readonly AutoQuotaCandidate[]): AutoQuotaCandidate {
  const provider = minimum(routes, (r) => r.facts.lastProviderStart ?? -Infinity)
    .map((r) => r.entitlement.driver)
    .sort(compareId)[0]!;
  const accounts = minimum(
    routes.filter((r) => r.entitlement.driver === provider),
    (r) => r.facts.lastEntitlementStart ?? -Infinity,
  );
  const account = accounts.map((r) => r.entitlement.key ?? "").sort(compareId)[0]!;
  return minimum(
    accounts.filter((r) => (r.entitlement.key ?? "") === account),
    (r) => r.facts.lastInstanceStart ?? -Infinity,
  ).sort(
    (a, b) =>
      compareId(a.route.selection.instanceId, b.route.selection.instanceId) ||
      compareId(a.route.selection.model, b.route.selection.model),
  )[0]!;
}

export function compareAutoQuotaChoices(
  candidates: readonly AutoQuotaCandidate[],
  time: AutoQuotaPolicyTime,
  legacySelection: AutoQuotaRoute["selection"] | null,
) {
  const decision = chooseAutoQuotaRoute(candidates, time);
  const startable = candidates.filter(canStartNow);
  return {
    proposed: decision?.winner.route.selection ?? null,
    reason: decision?.reason ?? null,
    rotation: startable.length ? rotatedAutoQuotaRoute(startable).route.selection : null,
    legacy: legacySelection,
  };
}
