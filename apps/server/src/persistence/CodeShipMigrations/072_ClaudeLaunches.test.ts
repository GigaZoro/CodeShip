import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const CYCLE_START = "2026-11-26T00:00:00.000Z";

it.effect("counts an API credit account that ran this cycle as running since the cycle began", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toCodeShipMigrationInclusive: 71 });
    for (const id of ["bad-cycle", "ran", "session", "earlier", "unused"])
      yield* sql`INSERT INTO api_credit_balances
        (instance_id, linked_plan_instance_id, grant_usd, cycle_anchor, cycle_start, cycle_end,
          balance_state, checked_at, metering_started_at)
        VALUES (${id}, ${`plan_${id}`}, 200, '', ${id === "bad-cycle" ? "" : CYCLE_START}, '2026-12-26T00:00:00.000Z',
          'available', '', '')`;
    for (const [id, payload] of [
      ["bad-cycle", '{"startedAt":"2026-12-01T00:00:00.000Z"}'],
      ["ran", '{"startedAt":"2026-12-01T00:00:00.000Z"}'],
      ["earlier", '{"startedAt":"2026-11-01T00:00:00.000Z"}'],
      ["unused", "{broken"],
    ] as const)
      yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
        (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
          provider_instance_id, provider_thread_id, status, payload_json)
        VALUES (${id}, 't', ${id}, 1, 'n', 'claudeAgent', ${id}, 'p', 'completed', ${payload})`;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions
      (provider_session_id, provider, provider_instance_id, status, updated_at, payload_json)
      VALUES ('s', 'claudeAgent', 'session', 'stopped', '2026-12-01T00:00:00.000Z', '{}')`;

    yield* runMigrations();

    assert.deepStrictEqual(
      yield* sql`SELECT session_id, instance_id, linked_plan_instance_id, started_at_ms, ended_at_ms
        FROM claude_launches ORDER BY instance_id`,
      ["bad-cycle", "ran", "session"].map((id) => ({
        session_id: "",
        instance_id: id,
        linked_plan_instance_id: `plan_${id}`,
        started_at_ms: id === "bad-cycle" ? 0 : Date.parse(CYCLE_START),
        ended_at_ms: null,
      })),
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
