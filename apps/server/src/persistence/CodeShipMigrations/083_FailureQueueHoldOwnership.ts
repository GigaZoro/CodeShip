import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A later Stop owns the hold even if a different turn subsequently failed.
  yield* sql`
    WITH owners AS MATERIALIZED (
      SELECT queued.run_id AS queued_id, failed.run_id AS failed_id
      FROM orchestration_v2_projection_runs queued
      JOIN orchestration_v2_projection_runs failed ON failed.run_id = (
        SELECT latest.run_id
        FROM orchestration_v2_projection_runs latest
        WHERE latest.thread_id = queued.thread_id
          AND latest.status <> 'queued'
          AND NOT (
            latest.status = 'cancelled'
            AND json_extract(latest.payload_json, '$.startedAt') IS NULL
          )
        ORDER BY latest.completed_at IS NULL DESC, latest.completed_at DESC,
          latest.ordinal DESC, latest.run_id DESC
        LIMIT 1
      )
      JOIN orchestration_v2_projection_turn_items error ON error.turn_item_id = (
        SELECT item.turn_item_id
        FROM orchestration_v2_projection_turn_items item
        WHERE item.run_id = failed.run_id AND item.type = 'error' AND item.status = 'failed'
          AND item.node_id IS json_extract(failed.payload_json, '$.rootNodeId')
        ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC
        LIMIT 1
      )
      WHERE queued.status = 'queued'
        AND json_extract(queued.payload_json, '$.queueHeld') IS 1
        AND json_extract(queued.payload_json, '$.queueHeldByFailure') IS NULL
        AND json_extract(queued.payload_json, '$.queueHeldByRestart') IS NOT 1
        AND json_extract(queued.payload_json, '$.queueHeldByRepoCap') IS NOT 1
        AND json_extract(queued.payload_json, '$.queueHeldByUpdateDrain') IS NOT 1
        AND failed.status = 'failed'
        AND julianday(failed.completed_at) >= julianday(queued.requested_at)
        AND (
          json_extract(error.payload_json, '$.failure.class') = 'transport_error'
          OR (
            json_extract(error.payload_json, '$.failure.class') = 'provider_error'
            AND json_extract(error.payload_json, '$.failure.code')
              IN ('api_error_529', 'overloaded', 'serverOverloaded', 'provider.overloaded')
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items stop
          WHERE stop.thread_id = queued.thread_id AND stop.type = 'run_interrupt_request'
            AND julianday(COALESCE(json_extract(stop.payload_json, '$.startedAt'), stop.updated_at))
              >= julianday(queued.requested_at)
        )
    )
    UPDATE orchestration_v2_projection_runs AS queued
    SET payload_json = json_set(queued.payload_json, '$.queueHeldByFailure', owners.failed_id)
    FROM owners
    WHERE queued.run_id = owners.queued_id
  `;
});
