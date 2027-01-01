import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import {
  patchParkedRun,
  readChatAutoAtParking,
  readParkedRunHistory,
} from "../serverParkedRuns.ts";

// Subagents and forks copied the run that owns their source's Auto route. That run is not theirs, so
// a child on a named model counted as Auto without a route, and was parked when its slot came.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The runs come first: the owners dropped below show which of them were parked for one.
  const parked = yield* sql<{
    readonly runId: string;
    readonly threadId: string;
    readonly parentThreadId: string | null;
  }>`
    SELECT run.run_id AS "runId", run.thread_id AS "threadId",
      json_extract(thread.payload_json, '$.lineage.parentThreadId') AS "parentThreadId"
    FROM orchestration_v2_projection_runs run
    JOIN orchestration_v2_projection_threads thread ON thread.thread_id = run.thread_id
    WHERE run.status = 'queued'
      AND CASE WHEN json_valid(run.payload_json) AND json_valid(thread.payload_json) THEN
        json_extract(thread.payload_json, '$.lineage.relationshipToParent') = 'subagent'
        AND json_extract(run.payload_json, '$.startedAt') IS NULL
        AND json_extract(run.payload_json, '$.queueHeld') IS 1
        AND json_extract(run.payload_json, '$.queueNeedsAutoRoute') IS 1
      END
  `;
  for (const { runId, threadId, parentThreadId } of parked) {
    const history = yield* readParkedRunHistory({ runId, threadId, parentThreadId });
    // Migration 121 looks at every other run, and names those that stay held.
    if (history?.asked?.for !== "named" || history.parkedAt === null) continue;
    if ((yield* readChatAutoAtParking(threadId, history.parkedAt)) !== "inherited") continue;
    yield* patchParkedRun(runId, history.sequence, {
      ...history.asked.patch,
      queueNeedsAutoRoute: null,
      // Back in the line it was parked from, whose queue still asks for a slot before it starts.
      // It stays held if a person typed it, or anything else held it since. Its Resume then
      // starts it on the named model.
      ...(history.typed || history.parking === null ? {} : { queueHeldByRepoCap: true }),
    });
  }

  const foreign = yield* sql<{
    readonly threadId: string;
    readonly relationship: string;
  }>`
    SELECT thread.thread_id AS "threadId",
      json_extract(thread.payload_json, '$.lineage.relationshipToParent') AS relationship
    FROM orchestration_v2_projection_threads thread
    WHERE CASE WHEN json_valid(thread.payload_json) THEN
      json_extract(thread.payload_json, '$.lineage.relationshipToParent') IN ('subagent', 'fork')
      AND json_type(thread.payload_json, '$.autoRouteOwnerRunId') = 'text'
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs owner
        WHERE owner.run_id = json_extract(thread.payload_json, '$.autoRouteOwnerRunId')
          AND owner.thread_id = thread.thread_id
      )
    END
  `;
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
    // per-stream index instead of walking every v2 event. Runs have a payload too, so each name
    // says whose it is.
    yield* sql`
      UPDATE orchestration_events SET payload_json = ${withoutOwner}
      WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
        AND event_type LIKE 'thread.%' AND +application_event_version = 2
        AND CASE WHEN json_valid(orchestration_events.payload_json) THEN
          json_type(orchestration_events.payload_json, '$.autoRouteOwnerRunId') = 'text'
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs owner
            WHERE owner.run_id =
                json_extract(orchestration_events.payload_json, '$.autoRouteOwnerRunId')
              AND owner.thread_id = ${threadId}
          )
        END
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_threads SET payload_json = ${withoutOwner}
      WHERE thread_id = ${threadId}
    `;
  }
});
