import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A remote task's launch, kept from before it is sent until its answer is recorded here, so a
  // restart between the two sends it again instead of failing a task that may start there.
  yield* sql`CREATE TABLE pending_remote_launches (
    task_id TEXT PRIMARY KEY REFERENCES orchestration_v2_projection_subagents(subagent_id) ON DELETE CASCADE,
    parent_thread_id TEXT NOT NULL,
    launch_json TEXT NOT NULL
  )`;
});
