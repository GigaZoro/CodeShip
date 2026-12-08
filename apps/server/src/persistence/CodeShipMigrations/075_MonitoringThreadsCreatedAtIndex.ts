import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Supports bounded created_at window scans for monitoring fix-outcome before/after counts.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_created_at_idx
    ON orchestration_v2_projection_threads (created_at, thread_id)
  `;
});
