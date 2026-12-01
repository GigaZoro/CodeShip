import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Only unsettled, visible chats in a worktree count, and hasOtherLiveWorktreeOwner repeats this
  // WHERE exactly so SQLite uses it. json_valid guards each read: a malformed payload already in
  // the table would otherwise fail the build and stop startup. Migration 64 rebuilds this same
  // index for databases that ran the earlier unguarded form (main's 137).
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_live_worktree_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
    )
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END IS NOT NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.archivedAt') END IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END IS NOT 'settled'
  `;
});
