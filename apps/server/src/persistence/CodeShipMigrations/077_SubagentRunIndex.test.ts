import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const activeRunTasksPlan = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly detail: string }>`
    EXPLAIN QUERY PLAN
    SELECT DISTINCT task.thread_id
    FROM orchestration_v2_projection_runs AS run
    CROSS JOIN orchestration_v2_projection_threads AS thread
      ON thread.thread_id = run.thread_id AND thread.deleted_at IS NULL
    CROSS JOIN orchestration_v2_projection_subagents AS task
      ON task.thread_id = run.thread_id AND task.run_id = run.run_id
        WHERE run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      AND run.status <> 'queued'
      AND task.origin = 'app_owned'
  `;
  return rows.map((row) => row.detail).join("\n");
});

it.effect("077 reads an active run's tasks through the (thread_id, run_id) index", () =>
  Effect.gen(function* () {
    yield* runMigrations({ toCodeShipMigrationInclusive: 76 });
    assert.notInclude(yield* activeRunTasksPlan, "orchestration_v2_projection_subagents_run_idx");

    yield* runMigrations();

    const plan = yield* activeRunTasksPlan;
    assert.notMatch(plan, /\bSCAN (run|thread|task)\b/u);
    assert.match(
      plan,
      /SEARCH task USING INDEX orchestration_v2_projection_subagents_run_idx \(thread_id=\? AND run_id=\?\)/u,
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
