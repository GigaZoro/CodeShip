import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import { McpSchema } from "effect/ai";
import type { AnyProtocolAdapter, ProtocolAdapter } from "effect/ai/McpProtocol";
import { HttpServerRequest } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";
import {
  MCP_TOOL_DISCOVERY_DEADLINE_MS,
  MCP_TOOL_EXPOSURE_HEADER,
} from "@t3tools/provider-core/server/mcpSession";

import * as McpInvocationContext from "./McpInvocationContext.ts";
import { isDirectTool, TOOL_SEARCH } from "./McpToolExposure.ts";

const CatalogJson = Schema.fromJsonString(Schema.Array(McpSchema.Tool));
const decodeCatalog = Schema.decodeUnknownEffect(CatalogJson);
const encodeCatalog = Schema.encodeEffect(CatalogJson);
const ToolNamesJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeToolNames = Schema.encodeEffect(ToolNamesJson);
const decodeToolNames = Schema.decodeUnknownEffect(ToolNamesJson);
const UNPINNED_REVISIONS_TO_KEEP = 4;
// A busy writer would otherwise queue one pin per new thread without limit.
export const MAX_PENDING_PINS = 64;
// Long enough for a client's retries and a reconnect to join the pin a deadline cut off.
export const PIN_TIMEOUT = Duration.minutes(2);

type ThreadScope = McpInvocationContext.McpThreadInvocationScope;

/** The tool list a thread first saw, with the tools a deferring client listed before any search. */
export interface PinnedCatalog {
  readonly tools: ReadonlyArray<McpSchema.Tool>;
  readonly direct: ReadonlySet<string>;
}

/** When the server received the MCP request: a thread's `tools/list` answers within the discovery deadline from then. */
export class RequestArrival extends Context.Reference<bigint | undefined>(
  "t3/mcp/McpToolCatalog/RequestArrival",
  { defaultValue: () => undefined },
) {}

export class CatalogPinFailed extends Schema.TaggedError<CatalogPinFailed>()("CatalogPinFailed", {
  reason: Schema.Literals(["nothing-to-list", "too-many-pending", "reset", "storage"]),
  cause: Schema.optional(Schema.Defect()),
}) {}
const isCatalogPinFailed = Schema.is(CatalogPinFailed);

interface PendingPin {
  readonly threadId: ThreadId;
  readonly done: Deferred.Deferred<PinnedCatalog, CatalogPinFailed>;
  fenced: boolean;
}

// The SDK keeps its RequestRejected class internal; adapters read only these fields and send a JSON-RPC error.
class CatalogUnavailable extends Schema.TaggedError<CatalogUnavailable>()("RequestRejected", {
  code: Schema.Number,
  message: Schema.String,
  error: McpSchema.McpErrorBase,
}) {}

const catalogUnavailable = () => {
  const error = new McpSchema.InternalError({
    message: "The thread's MCP tool list is temporarily unavailable. Retry the request.",
  });
  return new CatalogUnavailable({ code: error.code, message: error.message, error });
};

// Scope settings that govern discoverability must take effect even on an existing thread.
const listingProfile = (scope: ThreadScope) =>
  JSON.stringify([
    scope.thread.subagent === true,
    scope.linkedEnvironments !== false,
    scope.agentFeedback !== undefined && scope.agentFeedback !== "off",
    scope.forge !== false,
    Array.from(scope.capabilities).sort(),
  ]);
