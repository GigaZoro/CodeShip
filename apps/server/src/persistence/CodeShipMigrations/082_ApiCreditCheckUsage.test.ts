import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";

it.effect("keeps legacy costs and stops intact when auxiliary receipt tracking starts", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Reproduce a released database with migrations 83-99 and no receipt ledger at 82.
    yield* runMigrations({ toCodeShipMigrationInclusive: 99 });
    yield* sql`DROP TABLE api_credit_check_usage`;
    yield* sql`DROP INDEX text_generation_usage_provider_time_idx`;
    yield* sql`DELETE FROM codeship_migrations WHERE migration_id = 82`;
    const released =
      yield* sql`SELECT * FROM codeship_migrations WHERE migration_id BETWEEN 83 AND 99 ORDER BY migration_id`;
    assert.lengthOf(released, 17);
    yield* sql`INSERT INTO api_credit_balances (
      instance_id, linked_plan_instance_id, grant_usd, cycle_anchor, cycle_start, cycle_end,
      balance_state, checked_at, metering_started_at, check_spend_usd, unpriced_checks,
      grant_stopped_at, charge_stopped_at
    ) VALUES ('owner','owner',200,'2026-12-26','2026-11-26','2026-12-26','available',
      '2026-12-10','2026-11-26',0.0520619,1,'2026-12-10','2026-12-11')`;
    const before = yield* sql`SELECT * FROM api_credit_balances`;
    yield* runMigrations({ toCodeShipMigrationInclusive: 82 });
    assert.deepStrictEqual(yield* sql`SELECT * FROM api_credit_balances`, before);
    assert.deepStrictEqual(yield* sql`SELECT * FROM api_credit_check_usage`, []);
    yield* runMigrations();
    yield* runMigrations();
    assert.deepStrictEqual(
      yield* sql`SELECT * FROM codeship_migrations WHERE migration_id BETWEEN 83 AND 99 ORDER BY migration_id`,
      released,
    );
    const [upgraded] = yield* sql`SELECT * FROM api_credit_balances`;
    assert.deepStrictEqual(upgraded, {
      ...before[0],
      billing_confirmed_at: null,
      billing_confirmed_until: null,
      billing_binding: null,
      charge_stop_reason: null,
      charge_lifted_at: null,
      // The old stop remains in force without inventing a priced history for it.
      grant_stop_history_usd: null,
      probe_count_in_cycle: null,
      probe_spend_usd: null,
    });
    const plan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN
      SELECT model FROM text_generation_usage WHERE provider_instance_id='owner'
      AND occurred_at >= '2026-11-26' AND occurred_at < '2026-12-26'`;
    assert.include(
      plan.map((row) => row.detail).join(" "),
      "text_generation_usage_provider_time_idx",
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
