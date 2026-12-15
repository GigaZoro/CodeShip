import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE worktree_unused_side_chats (
      thread_id TEXT PRIMARY KEY NOT NULL REFERENCES orchestration_v2_projection_threads(thread_id) ON DELETE CASCADE,
      command_id TEXT NOT NULL,
      purge_effect_id TEXT NOT NULL,
      deleted_at TEXT NOT NULL,
      project_id TEXT NOT NULL,
      worktree_path TEXT NOT NULL,
      branch TEXT NOT NULL,
      root_thread_id TEXT NOT NULL,
      parent_thread_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('refused', 'unproven', 'pending', 'completed'))
    )
  `;
  // Only the worker that finishes this purge can complete its receipt. The outbox
  // drops successful requests after retention, so commit both facts together.
  yield* sql`
    CREATE TRIGGER worktree_unused_side_chat_purged
    AFTER UPDATE OF status ON orchestration_v2_effect_outbox
    WHEN NEW.effect_type = 'thread-content.purge' AND OLD.status = 'running' AND NEW.status = 'succeeded'
    BEGIN
      UPDATE worktree_unused_side_chats SET state = 'completed'
      WHERE thread_id = NEW.thread_id AND command_id = NEW.command_id
        AND purge_effect_id = NEW.effect_id AND state = 'pending';
    END
  `;
});
