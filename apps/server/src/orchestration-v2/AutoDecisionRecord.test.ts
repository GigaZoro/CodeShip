import { assert, describe, expect, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import * as AutoDecisionRecord from "./AutoDecisionRecord.ts";
import { quotaEvidenceKey, recordQuotaShadow } from "./AutoQuotaShadow.ts";
import { readQuotaShadowReport } from "./autoQuotaReport.ts";
import { replayWeek } from "./testkit/autoQuotaWeek.ts";
import { quotaRanking } from "./autoQuotaPolicy.ts";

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

function quotaSample(requestId = "private-request", count = 4) {
  const week = replayWeek()[0]!;
  const candidates = Array.from({ length: count }, (_, i) => {
    const candidate = week.candidates[i % week.candidates.length]!;
    const selection = {
      ...candidate.route.selection,
      instanceId: ProviderInstanceId.make("private-instance-" + i),
      options: [{ id: "private-option", value: "private-value" }],
    };
    const route = { ...candidate.route, selection };
    const key = candidate.entitlement.key === null ? null : "private-account-" + i;
    return { ...candidate, route, entitlement: { ...candidate.entitlement, key, routes: [route] } };
  });
  const healthy = candidates[1]!;
  const atMs = week.time.nowMs;
  return {
    requestId,
    projectId: "private-project",
    workClass: "interactive",
    atMs,
    requestedAtMs: atMs,
    fundingEvidence: "known",
    proposed: {
      version: 1,
      driver: healthy.entitlement.driver,
      selection: healthy.route.selection,
      entitlement: healthy.entitlement.key,
      accountBinding: "private-binding",
      decidedAt: DateTime.formatIso(DateTime.makeUnsafe(atMs)),
      workClass: "interactive",
      reason: "available_capacity",
      alternative: null,
      observedAt: null,
      resetsAt: null,
      inventory: healthy.route.inventory,
    },
    rotation: candidates[0]!.route.selection,
    replay: quotaRanking(candidates, week.time, undefined, undefined, requestId),
  } as const;
}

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

describe("quota replay", () => {
  it.effect("records one anonymous choice across duplicate deliveries and retries", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const sample = quotaSample();

      yield* recordQuotaShadow(sample);
      yield* recordQuotaShadow(sample);
      yield* recordQuotaShadow({
        ...quotaSample("private-retry"),
        retryOfRunId: sampleEvent.runId,
      });

      const rows = yield* sql<{ thread_id: string; bytes: number }>`
        SELECT *, length(CAST(detail_json AS BLOB)) AS bytes FROM auto_decision_events
        WHERE kind = 'quota_replay'`;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.thread_id).toBe(quotaEvidenceKey("request", sample.requestId));
      expect(rows[0]!.bytes).toBeLessThanOrEqual(64 * 1024);
      expect(JSON.stringify(rows)).not.toContain("private-");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps the shadow but omits the whole replay when more than 64 routes compete", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;

      yield* recordQuotaShadow(quotaSample("private-oversize", 65));

      const rows = yield* sql`SELECT 1 FROM auto_decision_events WHERE kind = 'quota_replay'`;
      expect(rows).toHaveLength(0);
      expect(yield* readQuotaShadowReport(0)).toMatchObject({
        auto: { requested: 1 },
        replay: { requests: 0 },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("ignores malformed, future, oversized and out-of-range snapshots", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const sample = quotaSample();
      yield* recordQuotaShadow(sample);
      for (const id of ["broken", "future", "padded"]) yield* recordQuotaShadow(quotaSample(id));
      yield* sql`UPDATE auto_decision_events SET detail_json = CASE thread_id
        WHEN ${quotaEvidenceKey("request", "broken")} THEN '{'
        WHEN ${quotaEvidenceKey("request", "future")} THEN json_set(detail_json, '$.version', 99)
        WHEN ${quotaEvidenceKey("request", "padded")} THEN printf('%65536s', '') || detail_json
        ELSE detail_json END WHERE kind = 'quota_replay'`;

      const report = yield* readQuotaShadowReport(sample.atMs);
      const later = yield* readQuotaShadowReport(sample.atMs + 1);

      expect(report).toMatchObject({
        auto: { requested: 4 },
        replay: { requests: 1, floorViolations: 0, moneyViolations: 0 },
      });
      expect(later).toMatchObject({ replay: { requests: 0 } });
    }).pipe(Effect.provide(layerTest)),
  );
});
