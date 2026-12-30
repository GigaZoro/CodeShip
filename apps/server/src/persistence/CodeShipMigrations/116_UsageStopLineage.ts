import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { createUsageStopReplay } from "./037_UsageStopReplay.ts";
import { commandedSteerExists } from "./038_UsageStopSteerTargets.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE usage_stop_decisions ADD COLUMN attempt_id TEXT`;
  yield* sql`ALTER TABLE usage_stop_decisions ADD COLUMN initiating_message_id TEXT`;
  yield* sql`CREATE INDEX usage_stop_attempt ON usage_stop_decisions(attempt_id) WHERE attempt_id IS NOT NULL`;

  yield* createUsageStopTriggers;
  yield* sql`UPDATE usage_stop_decisions SET attempt_sequence = attempt_sequence
    WHERE outcome = 'accepted' AND attempt_sequence IS NOT NULL`;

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

export const guardedSteer = (sql: SqlClient.SqlClient, prefix: "" | "OLD." | "steer.") => {
  const payload = `${prefix}payload_json`;
  const qualifier = sql.literal(prefix);
  const field = (key: string) =>
    sql.literal(`CASE WHEN json_valid(${payload}) THEN ${payload} ->> '${key}' END`);
  return {
    predicate: sql`${qualifier}application_event_version = 2 AND ${qualifier}command_id IS NOT NULL
      AND ${qualifier}event_type = 'turn-item.updated' AND ${field("type")} = 'user_message'
      AND ${field("status")} = 'completed'
      AND ${field("inputIntent")} IN ('steer','promoted_queued_to_steer')`,
    run: field("runId"),
    node: field("nodeId"),
    message: field("messageId"),
    providerTurn: field("providerTurnId"),
  };
};

export const createUsageStopTriggers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Capture only a unique starting message in the accepted command. The attempt projection
  // survives pruning and remains authoritative as the attempt settles.
  const message = sql.literal(
    "CASE WHEN json_valid(r.payload_json) THEN r.payload_json ->> 'userMessageId' END",
  );
  yield* sql`CREATE TRIGGER usage_stop_capture AFTER UPDATE OF attempt_sequence ON usage_stop_decisions
    WHEN NEW.outcome = 'accepted' AND NEW.attempt_sequence IS NOT NULL
      AND (OLD.attempt_id IS NULL OR OLD.attempt_sequence IS NOT NEW.attempt_sequence)
    BEGIN
      UPDATE usage_stop_decisions SET (attempt_id, initiating_message_id) = (
        SELECT a.attempt_id, MIN(${message})
        FROM orchestration_events c
        JOIN orchestration_v2_projection_run_attempts a
          ON a.thread_id = c.stream_id
          AND a.attempt_id = CASE WHEN json_valid(c.payload_json) THEN c.payload_json ->> 'id' END
          AND a.run_id = CASE WHEN json_valid(c.payload_json) THEN c.payload_json ->> 'runId' END
        JOIN orchestration_v2_projection_threads t ON t.thread_id = a.thread_id AND t.deleted_at IS NULL
        JOIN orchestration_events r ON r.command_id = c.command_id AND r.stream_id = c.stream_id
          AND r.event_type IN ('run.created','run.updated')
          -- A damaged sibling might contradict a valid message. Count it as missing evidence.
          AND (NOT json_valid(r.payload_json) OR (
            CASE WHEN json_valid(r.payload_json) THEN r.payload_json ->> 'id' END = a.run_id
            AND CASE WHEN json_valid(r.payload_json) THEN r.payload_json ->> 'activeAttemptId' END = a.attempt_id
          ))
        WHERE c.sequence = NEW.attempt_sequence AND c.event_type = 'run-attempt.created'
        GROUP BY a.attempt_id
        HAVING COUNT(DISTINCT ${message}) = 1
          AND COUNT(${message}) = COUNT(*)
      ) WHERE rowid = NEW.rowid;
    END`;

  // A follow-up can reuse the projected item. Once its commanded steer disappears,
  // invalidate the proof permanently unless delivery was known to have missed.
  const old = guardedSteer(sql, "OLD.");
  yield* sql`CREATE TRIGGER usage_stop_prune_steer BEFORE DELETE ON orchestration_events
    WHEN ${old.predicate}
      AND NOT EXISTS (SELECT 1 FROM usage_stop_missed_steers missed
        WHERE missed.provider_turn_id = ${old.providerTurn}
          AND missed.message_id = ${old.message})
    BEGIN
      UPDATE usage_stop_decisions SET initiating_message_id = NULL
      WHERE attempt_id IN (SELECT attempt_id FROM orchestration_v2_projection_run_attempts
        WHERE run_id = ${old.run} AND root_node_id = ${old.node})
        AND initiating_message_id IS NOT ${old.message};
    END`;
});
