import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE claude_launches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      launch_id INTEGER,
      session_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      linked_plan_instance_id TEXT,
      history_dir TEXT NOT NULL,
      started_at_ms INTEGER NOT NULL,
      ended_at_ms INTEGER
    )
  `;
  // Which sessions an API credit account ran before this table is unknown. One that ran anything
  // this cycle counts as running since the cycle began, so no usage of its own is dropped.
  yield* sql`
    INSERT INTO claude_launches
      (session_id, instance_id, linked_plan_instance_id, history_dir, started_at_ms)
    SELECT '', instance_id, linked_plan_instance_id, '',
      COALESCE(CAST(strftime('%s', cycle_start) AS INTEGER) * 1000, 0)
    FROM api_credit_balances AS balance
    WHERE EXISTS (
      SELECT 1 FROM orchestration_v2_projection_run_attempts AS attempt
      WHERE attempt.provider_instance_id = balance.instance_id
        AND CASE WHEN json_valid(attempt.payload_json)
          THEN json_extract(attempt.payload_json, '$.startedAt') END >= balance.cycle_start
    ) OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_provider_sessions AS session
      WHERE session.provider_instance_id = balance.instance_id
        AND session.updated_at >= balance.cycle_start
    )
  `;
});
