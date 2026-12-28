import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import { McpSchema } from "effect/ai";
import type { AnyProtocolAdapter, ProtocolAdapter } from "effect/ai/McpProtocol";
import { HttpServerRequest } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";
import {
  MCP_TOOL_EXPOSURE_HEADER,
  parseMcpToolExposureMode,
} from "@t3tools/provider-core/server/mcpSession";

import * as McpInvocationContext from "./McpInvocationContext.ts";
import { isDirectTool, isProxyDirectTool, TOOL_CALL, TOOL_SEARCH } from "./McpToolExposure.ts";

const CatalogJson = Schema.fromJsonString(Schema.Array(McpSchema.Tool));
const decodeCatalog = Schema.decodeUnknownEffect(CatalogJson);
const encodeCatalog = Schema.encodeEffect(CatalogJson);
const ToolNamesJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeToolNames = Schema.encodeEffect(ToolNamesJson);
const decodeToolNames = Schema.decodeUnknownEffect(ToolNamesJson);
const UNPINNED_REVISIONS_TO_KEEP = 4;

type ThreadScope = McpInvocationContext.McpThreadInvocationScope;

const sortByName = (tools: ReadonlyArray<McpSchema.Tool>) =>
  tools.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/** The tool list a thread first saw, with the tools a deferring client listed before any search. */
export interface PinnedCatalog {
  readonly tools: ReadonlyArray<McpSchema.Tool>;
  readonly direct: ReadonlySet<string>;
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
  const pin = Effect.fn("McpToolCatalog.pin")(function* (
    scope: ThreadScope,
    tools: ReadonlyArray<McpSchema.Tool>,
  ) {
    const ordered = sortByName(tools);
    const catalog = yield* encodeCatalog(ordered);
    const revisionId = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(catalog));
    const direct = ordered.map((tool) => tool.name).filter(isDirectTool);
    const directTools = yield* encodeToolNames(direct);
    return yield* sql.withTransaction(
      Effect.gen(function* () {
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

interface ToolListInvocation {
  readonly requestContext: Pick<McpSchema.McpRequestContext["Service"], "clientInfo">;
}

interface ToolListCore {
  readonly tools: {
    readonly list: (
      invocation: ToolListInvocation,
    ) => Effect.Effect<ReadonlyArray<McpSchema.Tool>, { readonly _tag: "RequestRejected" }>;
  };
}

/** The name Codex gives in `initialize`. It alone writes output schemas into its model's prompt. */
const CODEX_MCP_CLIENT = "codex-mcp-client";

/**
 * The pinned tools with the output schemas of the server that answers now. Clients check each
 * answer against the listed schema and report a mismatch as a failed call, although the tool did
 * its work, and an update may change what a tool answers. Models do not see the schema, so
 * replacing it keeps their cached prompt. A tool this server does not serve stays as pinned.
 */
const withServedAnswers = (
  pinned: ReadonlyArray<McpSchema.Tool>,
  served: ReadonlyArray<McpSchema.Tool>,
): ReadonlyArray<McpSchema.Tool> => {
  const byName = new Map(served.map((tool) => [tool.name, tool]));
  return pinned.map((tool) => {
    const current = byName.get(tool.name);
    return current === undefined
      ? tool
      : McpSchema.Tool.make({ ...tool, outputSchema: current.outputSchema });
  });
};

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
          list: Effect.fn("McpToolCatalog.list")(function* (invocation: ToolListInvocation) {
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
            const mode = parseMcpToolExposureMode(request?.headers[MCP_TOOL_EXPOSURE_HEADER]);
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
            const served = yield* Effect.cached(core.tools.list(invocation));
            const { tools: pinned, direct } =
              (yield* stored(catalog.read(threadScope))) ??
              (yield* stored(catalog.pin(threadScope, yield* served)));
            const tools =
              invocation.requestContext.clientInfo?.name === CODEX_MCP_CLIENT
                ? pinned
                : withServedAnswers(pinned, yield* served);
            if (mode === undefined) {
              return tools.filter((tool) => tool.name !== TOOL_SEARCH && tool.name !== TOOL_CALL);
            }
            if (mode === "deferred-proxy") {
              const listed = tools.filter((tool) => isProxyDirectTool(tool.name));
              if (listed.some((tool) => tool.name === TOOL_CALL)) return listed;
              // A pin from before tool_call existed lacks it, and a proxying client reaches every other tool through it.
              const toolCall = (yield* served).find((tool) => tool.name === TOOL_CALL);
              return toolCall === undefined ? listed : sortByName([...listed, toolCall]);
            }
            const loaded = yield* stored(catalog.loaded(threadId));
            return tools.filter((tool) => direct.has(tool.name) || loaded.has(tool.name));
          }),
        },
      },
      lifecycle,
      target,
    ),
});
