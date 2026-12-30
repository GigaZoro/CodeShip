import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/** What a message asks of its Auto route, as a queued run keeps it. */
interface RouteRequest {
  readonly queueRoutingConstraints?: unknown;
  readonly queueRouteRequest?: {
    readonly requiredOptions?: unknown;
    readonly reviewOfInstanceId?: unknown;
  };
}

/** What a queued run was last asked to run on. Holding it, moving it or a Stop changes none of it. */
type Asked =
  | {
      readonly for: "named";
      /** Returns it to the named model, if the server had switched its account meanwhile. */
      readonly patch: Readonly<Record<string, unknown>>;
    }
  | { readonly for: "auto"; readonly request: RouteRequest };

interface ParkedRunHistory {
  /** Its newest event. A change to the run's row belongs there too, or a rebuild undoes it. */
  readonly sequence: number;
  /** Whether a person typed the message. They were told to resume it, so the hold is theirs. */
  readonly typed: boolean;
  /** Whether the message names no model of its own, so the run starts on its chat's choice. */
  readonly followsChat: boolean;
  /**
   * Set when only the server holds the run, by its own parking. Any other hold stays: a Stop, a
   * failure or a person's own Auto choice leaves the same two flags.
   */
  readonly parking: {
    /** Whether the run stood in the repository line until then, and so still needs a slot. */
    readonly fromRepoLine: boolean;
  } | null;
  /** The event of the server's last parking, whatever changed since. Null when it did none. */
  readonly parkedAt: number | null;
  /** Null when what is left of the history does not show it. */
  readonly asked: Asked | null;
}

