import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import {
  patchParkedRun,
  readChatAutoAtParking,
  readParkedRunHistory,
} from "../serverParkedRuns.ts";

// The server used to put a queued Auto message without a valid route on hold, as if a person had
// paused it. It now finds the route itself, but only for messages nobody holds.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const parked = yield* sql<{
    readonly runId: string;
    readonly threadId: string;
    readonly parentThreadId: string | null;
    readonly runAuto: number;
    /** Null when the chat cannot be read. */
    readonly chatAuto: number | null;
  }>`
    SELECT run.run_id AS "runId", run.thread_id AS "threadId",
      CASE WHEN json_valid(thread.payload_json)
        THEN json_extract(thread.payload_json, '$.lineage.parentThreadId')
      END AS "parentThreadId",
      json_type(run.payload_json, '$.autoRoute') IS 'object'
        OR json_extract(run.payload_json, '$.modelSelection.quotaAwareAuto') IS 1 AS "runAuto",
      CASE WHEN json_valid(thread.payload_json) THEN
        json_extract(thread.payload_json, '$.modelSelection.quotaAwareAuto') IS 1
        OR json_type(thread.payload_json, '$.autoRouteOwnerRunId') IS 'text'
      END AS "chatAuto"
    FROM orchestration_v2_projection_runs run
    JOIN orchestration_v2_projection_threads thread ON thread.thread_id = run.thread_id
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
  for (const { runId, threadId, parentThreadId, runAuto, chatAuto } of parked) {
    const history = yield* readParkedRunHistory({ runId, threadId, parentThreadId });
    const asked = history?.asked?.for === "auto" ? history.asked : null;
    // A message that names a model was on Auto only if its chat was so when the server parked it.
    const chatWasAuto =
      history !== null &&
      (history.followsChat
        ? chatAuto === 1
        : history.parkedAt !== null &&
          (yield* readChatAutoAtParking(threadId, history.parkedAt)) === "own");
    // An account switch of the server's own left no sign of Auto on the run or on its chat.
    const wantsAuto = chatAuto !== null && (runAuto === 1 || asked !== null || chatWasAuto);
    const released = wantsAuto && history?.typed === false ? history.parking : null;
    if (history !== null && wantsAuto) {
      const patch = {
        ...asked?.request,
        // A run parked out of the repository line goes back into it, and still needs a slot.
        ...(released &&
          (released.fromRepoLine ? { queueHeldByRepoCap: true } : { queueHeld: false })),
      };
      if (Object.keys(patch).length > 0) yield* patchParkedRun(runId, history.sequence, patch);
    }
    // A person who typed the message was told to resume it, and may have paused it on purpose.
    if (released === null && history?.typed !== true) undecided.push(runId);
  }
  if (undecided.length > 0) {
    yield* Effect.logWarning(
      "Queued runs stay held: their history does not show that they asked for Auto and only the server held them",
      { runIds: undecided },
    );
  }
});
