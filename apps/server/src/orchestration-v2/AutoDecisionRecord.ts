import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export type AutoDecisionEventKind = "budget_envelope";

export interface AutoDecisionEvent {
  readonly kind: AutoDecisionEventKind;
  readonly threadId: string;
  readonly runId?: string | null | undefined;
  readonly demandId?: string | null | undefined;
  readonly detail: Readonly<Record<string, unknown>>;
}

const encodeDetail = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** Appends one row to `auto_decision_events`; a failed write is logged and never reaches the caller. */
export const recordAutoDecisionEvent = Effect.fn("AutoDecisionRecord.record")(
  function* (event: AutoDecisionEvent) {
    const sql = yield* SqlClient.SqlClient;
    const observedAt = DateTime.formatIso(yield* DateTime.now);
    const detailJson = yield* encodeDetail(event.detail);
    yield* sql`INSERT INTO auto_decision_events (observed_at, kind, thread_id, run_id, demand_id, detail_json)
    VALUES (${observedAt}, ${event.kind}, ${event.threadId}, ${event.runId ?? null},
      ${event.demandId ?? null}, ${detailJson})`;
  },
  Effect.ignoreCause({ log: true }),
);

export class AutoDecisionRecord extends Context.Service<
  AutoDecisionRecord,
  { readonly record: (event: AutoDecisionEvent) => Effect.Effect<void> }
>()("t3/orchestration-v2/AutoDecisionRecord") {}

export const layer = Layer.effect(
  AutoDecisionRecord,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const record = Effect.fn("AutoDecisionRecord.recordWithClient")((event: AutoDecisionEvent) =>
      recordAutoDecisionEvent(event).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
    );
    return { record };
  }),
);
