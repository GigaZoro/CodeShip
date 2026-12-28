import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Subagents and forks copied the run that owns their source's Auto route. That run is not theirs, so
// a child on a named model counted as Auto without a route, and was parked when its slot came.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const foreign = yield* sql<{ readonly threadId: string; readonly relationship: string }>`
    SELECT thread.thread_id AS "threadId",
      json_extract(thread.payload_json, '$.lineage.relationshipToParent') AS relationship
    FROM orchestration_v2_projection_threads thread
    WHERE CASE WHEN json_valid(thread.payload_json) THEN
      json_extract(thread.payload_json, '$.lineage.relationshipToParent') IN ('subagent', 'fork')
      AND json_type(thread.payload_json, '$.autoRouteOwnerRunId') = 'text'
    END
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs owner
        WHERE owner.run_id = json_extract(thread.payload_json, '$.autoRouteOwnerRunId')
          AND owner.thread_id = thread.thread_id
      )
  `;
  const undecided: Array<string> = [];
  for (const { threadId, relationship } of foreign) {
    // A fork keeps its source's Auto pick and gets a route of its own. A subagent's model was named.
    const withoutOwner =
      relationship === "fork"
        ? sql`json_set(
            json_remove(payload_json, '$.autoRouteOwnerRunId'),
            '$.modelSelection.quotaAwareAuto', json('true')
          )`
        : sql`json_remove(payload_json, '$.autoRouteOwnerRunId')`;
    // Whole-thread events replace the thread on rebuild. The unary `+` keeps SQLite on the
    // per-stream index instead of walking every v2 event.
    yield* sql`
      UPDATE orchestration_events SET payload_json = ${withoutOwner}
      WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
        AND event_type LIKE 'thread.%' AND +application_event_version = 2
        AND CASE WHEN json_valid(payload_json) THEN
          json_type(payload_json, '$.autoRouteOwnerRunId') = 'text'
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs owner
            WHERE owner.run_id = json_extract(payload_json, '$.autoRouteOwnerRunId')
              AND owner.thread_id = ${threadId}
          )
        END
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_threads SET payload_json = ${withoutOwner}
      WHERE thread_id = ${threadId}
    `;
    if (relationship === "fork") continue;

    const parked = yield* sql<{
      readonly runId: string;
      readonly parkedSequence: number | null;
      readonly named: number | null;
    }>`
      SELECT run.run_id AS "runId", (
        SELECT event.sequence FROM orchestration_events event
        WHERE event.aggregate_kind = 'thread' AND event.stream_id = run.thread_id
          AND event.event_type = 'run.updated' AND +event.application_event_version = 2
          AND json_extract(event.payload_json, '$.id') = run.run_id
          AND json_extract(event.payload_json, '$.queueNeedsAutoRoute') IS 1
          -- The hold is the server's own only while nothing changed the run after it.
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_events other
            WHERE other.aggregate_kind = 'thread' AND other.stream_id = run.thread_id
              AND other.event_type LIKE 'run.%' AND +other.application_event_version = 2
              AND json_extract(other.payload_json, '$.id') = run.run_id
              AND (
                other.sequence > event.sequence
                OR (
                  other.sequence < event.sequence
                  AND json_extract(other.payload_json, '$.queueNeedsAutoRoute') IS 1
                )
              )
          )
          -- A Stop of a run already held writes no event, only its receipt.
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_command_receipts stop
            WHERE stop.aggregate_kind = 'thread'
              AND stop.aggregate_id IN (
                run.thread_id, json_extract(thread.payload_json, '$.lineage.parentThreadId')
              )
              AND stop.command_type IN ('thread.stop', 'run.interrupt')
              AND julianday(stop.accepted_at) >= julianday(event.occurred_at)
          )
      ) AS "parkedSequence", (
        SELECT 1 FROM orchestration_events created
        WHERE created.aggregate_kind = 'thread' AND created.stream_id = run.thread_id
          AND created.event_type = 'run.created' AND +created.application_event_version = 2
          AND json_extract(created.payload_json, '$.id') = run.run_id
          AND json_type(created.payload_json, '$.autoRoute') IS NULL
          AND json_type(created.payload_json, '$.queueNeedsAutoRoute') IS NULL
          AND json_type(created.payload_json, '$.queueRoutingConstraints') IS NULL
          AND json_extract(created.payload_json, '$.modelSelection.quotaAwareAuto') IS NOT 1
          AND json_extract(created.payload_json, '$.modelSelection')
            = json_extract(run.payload_json, '$.modelSelection')
      ) AS named
      FROM orchestration_v2_projection_runs run
      JOIN orchestration_v2_projection_threads thread ON thread.thread_id = run.thread_id
      WHERE run.thread_id = ${threadId} AND run.status = 'queued'
        AND json_extract(run.payload_json, '$.startedAt') IS NULL
        AND json_extract(run.payload_json, '$.queueHeld') IS 1
        AND json_extract(run.payload_json, '$.queueNeedsAutoRoute') IS 1
    `;
    for (const { runId, parkedSequence, named } of parked) {
      if (parkedSequence === null || named === null) {
        undecided.push(runId);
        continue;
      }
      // Back in the line it was parked from, whose queue still asks for a slot before it starts.
      const backInLine = sql`json_set(
        json_remove(payload_json, '$.queueNeedsAutoRoute'), '$.queueHeldByRepoCap', json('true')
      )`;
      yield* sql`
        UPDATE orchestration_events SET payload_json = ${backInLine}
        WHERE sequence = ${parkedSequence}
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_runs SET payload_json = ${backInLine}
        WHERE run_id = ${runId}
      `;
    }
  }
  if (undecided.length > 0) {
    yield* Effect.logWarning(
      "Queued subagent runs stay held: their history does not show whether they asked for Auto",
      { runIds: undecided },
    );
  }
});
