import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/** What an Auto decision was asked for, as a queued run keeps it for its next route. */
interface RouteRequest {
  readonly queueRoutingConstraints?: unknown;
  readonly queueRouteRequest?: {
    readonly requiredOptions?: unknown;
    readonly reviewOfInstanceId?: unknown;
  };
}

interface ParkedRunHistory {
  /** Its newest event. A change to the run's row belongs there too, or a rebuild undoes it. */
  readonly sequence: number;
  /** Whether a person typed the message. They were told to resume it, so the hold is theirs. */
  readonly typed: boolean;
  /**
   * Set when the one change that parked the run was the server's own. Any other hold stays: a
   * Stop, a failure or a person's own Auto choice leaves the same two flags.
   */
  readonly parking: {
    /** Whether the run stood in the repository line until then, and so still needs a slot. */
    readonly fromRepoLine: boolean;
  } | null;
  /** Whether it asked for one named model from its creation on, and never for Auto. */
  readonly named: boolean;
  /** What its last Auto decision was asked for, or null if none still applied when it was parked. */
  readonly request: RouteRequest | null;
}

const AutoRoute = Schema.Struct({
  routingConstraints: Schema.optional(Schema.Unknown),
  requiredOptions: Schema.optional(Schema.Unknown),
  reviewOfInstanceId: Schema.optional(Schema.Unknown),
});
const decodeAutoRoute = Schema.decodeEffect(Schema.fromJsonString(AutoRoute));
const encodePatch = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const routeRequest = (
  { routingConstraints, requiredOptions, reviewOfInstanceId }: typeof AutoRoute.Type,
  keepsOwnConstraints: boolean,
): RouteRequest => ({
  ...(routingConstraints === undefined || keepsOwnConstraints
    ? {}
    : { queueRoutingConstraints: routingConstraints }),
  ...(requiredOptions === undefined && reviewOfInstanceId === undefined
    ? {}
    : {
        queueRouteRequest: {
          ...(requiredOptions === undefined ? {} : { requiredOptions }),
          ...(reviewOfInstanceId === undefined ? {} : { reviewOfInstanceId }),
        },
      }),
});

/**
 * How a queued run came to be held for an Auto route in an earlier release, which kept neither who
 * parked it nor what its lost decision was asked for. Null for a history that cannot be read.
 */
export const readParkedRunHistory = Effect.fn("persistence.readParkedRunHistory")(function* (run: {
  readonly runId: string;
  readonly threadId: string;
  readonly parentThreadId: string | null;
}) {
  const sql = yield* SqlClient.SqlClient;
  // The unary `+` keeps SQLite on the per-stream index instead of walking every v2 event. An
  // unreadable event may be this run's, so it is read too.
  const events = yield* sql<{
    readonly sequence: number;
    readonly type: string;
    readonly occurredAt: string;
    readonly commandId: string | null;
    readonly payload: string | null;
    readonly messageId: string | null;
    readonly held: number | null;
    readonly needsRoute: number | null;
    readonly repoCap: number | null;
    readonly constrained: number | null;
    readonly auto: number | null;
    readonly selection: string | null;
    readonly autoRoute: string | null;
  }>`
    SELECT sequence, event_type AS type, occurred_at AS "occurredAt", command_id AS "commandId",
      payload,
      json_extract(payload, '$.userMessageId') AS "messageId",
      json_extract(payload, '$.queueHeld') AS held,
      json_extract(payload, '$.queueNeedsAutoRoute') AS "needsRoute",
      json_extract(payload, '$.queueHeldByRepoCap') AS "repoCap",
      json_type(payload, '$.queueRoutingConstraints') IS NOT NULL AS constrained,
      json_extract(payload, '$.modelSelection.quotaAwareAuto') AS auto,
      json_extract(payload, '$.modelSelection') AS selection,
      CASE WHEN json_type(payload, '$.autoRoute') = 'object'
        THEN json_extract(payload, '$.autoRoute')
      END AS "autoRoute"
    FROM (
      SELECT sequence, event_type, occurred_at, command_id,
        CASE WHEN json_valid(payload_json) THEN payload_json END AS payload
      FROM orchestration_events
      WHERE aggregate_kind = 'thread' AND stream_id = ${run.threadId}
        AND event_type IN ('run.created', 'run.updated') AND +application_event_version = 2
        AND CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.id') = ${run.runId} ELSE 1 END
    )
    ORDER BY sequence
  `;
  const last = events.at(-1);
  if (last === undefined || events.some((event) => event.payload === null)) return null;
  const [message] = yield* sql<{ readonly typed: number }>`
    SELECT json_extract(payload_json, '$.createdBy') IS 'user'
      AND json_type(payload_json, '$.scheduledTaskId') IS NOT 'text' AS typed
    FROM orchestration_v2_projection_messages
    WHERE message_id = ${last.messageId} AND json_valid(payload_json)
  `;
  if (message === undefined) return null;

  const earlier = events.slice(0, -1);
  const before = earlier.at(-1);
  const parkedByServer =
    before !== undefined &&
    // Every person's or agent's change comes with its command; the server parked without one.
    last.commandId === null &&
    last.held === 1 &&
    last.needsRoute === 1 &&
    last.repoCap !== 1 &&
    earlier.every((event) => event.needsRoute !== 1) &&
    (before.held !== 1 || before.repoCap === 1);
  // A Stop of a run already held writes no event, only its receipt.
  const stops = parkedByServer
    ? yield* sql`
        SELECT 1 FROM orchestration_command_receipts
        WHERE aggregate_kind = 'thread'
          AND aggregate_id IN (${run.threadId}, ${run.parentThreadId ?? run.threadId})
          AND command_type IN ('thread.stop', 'run.interrupt')
          AND julianday(accepted_at) >= julianday(${last.occurredAt})
        LIMIT 1
      `
    : [];

  // The server's own account switch dropped the decision and left the wish for Auto as it was. A
  // command that picks another selection replaces both.
  let autoRoute = last.autoRoute;
  if (autoRoute === null)
    for (const [index, event] of earlier.entries()) {
      const picked = event.commandId !== null && event.selection !== earlier[index - 1]?.selection;
      if (event.autoRoute !== null || picked) autoRoute = event.autoRoute;
    }
  return {
    sequence: last.sequence,
    typed: message.typed === 1,
    parking: parkedByServer && stops.length === 0 ? { fromRepoLine: before.repoCap === 1 } : null,
    named:
      events[0]?.type === "run.created" &&
      events[0].selection === last.selection &&
      events.every((event) => event.autoRoute === null && event.auto !== 1) &&
      earlier.every((event) => event.needsRoute !== 1 && event.constrained !== 1),
    request:
      autoRoute === null
        ? null
        : routeRequest(yield* decodeAutoRoute(autoRoute), last.constrained === 1),
  } satisfies ParkedRunHistory;
});

/** Changes a parked run in its row and in its newest event. A null removes the field. */
export const patchParkedRun = Effect.fn("persistence.patchParkedRun")(function* (
  runId: string,
  sequence: number,
  patch: Readonly<Record<string, unknown>>,
) {
  const sql = yield* SqlClient.SqlClient;
  const patched = sql`json_patch(payload_json, ${yield* encodePatch(patch)})`;
  yield* sql`
    UPDATE orchestration_events SET payload_json = ${patched} WHERE sequence = ${sequence}
  `;
  yield* sql`
    UPDATE orchestration_v2_projection_runs SET payload_json = ${patched} WHERE run_id = ${runId}
  `;
});
