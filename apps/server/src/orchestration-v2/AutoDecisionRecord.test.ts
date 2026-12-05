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

const identity = {
  id: RunId.make("run:record"),
  threadId: ThreadId.make("thread:record"),
  demandId: `demand:${"a".repeat(64)}`,
};

describe("routingDecisionEvents", () => {
  it("records an escalation with its tiers and reason", () => {
    const effective = { escalateFrom: "standard", escalationReason: "checks_failed" } as const;
    const [event] = routingDecisionEvents({
      threadId: "thread:child",
      requested: effective,
      effective,
    });
    assert.deepEqual(event, {
      kind: "escalation",
      threadId: "thread:child",
      runId: undefined,
      demandId: undefined,
      detail: { from: "standard", to: "deep", reason: "checks_failed", minTier: null },
    });
  });

  it("records a risk floor only when it raised the tier", () => {
    const requested = { capabilityTier: "fast" } as const;
    const events = routingDecisionEvents({
      threadId: "thread:child",
      requested,
      effective: withRiskFloor(requested, "Fix the refund ledger"),
    });
    assert.deepEqual(
      events.map((event) => [event.kind, event.detail]),
      [["risk_floor", { requested: "fast", floor: "deep" }]],
    );
    assert.deepEqual(
      routingDecisionEvents({
        threadId: "thread:child",
        requested: { capabilityTier: "frontier" },
        effective: withRiskFloor({ capabilityTier: "frontier" }, "Fix the refund ledger"),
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
      errorSignature: "sig",
    });
    assert.equal(abort.demandId, identity.demandId);
    assert.equal(
      failedCheckEvent(identity, { command: "vitest", failureCount: 2 }).kind,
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
        failedCheckEvent(identity, { command: "vitest", failureCount: 2 }),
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
    recordAutoDecisionEvent(
      failedCheckEvent(identity, { command: "vitest", failureCount: 2 }),
    ).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
