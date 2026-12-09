import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Repository-slot counting reads each active run's own tasks (ProjectionStore.getTurnCommandCheckouts).
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_run_idx
    ON orchestration_v2_projection_subagents(thread_id, run_id)
  `;
});
