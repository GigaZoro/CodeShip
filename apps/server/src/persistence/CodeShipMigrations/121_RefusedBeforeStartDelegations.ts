import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Leave legacy remote rows counted (text + stoppedThere is ambiguous; peer readThread reconciles
// them on limit hit) and backfill only local root failures proven unstarted by their child tables.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TEMP TABLE refused_before_start_local (
    id TEXT PRIMARY KEY,
    parent TEXT NOT NULL
  )`;

  yield* sql`INSERT INTO refused_before_start_local (id, parent)
    SELECT a.subagent_id, a.thread_id
    FROM orchestration_v2_projection_subagents AS a
    JOIN orchestration_v2_projection_threads AS c ON c.thread_id = a.child_thread_id
    WHERE a.origin = 'app_owned'
      AND a.status = 'failed'
      AND a.child_thread_id IS NOT NULL
      AND json_valid(a.payload_json)
      AND json_valid(c.payload_json)
      AND json_type(a.payload_json, '$.refusedBeforeStart') IS NOT 'true'
      AND json_type(a.payload_json, '$.result') = 'text'
      AND json_extract(a.payload_json, '$.cancelledRunId') IS NULL
      AND c.payload_json ->> '$.forkedFrom.type' = 'node'
      AND c.payload_json ->> '$.forkedFrom.nodeId' = a.subagent_id
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS r
        WHERE r.thread_id = a.child_thread_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS r
        WHERE r.thread_id = a.child_thread_id
          AND (
            r.status != 'failed'
            OR NOT json_valid(r.payload_json)
            OR json_extract(r.payload_json, '$.startedAt') IS NOT NULL
            OR json_type(r.payload_json, '$.restartDeliveryUnconfirmed') = 'true'
            OR json_extract(r.payload_json, '$.restartContinuationOfRunId') IS NOT NULL
            OR json_extract(r.payload_json, '$.manualContinuationOfRunId') IS NOT NULL
            OR json_extract(r.payload_json, '$.usageLimitContinuationOfRunId') IS NOT NULL
            OR json_extract(r.payload_json, '$.automaticContinuationOfRunId') IS NOT NULL
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_provider_turns AS pt
        WHERE pt.thread_id = a.child_thread_id
          AND (
            NOT json_valid(pt.payload_json)
            OR json_type(pt.payload_json, '$.promptDropped') IS NOT 'true'
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_run_attempts AS ra
        WHERE ra.thread_id = a.child_thread_id
          AND ra.provider_turn_id IS NOT NULL
      )`;

  yield* sql`UPDATE orchestration_v2_projection_subagents AS a
    SET payload_json = json_patch(a.payload_json, '{"refusedBeforeStart":true}')
    FROM refused_before_start_local AS change
    WHERE a.subagent_id = change.id`;

  yield* sql`UPDATE orchestration_events AS e
    SET payload_json = json_patch(e.payload_json, '{"refusedBeforeStart":true}')
    FROM refused_before_start_local AS change
    WHERE e.aggregate_kind = 'thread'
      AND e.stream_id IN (SELECT DISTINCT parent FROM refused_before_start_local)
      AND e.stream_id = change.parent
      AND +e.application_event_version = 2
      AND e.event_type = 'subagent.updated'
      AND json_valid(e.payload_json)
      AND e.payload_json ->> '$.id' = change.id
      AND e.payload_json ->> '$.status' = 'failed'
      AND json_type(e.payload_json, '$.result') = 'text'`;

  yield* sql`DROP TABLE refused_before_start_local`;

  yield* sql`CREATE INDEX IF NOT EXISTS orchestration_v2_item_delegate_limit
    ON orchestration_v2_projection_subagents(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.workKey') END
    )
    WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.workKey') END IS NOT NULL
      AND CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.refusedBeforeStart') END IS NOT 'true'`;
});
