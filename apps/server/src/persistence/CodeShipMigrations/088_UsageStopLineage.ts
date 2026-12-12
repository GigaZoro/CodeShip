import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { createUsageStopReplay } from "./037_UsageStopReplay.ts";
import { commandedSteerExists } from "./038_UsageStopSteerTargets.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE usage_stop_decisions ADD COLUMN attempt_id TEXT`;
  yield* sql`ALTER TABLE usage_stop_decisions ADD COLUMN initiating_message_id TEXT`;
  yield* sql`CREATE INDEX usage_stop_attempt ON usage_stop_decisions(attempt_id) WHERE attempt_id IS NOT NULL`;

  // Capture only a unique starting message in the accepted command. The attempt projection
  // survives pruning and remains authoritative as the attempt settles.
  yield* sql`CREATE TRIGGER usage_stop_capture AFTER UPDATE OF attempt_sequence ON usage_stop_decisions
    WHEN NEW.outcome = 'accepted' AND NEW.attempt_sequence IS NOT NULL
      AND (OLD.attempt_id IS NULL OR OLD.attempt_sequence IS NOT NEW.attempt_sequence)
    BEGIN
      UPDATE usage_stop_decisions SET (attempt_id, initiating_message_id) = (
        SELECT a.attempt_id, MIN(r.payload_json ->> 'userMessageId')
        FROM orchestration_events c
        JOIN orchestration_v2_projection_run_attempts a
          ON a.attempt_id = c.payload_json ->> 'id' AND a.thread_id = c.stream_id
          AND a.run_id = c.payload_json ->> 'runId'
        JOIN orchestration_v2_projection_threads t ON t.thread_id = a.thread_id AND t.deleted_at IS NULL
        JOIN orchestration_events r ON r.command_id = c.command_id AND r.stream_id = c.stream_id
          AND r.event_type IN ('run.created','run.updated')
          AND r.payload_json ->> 'id' = a.run_id
          AND r.payload_json ->> 'activeAttemptId' = a.attempt_id
        WHERE c.sequence = NEW.attempt_sequence AND c.event_type = 'run-attempt.created'
        GROUP BY a.attempt_id
        HAVING COUNT(DISTINCT r.payload_json ->> 'userMessageId') = 1
          AND COUNT(r.payload_json ->> 'userMessageId') = COUNT(*)
      ) WHERE rowid = NEW.rowid;
    END`;
  yield* sql`UPDATE usage_stop_decisions SET attempt_sequence = attempt_sequence
    WHERE outcome = 'accepted' AND attempt_sequence IS NOT NULL`;

  // A follow-up can reuse the projected item. Once its commanded steer disappears,
  // invalidate the proof permanently unless delivery was known to have missed.
  yield* sql`CREATE TRIGGER usage_stop_prune_steer BEFORE DELETE ON orchestration_events
    WHEN OLD.application_event_version = 2 AND OLD.command_id IS NOT NULL
      AND OLD.event_type = 'turn-item.updated' AND OLD.payload_json ->> 'type' = 'user_message'
      AND OLD.payload_json ->> 'status' = 'completed'
      AND OLD.payload_json ->> 'inputIntent' IN ('steer','promoted_queued_to_steer')
      AND NOT EXISTS (SELECT 1 FROM usage_stop_missed_steers missed
        WHERE missed.provider_turn_id = OLD.payload_json ->> 'providerTurnId'
          AND missed.message_id = OLD.payload_json ->> 'messageId')
    BEGIN
      UPDATE usage_stop_decisions SET initiating_message_id = NULL
      WHERE attempt_id IN (SELECT attempt_id FROM orchestration_v2_projection_run_attempts
        WHERE run_id = OLD.payload_json ->> 'runId' AND root_node_id = OLD.payload_json ->> 'nodeId')
        AND initiating_message_id IS NOT OLD.payload_json ->> 'messageId';
    END`;
  yield* sql`CREATE TRIGGER usage_stop_delete_thread AFTER UPDATE OF deleted_at ON orchestration_v2_projection_threads
    WHEN NEW.deleted_at IS NOT NULL
    BEGIN
      UPDATE usage_stop_decisions SET attempt_id = NULL, initiating_message_id = NULL
      WHERE attempt_id IN (SELECT attempt_id FROM orchestration_v2_projection_run_attempts
        WHERE thread_id = NEW.thread_id);
    END`;
  yield* sql`DROP VIEW usage_stop_replay`;
  const message = sql.literal("d.initiating_message_id");
  yield* createUsageStopReplay(sql, commandedSteerExists(sql, message), {
    message,
    joins: sql`LEFT JOIN orchestration_v2_projection_run_attempts attempt ON attempt.attempt_id = d.attempt_id`,
  });
});
