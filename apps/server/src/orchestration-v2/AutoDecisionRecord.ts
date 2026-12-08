import type { AutoRoutingConstraints } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  defaultDelegatedCapabilityTier,
  resolveEffectiveCapabilityTier,
} from "@t3tools/shared/autoTierRouting";
import type { FailedCheckTrip, RunLoopAbortDecision } from "./RunLoopGuard.ts";

export type AutoDecisionEventKind =
  | "escalation"
  | "risk_floor"
  | "loop_guard"
  | "checks_failed_twice"
  | "budget_envelope";

export interface AutoDecisionEvent {
  readonly kind: AutoDecisionEventKind;
  readonly threadId: string;
  readonly runId?: string | null | undefined;
  readonly demandId?: string | null | undefined;
  readonly detail: Readonly<Record<string, unknown>>;
}

export class AutoDecisionRecord extends Context.Service<
  AutoDecisionRecord,
  {
    /** Appends one row to `auto_decision_events`; a failed write is logged and never fails callers. */
    readonly record: (event: AutoDecisionEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/AutoDecisionRecord") {}

const encodeDetail = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const record: AutoDecisionRecord["Service"]["record"] = Effect.fn("AutoDecisionRecord.record")(
    function* (event: AutoDecisionEvent) {
      const observedAt = DateTime.formatIso(yield* DateTime.now);
      const detailJson = yield* encodeDetail(event.detail);
      yield* sql`INSERT INTO auto_decision_events (observed_at, kind, thread_id, run_id, demand_id, detail_json)
        VALUES (${observedAt}, ${event.kind}, ${event.threadId}, ${event.runId ?? null},
          ${event.demandId ?? null}, ${detailJson})`;
    },
    Effect.ignoreCause({ log: true }),
  );
  return AutoDecisionRecord.of({ record });
});

export const layer = Layer.effect(AutoDecisionRecord, make);

/** The record when the layer provides it; a no-op where it does not (tests, tools). */
export const autoDecisionRecorder = Effect.map(
  Effect.serviceOption(AutoDecisionRecord),
  (record): AutoDecisionRecord["Service"]["record"] =>
    record._tag === "Some" ? record.value.record : () => Effect.void,
);

type RunIdentity = Pick<OrchestrationV2Run, "id" | "threadId" | "demandId">;

export const loopGuardEvent = (
  run: RunIdentity,
  decision: RunLoopAbortDecision,
): AutoDecisionEvent => ({
  kind: "loop_guard",
  threadId: run.threadId,
  runId: run.id,
  demandId: run.demandId,
  detail: {
    role: decision.role,
    code: decision.code,
    observedCount: decision.observedCount,
    limit: decision.limit,
  },
});

export const failedCheckEvent = (run: RunIdentity, trip: FailedCheckTrip): AutoDecisionEvent => ({
  kind: "checks_failed_twice",
  threadId: run.threadId,
  runId: run.id,
  demandId: run.demandId,
  detail: { check: trip.check, failureCount: trip.failureCount },
});

/**
 * What a delegated launch's routing constraints did to its first run: an escalation, and a risk
 * floor that raised the tier. A run Auto did not route (a pinned target) records nothing.
 */
export function routingDecisionEvents(input: {
  readonly run: Pick<
    OrchestrationV2Run,
    "id" | "threadId" | "demandId" | "modelSelection" | "autoRoute"
  >;
  readonly role?: string | undefined;
  readonly requested: AutoRoutingConstraints | undefined;
  readonly effective: AutoRoutingConstraints | undefined;
}): ReadonlyArray<AutoDecisionEvent> {
  const { run } = input;
  const autoRouted = run.autoRoute !== undefined || run.modelSelection.quotaAwareAuto === true;
  if (!autoRouted) return [];
  const identity = { threadId: run.threadId, runId: run.id, demandId: run.demandId };
  const defaultTier = defaultDelegatedCapabilityTier(input.role);
  const requestedTier = resolveEffectiveCapabilityTier(input.requested, defaultTier);
  const flooredTier = resolveEffectiveCapabilityTier(input.effective, defaultTier);
  const events: AutoDecisionEvent[] = [];
  if (input.effective?.escalateFrom !== undefined) {
    events.push({
      ...identity,
      kind: "escalation",
      detail: {
        from: input.effective.escalateFrom,
        to: run.autoRoute?.capabilityTier ?? flooredTier,
        reason: input.effective.escalationReason ?? null,
        minTier: input.effective.minTier ?? null,
      },
    });
  }
  if (flooredTier !== requestedTier) {
    events.push({
      ...identity,
      kind: "risk_floor",
      detail: { requested: requestedTier, floor: input.effective?.minTier ?? null },
    });
  }
  return events;
}
