import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The server used to put a queued Auto message without a valid route on hold, as if a person had
// paused it. It now finds the route itself, but only for messages nobody holds.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const parked = yield* sql<{
    readonly runId: string;
    readonly threadId: string;
    readonly parentThreadId: string | null;
  }>`
    SELECT run.run_id AS "runId", run.thread_id AS "threadId",
      json_extract(thread.payload_json, '$.lineage.parentThreadId') AS "parentThreadId"
    FROM orchestration_v2_projection_runs run
    JOIN orchestration_v2_projection_threads thread ON thread.thread_id = run.thread_id
    JOIN orchestration_v2_projection_messages message
      ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
    WHERE run.status = 'queued'
      AND json_extract(run.payload_json, '$.queueHeld') IS 1
      AND json_extract(run.payload_json, '$.queueNeedsAutoRoute') IS 1
      AND json_extract(run.payload_json, '$.queueHeldByRepoCap') IS NOT 1
      AND json_extract(run.payload_json, '$.queueHeldByRestart') IS NOT 1
      AND json_type(run.payload_json, '$.queueHeldByFailure') IS NULL
      AND (
        json_type(run.payload_json, '$.autoRoute') = 'object'
        OR json_extract(run.payload_json, '$.modelSelection.quotaAwareAuto') IS 1
        OR json_extract(thread.payload_json, '$.modelSelection.quotaAwareAuto') IS 1
        OR json_type(thread.payload_json, '$.autoRouteOwnerRunId') = 'text'
      )
      -- A person who typed the message was told to resume it, and may have left it paused on purpose.
      AND (
        json_extract(message.payload_json, '$.createdBy') IS NOT 'user'
        OR json_type(message.payload_json, '$.scheduledTaskId') = 'text'
      )
  `;
  const undecided: Array<string> = [];
  for (const { runId, threadId, parentThreadId } of parked) {
    // The unary `+` keeps SQLite on the per-stream index instead of walking every v2 event.
    const [last, before, ...earlier] = yield* sql<{
      readonly sequence: number;
      readonly occurredAt: string;
      readonly held: number | null;
      readonly needsRoute: number | null;
      readonly repoCap: number | null;
    }>`
      SELECT sequence, occurred_at AS "occurredAt",
        json_extract(payload_json, '$.queueHeld') AS held,
        json_extract(payload_json, '$.queueNeedsAutoRoute') AS "needsRoute",
        json_extract(payload_json, '$.queueHeldByRepoCap') AS "repoCap"
      FROM orchestration_events
      WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
        AND event_type LIKE 'run.%' AND +application_event_version = 2
        AND json_extract(payload_json, '$.id') = ${runId}
      ORDER BY sequence DESC
    `;
    // A Stop of a run already held writes no event, only its receipt.
    const stops =
      last === undefined
        ? []
        : yield* sql`
            SELECT 1 FROM orchestration_command_receipts
            WHERE aggregate_kind = 'thread'
              AND aggregate_id IN (${threadId}, ${parentThreadId ?? threadId})
              AND command_type IN ('thread.stop', 'run.interrupt')
              AND julianday(accepted_at) >= julianday(${last.occurredAt})
            LIMIT 1
          `;
    // The hold is the server's own only when its last change both held the run and asked for a route.
    if (
      last === undefined ||
      before === undefined ||
      last.held !== 1 ||
      last.needsRoute !== 1 ||
      [before, ...earlier].some((event) => event.needsRoute === 1) ||
      (before.held === 1 && before.repoCap !== 1) ||
      stops.length > 0
    ) {
      undecided.push(runId);
      continue;
    }
    // A run parked out of the repository line goes back into it, and still needs a slot to start.
    const released =
      before.repoCap === 1
        ? sql`json_set(payload_json, '$.queueHeldByRepoCap', json('true'))`
        : sql`json_set(payload_json, '$.queueHeld', json('false'))`;
    yield* sql`
      UPDATE orchestration_events SET payload_json = ${released}
      WHERE sequence = ${last.sequence}
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_runs SET payload_json = ${released}
      WHERE run_id = ${runId}
    `;
  }
  if (undecided.length > 0) {
    yield* Effect.logWarning(
      "Queued Auto runs stay held: their history does not show that only the server held them",
      { runIds: undecided },
    );
  }
});
