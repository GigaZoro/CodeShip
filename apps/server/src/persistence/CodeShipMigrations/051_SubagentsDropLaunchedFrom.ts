import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Subagent children copied their parent's launchedFrom, so each one counted as a chat its
// grandparent launched and held that chat from settling. Only the launched chat keeps the link.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const affected = sql`
    SELECT thread_id FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.launchedFrom.threadId') END IS NOT NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END IS NOT NULL
  `;
  // The unary `+` keeps SQLite on the per-stream index instead of walking every v2 event.
  yield* sql`
    UPDATE orchestration_events
    SET payload_json = json_remove(payload_json, '$.launchedFrom')
    WHERE aggregate_kind = 'thread' AND stream_id IN (${affected})
      AND event_type LIKE 'thread.%' AND +application_event_version = 2
      AND json_type(payload_json, '$.launchedFrom') IS NOT NULL
  `;
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_remove(payload_json, '$.launchedFrom')
    WHERE thread_id IN (${affected})
  `;
});