const RouteTerms = Schema.Struct({
  routingConstraints: Schema.optional(Schema.Unknown),
  requiredOptions: Schema.optional(Schema.Unknown),
  reviewOfInstanceId: Schema.optional(Schema.Unknown),
});
type RouteTerms = typeof RouteTerms.Type;
const decodeAutoRoute = Schema.decodeEffect(Schema.fromJsonString(RouteTerms));
const decodeSelection = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodePatch = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const routeRequest = (
  { routingConstraints, requiredOptions, reviewOfInstanceId }: RouteTerms,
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

interface ParkedRunEvent {
  readonly sequence: number;
  readonly type: string;
  readonly occurredAt: string;
  readonly commandId: string | null;
  readonly commandType: string | null;
  readonly payload: string | null;
  readonly messageId: string | null;
  readonly held: number | null;
  readonly needsRoute: number | null;
  readonly repoCap: number | null;
  readonly constrained: number | null;
  readonly auto: number | null;
  readonly selection: string;
  readonly autoRoute: string | null;
}

/**
 * Whether the server itself put the run on hold for a route. It did so without a command, and only
 * to a run that nobody held. A person's or an agent's change always comes with its command.
 */
const parkedByServer = (before: ParkedRunEvent | undefined, event: ParkedRunEvent): boolean =>
  before !== undefined &&
  event.commandId === null &&
  event.held === 1 &&
  event.needsRoute === 1 &&
  event.repoCap !== 1 &&
  before.needsRoute !== 1 &&
  (before.held !== 1 || before.repoCap === 1);

/** Follows what the run was asked to run on, from its first event to its newest. */
const readAsked = Effect.fn("persistence.readAsked")(function* (
  events: ReadonlyArray<ParkedRunEvent>,
  last: ParkedRunEvent,
): Effect.fn.Return<Asked | null, Schema.SchemaError> {
  let asked: { readonly selection: string } | { readonly terms: RouteTerms } | null = null;
  for (const [index, event] of events.entries()) {
    if (event.autoRoute !== null) {
      asked = { terms: yield* decodeAutoRoute(event.autoRoute) };
      continue;
    }
    const before = events[index - 1];
    const reselected = before !== undefined && event.selection !== before.selection;
    // A change whose command is not known any more may have been an edit.
    const edited =
      event.commandId !== null &&
      (event.commandType === null || event.commandType === "queued-run.edit");
    const chosen =
      (index === 0 && event.type === "run.created") ||
      // The server's own account switch changes the selection too, but nobody asked for that.
      (reselected && event.commandId !== null) ||
      // Auto picked for the model it already names, or that model picked by name in place of Auto.
      // An edit that leaves the run waiting for Auto counts as a choice of it: the composer showed
      // Auto and sent it along, and the events do not tell it from a change of the text alone.
      (edited &&
        (event.needsRoute === 1 ||
          (before !== undefined && (before.needsRoute === 1 || before.autoRoute !== null)))) ||
      (before !== undefined &&
        event.needsRoute === 1 &&
        before.needsRoute !== 1 &&
        !parkedByServer(before, event));
    if (!chosen) continue;
    if (event.needsRoute !== 1 && event.auto !== 1 && event.constrained !== 1) {
      asked = { selection: event.selection };
      continue;
    }
    const earlier: RouteTerms | undefined =
      asked !== null && "terms" in asked ? asked.terms : undefined;
    const { options } = yield* decodeSelection(event.selection);
    // Another pick replaces the options asked for, not whose work is reviewed or its constraints.
    asked = {
      terms:
        earlier !== undefined && !reselected
          ? earlier
          : { ...earlier, requiredOptions: event.type === "run.created" ? undefined : options },
    };
  }
  if (asked === null) return null;
  if ("terms" in asked)
    return { for: "auto", request: routeRequest(asked.terms, last.constrained === 1) };
  if (asked.selection === last.selection) return { for: "named", patch: {} };
  const named = yield* decodeSelection(asked.selection);
  const switched = yield* decodeSelection(last.selection);
  return {
    for: "named",
    patch: {
      modelSelection: {
        ...Object.fromEntries(Object.keys(switched).map((field) => [field, null])),
        ...named,
      },
      providerInstanceId: named.instanceId,
      crossProviderFailoverFrom: null,
    },
  };
});

/**
 * How a queued run came to be held for an Auto route in an earlier release, which kept neither who
 * parked it nor what it had been asked to run on. Null for a history that cannot be read.
 */
export const readParkedRunHistory = Effect.fn("persistence.readParkedRunHistory")(function* (run: {
  readonly runId: string;
  readonly threadId: string;
  readonly parentThreadId: string | null;
}) {
  const sql = yield* SqlClient.SqlClient;
  // The unary `+` keeps SQLite on the per-stream index instead of walking every v2 event. An
  // unreadable event may be this run's, so it is read too.
  const events = yield* sql<ParkedRunEvent>`
    SELECT sequence, event_type AS type, occurred_at AS "occurredAt",
      event.command_id AS "commandId", receipt.command_type AS "commandType", payload,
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
        CASE WHEN json_valid(payload_json) THEN
          CASE WHEN json_type(payload_json, '$.modelSelection') = 'object' THEN payload_json END
        END AS payload
      FROM orchestration_events
      WHERE aggregate_kind = 'thread' AND stream_id = ${run.threadId}
        AND event_type IN ('run.created', 'run.updated') AND +application_event_version = 2
        AND CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.id') = ${run.runId} ELSE 1 END
    ) event
    LEFT JOIN orchestration_command_receipts receipt ON receipt.command_id = event.command_id
    ORDER BY sequence
  `;
  const last = events.at(-1);
  if (last === undefined || events.some((event) => event.payload === null)) return null;
  const [message] = yield* sql<{ readonly typed: number; readonly followsChat: number }>`
    SELECT json_extract(payload_json, '$.createdBy') IS 'user'
      AND json_type(payload_json, '$.scheduledTaskId') IS NOT 'text' AS typed,
      json_extract(payload_json, '$.followsThreadSelection') IS 1
      OR json_type(payload_json, '$.delegatedCompletion') IS 'object'
      OR (json_extract(payload_json, '$.notification.source.kind') IS 'monitor'
        AND NOT (json_extract(payload_json, '$.createdBy') IS 'agent'
          AND json_extract(payload_json, '$.creationSource') IS 'provider')) AS "followsChat"
    FROM orchestration_v2_projection_messages
    WHERE message_id = ${last.messageId} AND json_valid(payload_json)
  `;
  if (message === undefined) return null;

  const before = events.at(-2);
  const parked = parkedByServer(before, last);
  // A Stop of a run already held writes no event, only its receipt.
  const stops = parked
    ? yield* sql`
        SELECT 1 FROM orchestration_command_receipts
        WHERE aggregate_kind = 'thread'
          AND aggregate_id IN (${run.threadId}, ${run.parentThreadId ?? run.threadId})
          AND command_type IN ('thread.stop', 'run.interrupt')
          AND julianday(accepted_at) >= julianday(${last.occurredAt})
        LIMIT 1
      `
    : [];
  return {
    sequence: last.sequence,
    typed: message.typed === 1,
    followsChat: message.followsChat === 1,
    parking: parked && stops.length === 0 ? { fromRepoLine: before?.repoCap === 1 } : null,
    parkedAt:
      events.findLast((event, index) => parkedByServer(events[index - 1], event))?.sequence ?? null,
    asked: yield* readAsked(events, last),
  } satisfies ParkedRunHistory;
});

/** Why a chat counted as Auto: by its own choice, or only for the run of another chat that it had
 * copied. Unknown when what is left of its history does not tell. */
type ChatAuto = "own" | "inherited" | "none" | "unknown";

/** How a chat stood to Auto when its run was parked at this event. Its later choices say nothing
 * about a run that was already waiting. */
export const readChatAutoAtParking = Effect.fn("persistence.readChatAutoAtParking")(function* (
  threadId: string,
  parkedAt: number,
) {
  const sql = yield* SqlClient.SqlClient;
  // Only an event with the whole thread tells. An unreadable one may be it, and so proves nothing.
  const [chat] = yield* sql<{ readonly auto: ChatAuto }>`
    SELECT CASE
      WHEN NOT json_valid(event.payload_json) THEN 'unknown'
      WHEN json_extract(event.payload_json, '$.modelSelection.quotaAwareAuto') IS 1 THEN 'own'
      WHEN json_type(event.payload_json, '$.autoRouteOwnerRunId') IS NOT 'text' THEN 'none'
      WHEN EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs owner
        WHERE owner.run_id = json_extract(event.payload_json, '$.autoRouteOwnerRunId')
          AND owner.thread_id = ${threadId}
      ) THEN 'own'
      ELSE 'inherited'
    END AS auto
    FROM orchestration_events event
    WHERE event.aggregate_kind = 'thread' AND event.stream_id = ${threadId}
      AND event.event_type LIKE 'thread.%' AND +event.application_event_version = 2
      AND event.sequence < ${parkedAt}
      AND CASE WHEN json_valid(event.payload_json)
        THEN json_type(event.payload_json, '$.lineage') IS 'object' ELSE 1 END
    ORDER BY event.sequence DESC
    LIMIT 1
  `;
  return chat?.auto ?? "unknown";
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
    UPDATE orchestration_v2_projection_runs SET payload_json = ${patched},
      provider = json_extract(${patched}, '$.providerInstanceId'),
      provider_instance_id = json_extract(${patched}, '$.providerInstanceId')
    WHERE run_id = ${runId}
  `;
});
