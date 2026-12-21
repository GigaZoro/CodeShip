import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { QuotaRanking } from "./autoQuotaRanking.ts";
import { encodeQuotaReplay } from "./autoQuotaReplay.ts";

/** Only the request that inserted the shadow can add its anonymous replay. */
export const recordQuotaReplay = Effect.fn("AutoDecisionRecord.replay")(function* (
  key: string,
  atMs: number,
  ranking: QuotaRanking,
) {
  const detail = encodeQuotaReplay(ranking);
  if (detail === null) return;
  const sql = yield* SqlClient.SqlClient;
  const observed = DateTime.formatIso(DateTime.makeUnsafe(atMs));
  yield* sql`INSERT INTO auto_decision_events (observed_at, kind, thread_id, detail_json)
    VALUES (${observed}, 'quota_replay', ${key}, ${detail})`;
});

export type AutoDecisionEventKind = "budget_envelope" | "recovery_resume";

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
