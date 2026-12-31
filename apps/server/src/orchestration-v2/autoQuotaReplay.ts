import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { quotaTier } from "@t3tools/shared/usageLimits";
import {
  compareAutoQuotaChoices,
  type AutoQuotaCandidate,
  type AutoQuotaPolicyTime,
} from "./autoQuotaPolicy.ts";
import { rankQuota, type QuotaRanking } from "./autoQuotaRanking.ts";

export const MAX_QUOTA_REPLAY_BYTES = 64 * 1024;
const MAX_ROUTES = 64;

const amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const optionalAmount = Schema.NullOr(amount);
const budget = Schema.Struct({
  remaining: amount,
  full: amount,
  reserved: amount,
  fixedPerHour: optionalAmount,
  resetAtMs: optionalAmount,
  refill: optionalAmount,
  chargeDelayMs: optionalAmount,
});
// The allowlist excludes identifiers even if callers later attach them to ranking inputs.
const row = Schema.Struct({
  paid: Schema.Boolean,
  signIn: Schema.Boolean,
  sameDriver: Schema.Boolean,
  tierDistance: amount,
  family: Schema.NullOr(Schema.Natural),
  versionsBehind: Schema.Natural,
  usedUp: Schema.Boolean,
  modelPreference: Schema.optionalKey(
    Schema.Struct({ group: Schema.Natural, preferred: Schema.Boolean }),
  ),
  planResetMs: optionalAmount,
  unreadWeek: Schema.Boolean,
  settled: Schema.Boolean,
  accepted: optionalAmount,
  prospective: optionalAmount,
  draining: Schema.Boolean,
  room: Schema.NullOr(amount.check(Schema.isLessThanOrEqualTo(100))),
  pool: Schema.Natural,
  provider: Schema.Natural,
  starts: Schema.Natural,
  lastJobFailed: Schema.Boolean,
  last: optionalAmount,
  tie: optionalAmount,
  budgets: Schema.NullOr(Schema.Array(budget).check(Schema.isMinLength(1))),
});
const snapshot = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(3),
    ranking: Schema.Struct({
      nowMs: amount,
      epochStartMs: amount,
      expiryHorizonMs: amount,
      flexibleArrivalsPerHour: optionalAmount,
      rows: Schema.Array(row).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_ROUTES)),
    }),
  }),
);
const encodeSnapshot = Schema.encodeOption(snapshot);
const decodeSnapshot = Schema.decodeOption(snapshot, { onExcessProperty: "error" });

export function encodeQuotaReplay(ranking: QuotaRanking): string | null {
  // Dropping individual routes could make a bad choice look unavoidable.
  if (ranking.rows.length > MAX_ROUTES) return null;
  const detail = encodeSnapshot({ version: 3, ranking });
  return Option.isSome(detail) && Buffer.byteLength(detail.value) <= MAX_QUOTA_REPLAY_BYTES
    ? detail.value
    : null;
}

export function replayQuotaSnapshot(detail: string) {
  if (Buffer.byteLength(detail) > MAX_QUOTA_REPLAY_BYTES) return null;
  const decoded = decodeSnapshot(detail);
  if (Option.isNone(decoded)) return null;
  const { ranking } = decoded.value;
  const decision = rankQuota(ranking);
  if (!decision) return null;
  const { winner, eligible } = decision;
  return {
    floorViolation: quotaTier(winner) === 2 && eligible.some((r) => quotaTier(r) < 2),
    moneyViolation: winner.paid && ranking.rows.some((r) => !r.paid),
    rotation: decision.reason === "provider_rotation",
  };
}

/** All choices use the immutable inputs available when the request arrived. */
export function replayAutoQuotaChoices(
  decisions: readonly {
    readonly requestId: string;
    readonly time: AutoQuotaPolicyTime;
    readonly candidates: readonly AutoQuotaCandidate[];
    readonly legacySelection: ModelSelection | null;
  }[],
) {
  const seen = new Set<string>();
  return decisions.flatMap((record) => {
    if (seen.has(record.requestId)) return [];
    seen.add(record.requestId);
    return [
      {
        requestId: record.requestId,
        ...compareAutoQuotaChoices(record.candidates, record.time, record.legacySelection),
      },
    ];
  });
}

/** One finalized real request or synthetic scenario outcome. Shadow choices produce no outcomes. */
export interface AutoQuotaOutcome {
  readonly requestId: string;
  readonly completed: boolean;
  readonly calibrationKnown: boolean;
  readonly quotaStopped: boolean;
  readonly avoidableUnavailability: boolean | null;
  readonly usefulDemandBeforeExpiry: boolean | null;
  readonly paidUsd: number | null;
  readonly latencyMs: number | null;
  readonly qualityAccepted: boolean | null;
  readonly panel: {
    readonly requestedRounds: number;
    readonly completedRounds: number;
    readonly started: boolean;
  } | null;
}

function observations(values: readonly (boolean | null)[]) {
  const known = values.filter((v) => v !== null);
  return { yes: known.filter(Boolean).length, known: known.length };
}

export function summarizeAutoQuotaOutcomes(outcomes: readonly AutoQuotaOutcome[]) {
  const rows = [...new Map(outcomes.map((r) => [r.requestId, r])).values()];
  const panels = rows.flatMap((r) => (r.panel ? [r.panel] : []));
  const paid = rows.flatMap((r) =>
    r.paidUsd !== null && Number.isFinite(r.paidUsd) && r.paidUsd >= 0 ? [r.paidUsd] : [],
  );
  const latency = rows
    .flatMap((r) =>
      r.latencyMs !== null && Number.isFinite(r.latencyMs) && r.latencyMs >= 0 ? [r.latencyMs] : [],
    )
    .sort((a, b) => a - b);
  return {
    requested: rows.length,
    completed: rows.filter((r) => r.completed).length,
    quotaStops: rows.filter((r) => r.quotaStopped).length,
    unknownCalibration: rows.filter((r) => !r.calibrationKnown).length,
    avoidableUnavailability: observations(rows.map((r) => r.avoidableUnavailability)),
    usefulDemandBeforeExpiry: observations(rows.map((r) => r.usefulDemandBeforeExpiry)),
    qualityAccepted: observations(rows.map((r) => r.qualityAccepted)),
    paid: {
      usd: paid.length ? paid.reduce((sum, value) => sum + value, 0) : null,
      known: paid.length,
    },
    latency: {
      p95Ms: latency.length ? latency[Math.ceil(latency.length * 0.95) - 1]! : null,
      known: latency.length,
    },
    panels: {
      requested: panels.length,
      full: panels.filter((p) => p.started && p.completedRounds === p.requestedRounds).length,
      partial: panels.filter((p) => p.started && p.completedRounds < p.requestedRounds).length,
      noStart: panels.filter((p) => !p.started).length,
      requiredRounds: panels.reduce((sum, p) => sum + p.requestedRounds, 0),
      completedRounds: panels.reduce((sum, p) => sum + p.completedRounds, 0),
    },
  };
}
