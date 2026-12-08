import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A demand spans threads; runs_demand_idx leads with thread_id and cannot serve this lookup.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_demand_runs_idx
    ON orchestration_v2_projection_runs(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.demandId') END
    )
    WHERE status != 'queued'
  `;
  yield* sql`CREATE TABLE demand_budget (
    id INTEGER PRIMARY KEY, demand_id TEXT NOT NULL UNIQUE, class TEXT NOT NULL,
    used_tokens INTEGER NOT NULL, turns INTEGER NOT NULL, children INTEGER NOT NULL,
    first_at TEXT NOT NULL, updated_at TEXT NOT NULL, tripped_at TEXT NULL
  )`;
  yield* sql`CREATE INDEX demand_budget_class_updated_at ON demand_budget(class, updated_at)`;
  yield* sql`CREATE TRIGGER bound_demand_budget AFTER INSERT ON demand_budget
    BEGIN DELETE FROM demand_budget WHERE id <= NEW.id - 8192; END`;
});
