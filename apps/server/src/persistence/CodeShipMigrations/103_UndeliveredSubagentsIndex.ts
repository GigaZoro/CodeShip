import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Sparse partial index over finished app-owned tasks whose results have not yet been delivered,
  // so shell snapshot reads and `may_be_live` stay O(undelivered) instead of scanning settled history.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_undelivered_idx
    ON orchestration_v2_projection_subagents(
      thread_id,
      run_id,
      completed_at,
      updated_at,
      subagent_id,
      child_thread_id
    )
    WHERE status IN ('completed', 'failed', 'cancelled', 'interrupted')
      AND completion_delivery_state IN ('pending', 'claimed')
      AND origin = 'app_owned'
  `;
});
