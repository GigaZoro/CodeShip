import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import {
  failedCheckEvent,
  loopGuardEvent,
  recordAutoDecisionEvent,
  routingDecisionEvents,
} from "./AutoDecisionRecord.ts";
import { withRiskFloor } from "./AutoComplexityRouting.ts";
import { ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AutoRouteDecision } from "@t3tools/contracts/orchestrationV2";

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
    autoAccount: true,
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
    const [event] = routingDecisionEvents({ run: autoRun, requested: effective, effective });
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
    const events = routingDecisionEvents({
      run: autoRun,
      requested,
      effective: withRiskFloor(requested, "Fix the refund ledger"),
    });
    assert.deepEqual(
      events.map((event) => [event.kind, event.detail]),
      [["risk_floor", { requested: "fast", floor: "deep" }]],
    );
    assert.deepEqual(
      routingDecisionEvents({
        run: autoRun,
        requested: { capabilityTier: "frontier" },
        effective: withRiskFloor({ capabilityTier: "frontier" }, "Fix the refund ledger"),
      }),
      [],
    );
  });

  it("records no risk floor when only the role's default raised the tier", () => {
    assert.deepEqual(
      routingDecisionEvents({
        run: { ...autoRun, autoRoute: reviewRoute },
        requested: undefined,
        effective: withRiskFloor(undefined, "Fix the typo in the README"),
      }),
      [],
    );
  });

  it("records nothing for a pinned launch Auto did not route", () => {
    const requested = { capabilityTier: "fast", escalateFrom: "standard" } as const;
    const { autoAccount: _auto, ...pinnedSelection } = autoRun.modelSelection;
    assert.deepEqual(
      routingDecisionEvents({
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
    const abort = loopGuardEvent(identity, {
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
      failedCheckEvent(identity, { check: "vitest", failureCount: 2 }).kind,
      "checks_failed_twice",
    );
  });
});

describe("auto_decision_events", () => {
  it.effect("stores an event and keeps only the newest 16384 rows", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* recordAutoDecisionEvent(
        failedCheckEvent(identity, { check: "vitest", failureCount: 2 }),
      );
      const [row] = yield* sql<{ kind: string; thread_id: string; demand_id: string }>`
        SELECT kind, thread_id, demand_id FROM auto_decision_events`;
      assert.deepEqual(row, {
        kind: "checks_failed_twice",
        thread_id: identity.threadId,
        demand_id: identity.demandId,
      });
      yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
        INSERT INTO auto_decision_events (observed_at, kind, thread_id, detail_json)
        SELECT '2026-01-01T00:00:00.000Z', 'escalation', 't', '{}' FROM n`;
      const [count] = yield* sql<{
        total: number;
      }>`SELECT COUNT(*) AS total FROM auto_decision_events`;
      assert.equal(count?.total, 16384);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("never fails the caller when the table is missing", () =>
    recordAutoDecisionEvent(failedCheckEvent(identity, { check: "vitest", failureCount: 2 })).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
    ),
  );
});
