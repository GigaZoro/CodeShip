import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Only the latest run can release this checkout. Never copy a reply or infer a receipt from a settlement.
  yield* sql`CREATE TABLE delegate_result_receipts (
    thread_id TEXT PRIMARY KEY REFERENCES orchestration_v2_projection_threads(thread_id) ON DELETE CASCADE,
    run_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    worktree_path TEXT NOT NULL,
    branch TEXT NOT NULL,
    session_id TEXT NOT NULL,
    parent_environment_id TEXT NOT NULL,
    parent_thread_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL
  )`;
  // The parent records both digests before completion. Only a matching stored task may send one.
  yield* sql`CREATE TABLE pending_delegate_result_receipts (
    task_id TEXT PRIMARY KEY REFERENCES orchestration_v2_projection_subagents(subagent_id) ON DELETE CASCADE,
    parent_thread_id TEXT NOT NULL,
    environment_id TEXT NOT NULL,
    child_thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    receipt TEXT NOT NULL,
    saved_result TEXT NOT NULL,
    attempted_at INTEGER NOT NULL
  )`;
});
