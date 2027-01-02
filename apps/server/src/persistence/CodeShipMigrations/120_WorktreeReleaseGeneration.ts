import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE workspaces ADD COLUMN release_generation INTEGER NOT NULL DEFAULT 0`;
  // Server and standalone CLI upserts can repeat both the request and its millisecond.
  // Returning a claim to the queue keeps the original inspection valid.
  yield* sql`
    CREATE TRIGGER worktree_release_generation AFTER UPDATE OF queued_at ON workspaces
    WHEN NEW.release_stage IS NOT NULL AND (
      OLD.release_stage IS NULL OR (NEW.release_stage = 'queued' AND OLD.state <> 'releasing')
    )
    BEGIN
      UPDATE workspaces SET release_generation = OLD.release_generation + 1 WHERE id = NEW.id;
    END
  `;
});
