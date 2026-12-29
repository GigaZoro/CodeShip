import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { readServerParking } from "../serverParkedRuns.ts";

// The server used to put a queued Auto message without a valid route on hold, as if a person had
// paused it. It now finds the route itself, but only for messages nobody holds.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const parked = yield* sql<{
    readonly runId: string;
    readonly threadId: string;
    readonly parentThreadId: string | null;
    readonly auto: number | null;
    readonly typed: number | null;
  }>`
    SELECT run.run_id AS "runId", run.thread_id AS "threadId",
      CASE WHEN json_valid(thread.payload_json)
        THEN json_extract(thread.payload_json, '$.lineage.parentThreadId')
      END AS "parentThreadId",
      CASE WHEN json_valid(thread.payload_json) THEN
        json_type(run.payload_json, '$.autoRoute') IS 'object'
        OR json_extract(run.payload_json, '$.modelSelection.quotaAwareAuto') IS 1
        OR json_extract(thread.payload_json, '$.modelSelection.quotaAwareAuto') IS 1
        OR json_type(thread.payload_json, '$.autoRouteOwnerRunId') IS 'text'
      END AS auto,
      CASE WHEN json_valid(message.payload_json) THEN
        json_extract(message.payload_json, '$.createdBy') IS 'user'
        AND json_type(message.payload_json, '$.scheduledTaskId') IS NOT 'text'
      END AS typed
    FROM orchestration_v2_projection_runs run
    JOIN orchestration_v2_projection_threads thread ON thread.thread_id = run.thread_id
    LEFT JOIN orchestration_v2_projection_messages message
      ON message.message_id = CASE WHEN json_valid(run.payload_json)
        THEN json_extract(run.payload_json, '$.userMessageId') END
    WHERE run.status = 'queued'
      AND CASE WHEN json_valid(run.payload_json) THEN
        json_extract(run.payload_json, '$.queueHeld') IS 1
        AND json_extract(run.payload_json, '$.queueNeedsAutoRoute') IS 1
        AND json_extract(run.payload_json, '$.queueHeldByRepoCap') IS NOT 1
        AND json_extract(run.payload_json, '$.queueHeldByRestart') IS NOT 1
        AND json_type(run.payload_json, '$.queueHeldByFailure') IS NULL
      END
  `;
  const undecided: Array<string> = [];
  for (const { runId, threadId, parentThreadId, auto, typed } of parked) {
    // A person who typed the message was told to resume it, and may have left it paused on purpose.
    if (auto === 0 || typed === 1) continue;
    // Null means its chat or message cannot be read, so nothing shows whose the hold is.
    const parking =
      auto === null || typed === null
        ? null
        : yield* readServerParking({ runId, threadId, parentThreadId });
    if (parking === null) {
      undecided.push(runId);
      continue;
    }
    // A run parked out of the repository line goes back into it, and still needs a slot to start.
    const released = parking.fromRepoLine
      ? sql`json_set(payload_json, '$.queueHeldByRepoCap', json('true'))`
      : sql`json_set(payload_json, '$.queueHeld', json('false'))`;
    yield* sql`
      UPDATE orchestration_events SET payload_json = ${released}
      WHERE sequence = ${parking.sequence}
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
