import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Settlement asks whether another live chat shares a worktree before every settle decision on
  // it. Only unsettled, visible chats in a worktree count, so the partial index holds just those;
  // the query repeats this WHERE clause exactly so SQLite can use it.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_live_worktree_idx
    ON orchestration_v2_projection_threads(json_extract(payload_json, '$.worktreePath'))
    WHERE deleted_at IS NULL
      AND json_extract(payload_json, '$.worktreePath') IS NOT NULL
      AND json_extract(payload_json, '$.archivedAt') IS NULL
      AND json_extract(payload_json, '$.settledOverride') IS NOT 'settled'
  `;
});
