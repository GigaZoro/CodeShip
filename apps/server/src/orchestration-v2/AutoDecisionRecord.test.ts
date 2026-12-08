import { assert, describe, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import * as AutoDecisionRecord from "./AutoDecisionRecord.ts";

const layerTest = AutoDecisionRecord.layer.pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const sampleEvent = {
  kind: "budget_envelope",
  threadId: ThreadId.make("thread:record"),
  runId: RunId.make("run:record"),
  demandId: `demand:${"a".repeat(64)}`,
  detail: { class: "interactive", tokens: 100, turns: 5, children: 0, exceeded: ["tokens"] },
} satisfies AutoDecisionRecord.AutoDecisionEvent;

describe("AutoDecisionRecord", () => {
  it.effect("stores an event and keeps only the newest 16384 rows", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const decisions = yield* AutoDecisionRecord.AutoDecisionRecord;
      yield* decisions.record(sampleEvent);
      const [row] = yield* sql<{
        readonly kind: string;
        readonly thread_id: string;
        readonly run_id: string | null;
        readonly demand_id: string | null;
        readonly detail_json: string;
      }>`SELECT kind, thread_id, run_id, demand_id, detail_json FROM auto_decision_events`;
      assert.deepEqual(row, {
        kind: sampleEvent.kind,
        thread_id: sampleEvent.threadId,
        run_id: sampleEvent.runId,
        demand_id: sampleEvent.demandId,
        detail_json: JSON.stringify(sampleEvent.detail),
      });
      yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
        INSERT INTO auto_decision_events (observed_at, kind, thread_id, detail_json)
        SELECT '2026-01-01T00:00:00.000Z', 'budget_envelope', 't', '{}' FROM n`;
      const [count] = yield* sql<{
        readonly total: number;
      }>`SELECT COUNT(*) AS total FROM auto_decision_events`;
      assert.equal(count?.total, 16384);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("never fails the caller when the table is missing", () =>
    Effect.gen(function* () {
      const decisions = yield* AutoDecisionRecord.AutoDecisionRecord;
      yield* decisions.record(sampleEvent);
    }).pipe(Effect.provide(layerTest)),
  );
});
