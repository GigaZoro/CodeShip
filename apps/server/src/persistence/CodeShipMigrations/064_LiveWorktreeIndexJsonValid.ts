import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Migration 63 (main's 137) first indexed json_extract without json_valid, so writing a
  // malformed thread payload failed on databases that ran that form. ProjectionStore's hasOtherLiveWorktreeOwner repeats each guarded
  // expression exactly so SQLite still uses the partial index.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_live_worktree_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_live_worktree_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
    )
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END IS NOT NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.archivedAt') END IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END IS NOT 'settled'
  `;
});
