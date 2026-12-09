import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const FALSE_EXHAUSTION_REASON = "Anthropic API credit is exhausted: Credit balance is too low.";

it.effect(
  "resets only zero-spend Credit balance is too low exhaustions with no grant or charge stop",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toCodeShipMigrationInclusive: 75 });
      const rows = [
        {
          id: "false-exhausted",
          state: "exhausted",
          checkSpend: 0,
          unpricedChecks: 0,
          exhaustedAt: "2026-12-09T12:55:12.877Z",
          reason: FALSE_EXHAUSTION_REASON,
          grantStoppedAt: null,
          chargeStoppedAt: null,
        },
        {
          id: "charge-stopped",
          state: "exhausted",
          checkSpend: 0,
          unpricedChecks: 0,
          exhaustedAt: "2026-12-09T12:55:12.877Z",
          reason: FALSE_EXHAUSTION_REASON,
          grantStoppedAt: null,
          chargeStoppedAt: "2026-12-09T12:00:00.000Z",
        },
        {
          id: "grant-stopped",
          state: "exhausted",
          checkSpend: 0,
          unpricedChecks: 0,
          exhaustedAt: "2026-12-09T12:55:12.877Z",
          reason: FALSE_EXHAUSTION_REASON,
          grantStoppedAt: "2026-12-09T12:00:00.000Z",
          chargeStoppedAt: null,
        },
        {
          id: "spent-check",
          state: "exhausted",
          checkSpend: 0.001,
          unpricedChecks: 0,
          exhaustedAt: "2026-12-09T12:55:12.877Z",
          reason: FALSE_EXHAUSTION_REASON,
          grantStoppedAt: null,
          chargeStoppedAt: null,
        },
        {
          id: "unpriced-check",
          state: "exhausted",
          checkSpend: 0,
          unpricedChecks: 1,
          exhaustedAt: "2026-12-09T12:55:12.877Z",
          reason: FALSE_EXHAUSTION_REASON,
          grantStoppedAt: null,
          chargeStoppedAt: null,
        },
        {
          id: "other-reason",
          state: "exhausted",
          checkSpend: 0,
          unpricedChecks: 0,
          exhaustedAt: "2026-12-09T12:55:12.877Z",
          reason: "Different exhaustion reason",
          grantStoppedAt: null,
          chargeStoppedAt: null,
        },
        {
          id: "already-available",
          state: "available",
          checkSpend: 0,
          unpricedChecks: 0,
          exhaustedAt: null,
          reason: null,
          grantStoppedAt: null,
          chargeStoppedAt: null,
        },
      ] as const;

      for (const row of rows) {
        yield* sql`
          INSERT INTO api_credit_balances (
            instance_id, linked_plan_instance_id, grant_usd, cycle_anchor, cycle_start, cycle_end,
            balance_state, checked_at, metering_started_at, exhausted_at, reason,
            check_spend_usd, unpriced_checks, grant_stopped_at, charge_stopped_at
          ) VALUES (
            ${row.id}, ${row.id}, 200, '2026-12-26T00:00:00.000Z',
            '2026-11-26T00:00:00.000Z', '2026-12-26T00:00:00.000Z',
            ${row.state}, '2026-12-09T12:55:12.877Z', '2026-11-26T00:00:00.000Z',
            ${row.exhaustedAt}, ${row.reason},
            ${row.checkSpend}, ${row.unpricedChecks}, ${row.grantStoppedAt}, ${row.chargeStoppedAt}
          )
        `;
      }

      yield* runMigrations();

      assert.deepStrictEqual(
        yield* sql`
          SELECT instance_id, balance_state, exhausted_at, reason, grant_stopped_at, charge_stopped_at
          FROM api_credit_balances
          ORDER BY instance_id
        `,
        [
          {
            instance_id: "already-available",
            balance_state: "available",
            exhausted_at: null,
            reason: null,
            grant_stopped_at: null,
            charge_stopped_at: null,
          },
          {
            instance_id: "charge-stopped",
            balance_state: "exhausted",
            exhausted_at: "2026-12-09T12:55:12.877Z",
            reason: FALSE_EXHAUSTION_REASON,
            grant_stopped_at: null,
            charge_stopped_at: "2026-12-09T12:00:00.000Z",
          },
          {
            instance_id: "false-exhausted",
            balance_state: "available",
            exhausted_at: null,
            reason: null,
            grant_stopped_at: null,
            charge_stopped_at: null,
          },
          {
            instance_id: "grant-stopped",
            balance_state: "exhausted",
            exhausted_at: "2026-12-09T12:55:12.877Z",
            reason: FALSE_EXHAUSTION_REASON,
            grant_stopped_at: "2026-12-09T12:00:00.000Z",
            charge_stopped_at: null,
          },
          {
            instance_id: "other-reason",
            balance_state: "exhausted",
            exhausted_at: "2026-12-09T12:55:12.877Z",
            reason: "Different exhaustion reason",
            grant_stopped_at: null,
            charge_stopped_at: null,
          },
          {
            instance_id: "spent-check",
            balance_state: "exhausted",
            exhausted_at: "2026-12-09T12:55:12.877Z",
            reason: FALSE_EXHAUSTION_REASON,
            grant_stopped_at: null,
            charge_stopped_at: null,
          },
          {
            instance_id: "unpriced-check",
            balance_state: "exhausted",
            exhausted_at: "2026-12-09T12:55:12.877Z",
            reason: FALSE_EXHAUSTION_REASON,
            grant_stopped_at: null,
            charge_stopped_at: null,
          },
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