const pendingPinKey = (scope: ThreadScope) =>
  JSON.stringify([scope.thread.threadId, listingProfile(scope)]);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  const resets = yield* PubSub.sliding<void>(1);
  yield* sql`
    DELETE FROM mcp_thread_tool_catalogs WHERE thread_id IN (
      SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL
    )
  `;
  yield* sql`
    DELETE FROM mcp_thread_deferred_tools WHERE thread_id IN (
      SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL
    )
  `;
  // Keep every revision an existing thread can reach, plus a few recent unpinned catalogs.
  yield* sql`
    DELETE FROM mcp_tool_catalog_revisions
    WHERE id NOT IN (SELECT revision_id FROM mcp_thread_tool_catalogs)
      AND id NOT IN (
        SELECT id FROM mcp_tool_catalog_revisions ORDER BY rowid DESC LIMIT ${UNPINNED_REVISIONS_TO_KEEP}
      )
  `;
  const read = Effect.fn("McpToolCatalog.read")(function* (scope: ThreadScope) {
    const [pin] = yield* sql<{ readonly catalog: string; readonly direct_tools: string }>`
      SELECT revision.catalog, pin.direct_tools
      FROM mcp_thread_tool_catalogs AS pin
      JOIN mcp_tool_catalog_revisions AS revision ON revision.id = pin.revision_id
      WHERE pin.thread_id = ${scope.thread.threadId} AND pin.profile = ${listingProfile(scope)}
    `.pipe(NodeSqliteClient.readOnly);
    if (pin === undefined) return undefined;
    const pinned: PinnedCatalog = {
      tools: yield* decodeCatalog(pin.catalog),
      direct: new Set(yield* decodeToolNames(pin.direct_tools)),
    };
    return pinned;
  });
  const layerScope = yield* Effect.scope;
  // One pin per thread and profile at a time: a list or search that misses joins it instead of queueing another.
  const pending = new Map<string, PendingPin>();
  const write = Effect.fn("McpToolCatalog.write")(function* (
    scope: ThreadScope,
    tools: ReadonlyArray<McpSchema.Tool>,
    entry: PendingPin,
  ) {
    const ordered = tools.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const catalog = yield* encodeCatalog(ordered);
    const revisionId = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(catalog));
    const direct = ordered.map((tool) => tool.name).filter(isDirectTool);
    const directTools = yield* encodeToolNames(direct);
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        // Checked holding the writer: a reset that started first must not see this pin come back after it.
        if (entry.fenced) return yield* new CatalogPinFailed({ reason: "reset" });
        yield* sql`
          INSERT INTO mcp_tool_catalog_revisions (id, catalog)
          VALUES (${revisionId}, ${catalog}) ON CONFLICT DO NOTHING
        `;
        yield* sql`
          INSERT INTO mcp_thread_tool_catalogs (thread_id, profile, revision_id, direct_tools)
          VALUES (${scope.thread.threadId}, ${listingProfile(scope)}, ${revisionId}, ${directTools})
          ON CONFLICT DO NOTHING
        `;
        const pinned: PinnedCatalog = (yield* read(scope)) ?? {
          tools: ordered,
          direct: new Set(direct),
        };
        return pinned;
      }),
    );
  });
  const pin = Effect.fn("McpToolCatalog.pin")(function* (
    scope: ThreadScope,
    tools: ReadonlyArray<McpSchema.Tool>,
  ) {
    // A pin without one listable tool would leave the thread with no tools until compaction.
    if (!tools.some((tool) => tool.name !== TOOL_SEARCH)) {
      return yield* new CatalogPinFailed({ reason: "nothing-to-list" });
    }
    const { threadId } = scope.thread;
    const key = pendingPinKey(scope);
    // Uninterruptible until the writer is forked: an entry left without one would hold every later list of the thread.
    const done = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const joined = pending.get(key);
        if (joined !== undefined) return joined.done;
        if (pending.size >= MAX_PENDING_PINS) {
          return yield* new CatalogPinFailed({ reason: "too-many-pending" });
        }
        const entry: PendingPin = {
          threadId,
          done: Deferred.makeUnsafe<PinnedCatalog, CatalogPinFailed>(),
          fenced: false,
        };
        pending.set(key, entry);
        // Forked into the service's scope, so the pin lands after the request that started it gives up.
        const writer = yield* write(scope, tools, entry).pipe(
          Effect.timeout(PIN_TIMEOUT),
          Effect.forkIn(layerScope, { startImmediately: true }),
        );
        // Settled by an observer, not inside the fork: a fork into a closed scope never runs.
        writer.addObserver((exit) => {
          if (pending.get(key) === entry) pending.delete(key);
          if (Exit.isSuccess(exit)) {
            Deferred.doneUnsafe(entry.done, Exit.succeed(exit.value));
            return;
          }
          const cause = Cause.squash(exit.cause);
          Deferred.doneUnsafe(
            entry.done,
            Exit.fail(
              isCatalogPinFailed(cause) ? cause : new CatalogPinFailed({ reason: "storage", cause }),
            ),
          );
        });
        return entry.done;
      }),
    );
    return yield* Deferred.await(done);
  });
  const loaded = Effect.fn("McpToolCatalog.loaded")(function* (threadId: ThreadId) {
    const rows = yield* sql<{ readonly name: string }>`
      SELECT name FROM mcp_thread_deferred_tools WHERE thread_id = ${threadId}
    `.pipe(NodeSqliteClient.readOnly);
    return new Set(rows.map((row) => row.name));
  });
  const load = Effect.fn("McpToolCatalog.load")(function* (
    threadId: ThreadId,
    names: ReadonlyArray<string>,
  ) {
    if (names.length === 0) return;
    const encoded = yield* encodeToolNames(names);
    yield* sql`
      INSERT INTO mcp_thread_deferred_tools
      SELECT ${threadId}, value FROM json_each(${encoded}) WHERE TRUE
      ON CONFLICT DO NOTHING
    `;
  });
  const reset = Effect.fn("McpToolCatalog.reset")(function* (threadId: ThreadId) {
    // Fenced before the delete queues for the writer, so a list after the reset pins afresh.
    yield* Effect.sync(() => {
      for (const [key, entry] of pending) {
        if (entry.threadId !== threadId) continue;
        entry.fenced = true;
        pending.delete(key);
      }
    });
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`DELETE FROM mcp_thread_tool_catalogs WHERE thread_id = ${threadId}`;
        yield* sql`DELETE FROM mcp_thread_deferred_tools WHERE thread_id = ${threadId}`;
      }),
    );
    yield* PubSub.publish(resets, undefined);
  });
  return { read, pin, loaded, load, reset, subscribeResets: PubSub.subscribe(resets) };
});

