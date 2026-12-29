import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

interface ServerParking {
  /** The event that parked the run. */
  readonly sequence: number;
  /** Whether the run stood in the repository line until then, and so still needs a slot to start. */
  readonly fromRepoLine: boolean;
}

/**
 * The one change, made by no command, with which earlier releases held a queued Auto run and asked
 * for a route. Null for any other history or an unreadable one: a Stop, a failure or a person's own
 * Auto choice leaves the same two flags, and must keep its hold.
 */
export const readServerParking = Effect.fn("persistence.readServerParking")(function* (run: {
  readonly runId: string;
  readonly threadId: string;
  readonly parentThreadId: string | null;
}) {
  const sql = yield* SqlClient.SqlClient;
  // The unary `+` keeps SQLite on the per-stream index instead of walking every v2 event. An
  // unreadable event may be this run's, so it is read too.
  const [last, before, ...earlier] = yield* sql<{
    readonly sequence: number;
    readonly occurredAt: string;
    readonly commandId: string | null;
    readonly readable: number;
    readonly held: number | null;
    readonly needsRoute: number | null;
    readonly repoCap: number | null;
  }>`
    SELECT sequence, occurred_at AS "occurredAt", command_id AS "commandId",
      json_valid(payload_json) AS readable,
      CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.queueHeld') END AS held,
      CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.queueNeedsAutoRoute') END AS "needsRoute",
      CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.queueHeldByRepoCap') END AS "repoCap"
    FROM orchestration_events
    WHERE aggregate_kind = 'thread' AND stream_id = ${run.threadId}
      AND event_type IN ('run.created', 'run.updated') AND +application_event_version = 2
      AND CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.id') = ${run.runId} ELSE 1 END
    ORDER BY sequence DESC
  `;
  if (
    last === undefined ||
    before === undefined ||
    [last, before, ...earlier].some((event) => event.readable !== 1) ||
    // Every person's or agent's change comes with its command; the server parked without one.
    last.commandId !== null ||
    last.held !== 1 ||
    last.needsRoute !== 1 ||
    last.repoCap === 1 ||
    [before, ...earlier].some((event) => event.needsRoute === 1) ||
    (before.held === 1 && before.repoCap !== 1)
  )
    return null;
  // A Stop of a run already held writes no event, only its receipt.
  const stops = yield* sql`
    SELECT 1 FROM orchestration_command_receipts
    WHERE aggregate_kind = 'thread'
      AND aggregate_id IN (${run.threadId}, ${run.parentThreadId ?? run.threadId})
      AND command_type IN ('thread.stop', 'run.interrupt')
      AND julianday(accepted_at) >= julianday(${last.occurredAt})
    LIMIT 1
  `;
  return stops.length > 0
    ? null
    : ({ sequence: last.sequence, fromRepoLine: before.repoCap === 1 } satisfies ServerParking);
});
