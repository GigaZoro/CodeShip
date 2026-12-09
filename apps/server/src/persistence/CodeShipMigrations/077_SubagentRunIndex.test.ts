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
    FROM orchestration_v2_projection_threads AS thread
    CROSS JOIN orchestration_v2_projection_runs AS run
      ON run.thread_id = thread.thread_id
      AND run.status IN ('preparing', 'starting', 'running', 'waiting')
    CROSS JOIN orchestration_v2_projection_subagents AS task
      ON task.thread_id = run.thread_id AND task.run_id = run.run_id
    WHERE thread.deleted_at IS NULL AND task.origin = 'app_owned'
  `;
  return rows.map((row) => row.detail).join("\n");
});

it.effect("077 reads an active run's tasks through the (thread_id, run_id) index", () =>
  Effect.gen(function* () {
    yield* runMigrations({ toCodeShipMigrationInclusive: 76 });
    assert.notInclude(yield* activeRunTasksPlan, "orchestration_v2_projection_subagents_run_idx");

    yield* runMigrations();

    assert.match(
      yield* activeRunTasksPlan,
      /SEARCH task USING INDEX orchestration_v2_projection_subagents_run_idx \(thread_id=\? AND run_id=\?\)/u,
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
