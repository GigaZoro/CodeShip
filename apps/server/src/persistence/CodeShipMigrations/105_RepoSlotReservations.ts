import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A refused blocker launch keeps its place in line across restarts, so its chat is still woken.
  yield* sql`CREATE TABLE repo_slot_reservations (
    requester_thread_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    repository_keys_json TEXT NOT NULL,
    slots INTEGER NOT NULL,
    seats INTEGER NOT NULL,
    delegating_thread_id TEXT,
    scope_key TEXT NOT NULL DEFAULT '',
    checkout_path TEXT,
    creates_worktree INTEGER NOT NULL,
    waits_for_seat INTEGER NOT NULL,
    since_ms INTEGER NOT NULL,
    renewed_at_ms INTEGER NOT NULL,
    offered_at_ms INTEGER,
    PRIMARY KEY (requester_thread_id, project_id, scope_key)
  )`;
});