export class McpToolCatalog extends Context.Service<McpToolCatalog, Effect.Success<typeof make>>()(
  "t3/mcp/McpToolCatalog",
) {}

export const layer = Layer.effect(McpToolCatalog, make);

interface ToolListCore {
  readonly tools: {
    readonly list: (
      invocation: unknown,
    ) => Effect.Effect<ReadonlyArray<McpSchema.Tool>, { readonly _tag: "RequestRejected" }>;
  };
}

/** Apply the pin at the protocol's shared catalog boundary, before each adapter encodes the list. */
export const withThreadCatalog = <
  Version extends ProtocolAdapter["protocolVersion"],
  Runtime extends ProtocolAdapter["runtime"],
  Services,
>(
  protocol: AnyProtocolAdapter<Version, Services, Runtime>,
  catalog: McpToolCatalog["Service"],
): AnyProtocolAdapter<Version, Services, Runtime> => ({
  ...protocol,
  installHandlers: (core: ToolListCore, lifecycle, target) =>
    protocol.installHandlers(
      {
        ...core,
        tools: {
          ...core.tools,
          list: Effect.fn("McpToolCatalog.list")(function* (invocation: unknown) {
            const scope = Option.getOrUndefined(
              yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
            );
            const request = Option.getOrUndefined(
              yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest),
            );
            if (scope?.thread === undefined) {
              return yield* core.tools.list(invocation);
            }
            const threadScope = { ...scope, thread: scope.thread };
            const { threadId } = threadScope.thread;
            const deferred = request?.headers[MCP_TOOL_EXPOSURE_HEADER] === "deferred";
            // A list the thread never saw would invalidate the provider's cached prompt, so a storage failure is a retryable error.
            const stored = <A, E>(effect: Effect.Effect<A, E>) =>
              effect.pipe(
                Effect.catch((cause) =>
                  Effect.logError("Failed to read or pin the MCP tool catalog", {
                    threadId,
                    cause,
                  }).pipe(Effect.andThen(Effect.fail(catalogUnavailable()))),
                ),
              );
            const listed = Effect.gen(function* () {
              const { tools, direct } =
                (yield* stored(catalog.read(threadScope))) ??
                (yield* stored(catalog.pin(threadScope, yield* core.tools.list(invocation))));
              if (!deferred) return tools.filter((tool) => tool.name !== TOOL_SEARCH);
              const loaded = yield* stored(catalog.loaded(threadId));
              return tools.filter((tool) => direct.has(tool.name) || loaded.has(tool.name));
            });
            // Clients stop waiting for tools well before a busy writer frees up, and retry only an error.
            const arrival = yield* RequestArrival;
            const now = yield* Clock.monotonicTimeNanos;
            const elapsedMs = arrival === undefined ? 0 : Number((now - arrival) / 1_000_000n);
            return yield* listed.pipe(
              Effect.timeoutOrElse({
                duration: Duration.millis(Math.max(0, MCP_TOOL_DISCOVERY_DEADLINE_MS - elapsedMs)),
                orElse: () =>
                  Effect.logError("Timed out listing the thread's MCP tools", {
                    threadId,
                    deadlineMs: MCP_TOOL_DISCOVERY_DEADLINE_MS,
                  }).pipe(Effect.andThen(Effect.fail(catalogUnavailable()))),
              }),
            );
          }),
        },
      },
      lifecycle,
      target,
    ),
});
