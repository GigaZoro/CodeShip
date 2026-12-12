import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";

import { createUsageStopReplay } from "./037_UsageStopReplay.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A follow-up can reuse the message's turn item, hiding the original steer.
  yield* sql`CREATE INDEX usage_stop_commanded_steer_idx ON orchestration_events (
    (payload_json ->> 'runId'), (payload_json ->> 'nodeId')
  ) WHERE ${commandedSteer(sql)}`;
  yield* sql`DROP VIEW usage_stop_replay`;
  yield* createUsageStopReplay(
    sql,
    commandedSteerExists(sql, sql.literal("initiating.payload_json ->> 'userMessageId'")),
  );
});

const commandedSteer = (sql: SqlClient.SqlClient) =>
  sql.literal(`application_event_version = 2 AND command_id IS NOT NULL
    AND event_type = 'turn-item.updated' AND payload_json ->> 'type' = 'user_message'
    AND payload_json ->> 'status' = 'completed'
    AND payload_json ->> 'inputIntent' IN ('steer', 'promoted_queued_to_steer')`);

export function commandedSteerExists(sql: SqlClient.SqlClient, message: Fragment) {
  return sql`EXISTS (
    SELECT 1 FROM orchestration_events steer
    WHERE ${commandedSteer(sql)}
      -- Unary + removes TEXT affinity so SQLite can seek both JSON expression keys.
      AND steer.payload_json ->> 'runId' = +attempt.run_id
      AND steer.payload_json ->> 'nodeId' = +attempt.root_node_id
      AND steer.payload_json ->> 'messageId' IS NOT ${message}
      AND NOT EXISTS (SELECT 1 FROM usage_stop_missed_steers missed
        WHERE missed.provider_turn_id = steer.payload_json ->> 'providerTurnId'
          AND missed.message_id = steer.payload_json ->> 'messageId')
  )`;
}
