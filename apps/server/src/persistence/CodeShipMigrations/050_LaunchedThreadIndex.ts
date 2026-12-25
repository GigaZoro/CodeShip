import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Settlement asks which chats a chat launched on every sweep and every settle commit; only
  // launched chats carry launchedFrom, so the partial index holds just those rows. Settlement
  // queries repeat this WHERE clause exactly so SQLite can use it.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_launched_from_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.launchedFrom.threadId') END
    )
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.launchedFrom.threadId') END IS NOT NULL
  `;
});
