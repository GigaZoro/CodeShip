import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Only a launched chat still active holds its launcher, and most launched chats end settled or
  // archived, so the index keeps just the active ones. The settlement query repeats this WHERE
  // clause exactly so SQLite can use it.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_launched_from_idx`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_active_launched_from_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.launchedFrom.threadId') END
    )
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.launchedFrom.threadId') END IS NOT NULL
      AND json_extract(payload_json, '$.archivedAt') IS NULL
      AND json_extract(payload_json, '$.settledOverride') IS NOT 'settled'
  `;
});
