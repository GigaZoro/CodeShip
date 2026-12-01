import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  compareAutoQuotaChoices,
  type AutoQuotaCandidate,
  type AutoQuotaPolicyTime,
} from "./autoQuotaPolicy.ts";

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
