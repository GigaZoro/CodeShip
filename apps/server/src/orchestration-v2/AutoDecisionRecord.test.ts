import { assert, describe, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { AutoRouteDecision } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import * as AutoDecisionRecord from "./AutoDecisionRecord.ts";
import { withRiskFloor } from "@t3tools/shared/autoTierRouting";

const layerTest = AutoDecisionRecord.layer.pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const identity = {
  id: RunId.make("run:record"),
  threadId: ThreadId.make("thread:record"),
  demandId: `demand:${"a".repeat(64)}`,
};

const autoRun = {
  ...identity,
  modelSelection: {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus-5-5",
    quotaAwareAuto: true,
  },
};

const reviewRoute: AutoRouteDecision = {
  version: 1,
  driver: ProviderDriverKind.make("claudeAgent"),
  selection: autoRun.modelSelection,
  entitlement: null,
  decidedAt: "2026-12-06T00:00:00.000Z",
  workClass: "delegated",
  role: "review",
  capabilityTier: "deep",
  reason: "independent_review",
  alternative: null,
  resetsAt: null,
  observedAt: null,
  inventory: "unknown",
};

describe("routingDecisionEvents", () => {
  it("records an escalation with its tiers and reason", () => {
    const effective = { escalateFrom: "standard", escalationReason: "checks_failed" } as const;
    const [event] = AutoDecisionRecord.routingDecisionEvents({
      run: autoRun,
      requested: effective,
      effective,
    });
    assert.deepEqual(event, {
      kind: "escalation",
      threadId: identity.threadId,
      runId: identity.id,
      demandId: identity.demandId,
      detail: { from: "standard", to: "deep", reason: "checks_failed", minTier: null },
    });
  });

  it("records a risk floor only when it raised the tier", () => {
    const requested = { capabilityTier: "fast" } as const;
    const events = AutoDecisionRecord.routingDecisionEvents({
      run: autoRun,
      requested,
      effective: withRiskFloor(requested, "Fix the refund ledger"),
    });
    assert.deepEqual(
      events.map((event) => [event.kind, event.detail]),
      [["risk_floor", { requested: "fast", floor: "deep" }]],
    );
    assert.deepEqual(
      AutoDecisionRecord.routingDecisionEvents({
        run: autoRun,
        requested: { capabilityTier: "frontier" },
        effective: withRiskFloor({ capabilityTier: "frontier" }, "Fix the refund ledger"),
      }),
      [],
    );
  });

  it("records no risk floor when only the role's default raised the tier", () => {
    assert.deepEqual(
      AutoDecisionRecord.routingDecisionEvents({
        run: { ...autoRun, autoRoute: reviewRoute },
        role: "review",
        requested: undefined,
        effective: withRiskFloor(undefined, "Fix the typo in the README"),
      }),
      [],
    );
    assert.deepEqual(
      AutoDecisionRecord.routingDecisionEvents({
        run: { ...autoRun, autoRoute: reviewRoute },
        role: "review",
        requested: undefined,
        effective: withRiskFloor(undefined, "Review the authentication change."),
      }),
      [],
    );
    const explicitFastReview = AutoDecisionRecord.routingDecisionEvents({
      run: { ...autoRun, autoRoute: reviewRoute },
      role: "review",
      requested: { capabilityTier: "fast" },
      effective: withRiskFloor({ capabilityTier: "fast" }, "Review the authentication change."),
    });
    assert.deepEqual(
      explicitFastReview.map((event) => [event.kind, event.detail]),
      [["risk_floor", { requested: "fast", floor: "deep" }]],
    );
  });

  it("records nothing for a pinned launch Auto did not route", () => {
    const requested = { capabilityTier: "fast", escalateFrom: "standard" } as const;
    const { quotaAwareAuto: _auto, ...pinnedSelection } = autoRun.modelSelection;
    assert.deepEqual(
      AutoDecisionRecord.routingDecisionEvents({
        run: { ...autoRun, modelSelection: pinnedSelection },
        requested,
        effective: withRiskFloor(requested, "Patch the security hole in the login handler"),
      }),
      [],
    );
  });
});

describe("run events", () => {
  it("carries the run's demand and the guard's evidence", () => {
    const abort = AutoDecisionRecord.loopGuardEvent(identity, {
      code: "thrash_circuit_breaker",
      role: "delegated",
      reason: "r",
      observedCount: 3,
      limit: 3,
      errorSignature: "sig",
    });
    assert.deepEqual(abort.detail, {
      role: "delegated",
      code: "thrash_circuit_breaker",
      observedCount: 3,
      limit: 3,
    });
    assert.notInclude(JSON.stringify(abort), "sig");
    assert.equal(abort.demandId, identity.demandId);
    assert.equal(
      AutoDecisionRecord.failedCheckEvent(identity, { check: "vitest", failureCount: 2 }).kind,
      "checks_failed_twice",
    );
  });
});

describe("AutoDecisionRecord", () => {
  it.effect("stores an event and keeps only the newest 16384 rows", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const decisions = yield* AutoDecisionRecord.AutoDecisionRecord;
      yield* decisions.record(
        AutoDecisionRecord.failedCheckEvent(identity, { check: "vitest", failureCount: 2 }),
      );
      const [row] = yield* sql<{
        readonly kind: string;
        readonly thread_id: string;
        readonly demand_id: string | null;
      }>`SELECT kind, thread_id, demand_id FROM auto_decision_events`;
      assert.deepEqual(row, {
        kind: "checks_failed_twice",
        thread_id: identity.threadId,
        demand_id: identity.demandId,
      });
      yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
        INSERT INTO auto_decision_events (observed_at, kind, thread_id, detail_json)
        SELECT '2026-01-01T00:00:00.000Z', 'escalation', 't', '{}' FROM n`;
      const [count] = yield* sql<{
        readonly total: number;
      }>`SELECT COUNT(*) AS total FROM auto_decision_events`;
      assert.equal(count?.total, 16384);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("never fails the caller when the table is missing", () =>
    Effect.gen(function* () {
      const decisions = yield* AutoDecisionRecord.AutoDecisionRecord;
      yield* decisions.record(
        AutoDecisionRecord.failedCheckEvent(identity, { check: "vitest", failureCount: 2 }),
      );
    }).pipe(Effect.provide(layerTest)),
  );
});
