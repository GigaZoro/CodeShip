import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { readServerParking } from "../serverParkedRuns.ts";

// Subagents and forks copied the run that owns their source's Auto route. That run is not theirs, so
// a child on a named model counted as Auto without a route, and was parked when its slot came.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const foreign = yield* sql<{
    readonly threadId: string;
    readonly relationship: string;
    readonly parentThreadId: string | null;
  }>`
    SELECT thread.thread_id AS "threadId",
      json_extract(thread.payload_json, '$.lineage.relationshipToParent') AS relationship,
      json_extract(thread.payload_json, '$.lineage.parentThreadId') AS "parentThreadId"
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
  const undecided: Array<string> = [];
  for (const { threadId, relationship, parentThreadId } of foreign) {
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
    if (relationship === "fork") continue;

    const parked = yield* sql<{ readonly runId: string; readonly named: number | null }>`
      SELECT run.run_id AS "runId", (
        SELECT 1 FROM orchestration_events created
        WHERE created.aggregate_kind = 'thread' AND created.stream_id = run.thread_id
          AND created.event_type = 'run.created' AND +created.application_event_version = 2
          AND CASE WHEN json_valid(created.payload_json) THEN
            json_extract(created.payload_json, '$.id') = run.run_id
            AND json_type(created.payload_json, '$.autoRoute') IS NULL
            AND json_type(created.payload_json, '$.queueNeedsAutoRoute') IS NULL
            AND json_type(created.payload_json, '$.queueRoutingConstraints') IS NULL
            AND json_extract(created.payload_json, '$.modelSelection.quotaAwareAuto') IS NOT 1
            AND json_extract(created.payload_json, '$.modelSelection')
              = json_extract(run.payload_json, '$.modelSelection')
          END
      ) AS named
      FROM orchestration_v2_projection_runs run
      WHERE run.thread_id = ${threadId} AND run.status = 'queued'
        AND CASE WHEN json_valid(run.payload_json) THEN
          json_extract(run.payload_json, '$.startedAt') IS NULL
          AND json_extract(run.payload_json, '$.queueHeld') IS 1
          AND json_extract(run.payload_json, '$.queueNeedsAutoRoute') IS 1
        END
    `;
    for (const { runId, named } of parked) {
      const parking =
        named === null ? null : yield* readServerParking({ runId, threadId, parentThreadId });
      if (parking === null) {
        undecided.push(runId);
        continue;
      }
      // Back in the line it was parked from, whose queue still asks for a slot before it starts.
      const backInLine = sql`json_set(
        json_remove(payload_json, '$.queueNeedsAutoRoute'), '$.queueHeldByRepoCap', json('true')
      )`;
      yield* sql`
        UPDATE orchestration_events SET payload_json = ${backInLine}
        WHERE sequence = ${parking.sequence}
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
