import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { McpToolExposureMode } from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { McpSchema } from "effect/ai";

import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import type { McpToolCatalog } from "./McpToolCatalog.ts";

export const TOOL_SEARCH = "tool_search";
export const TOOL_CALL = "tool_call";

/** What a deferring client lists before it searches. Pi's extension declares the same three. */
const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  TOOL_SEARCH,
]);

export const isDirectTool = (name: string) => DIRECT_TOOLS.has(name);

const PROXY_DIRECT_TOOLS: ReadonlySet<string> = new Set([...DIRECT_TOOLS, TOOL_CALL]);

export const isProxyDirectTool = (name: string) => PROXY_DIRECT_TOOLS.has(name);

const MAX_RESULTS = 10;
// Antigravity caps inline MCP tool results around 10 KB; stay comfortably under it so JSON schemas never truncate.
const MAX_PROXY_SCHEMA_BYTES = 8_000;
// Sessions that ended are never reported here, so keep only the newest.
const MAX_SESSIONS = 256;

export interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
}

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Finds tools for the query and, in dynamic mode, lists them to the session from now on. */
    readonly search: (
      scope: McpThreadInvocationScope,
      query: string,
      options?: { readonly mode?: McpToolExposureMode | undefined },
    ) => Effect.Effect<ReadonlyArray<ListedTool>, OrchestratorMcpFailure>;
    readonly isListed: (
      providerSessionId: string,
      tool: string,
      mode?: McpToolExposureMode,
    ) => boolean;
  }
>()("t3/mcp/McpToolExposure") {}

const score = (tool: ListedTool, terms: ReadonlyArray<string>) => {
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  let total = 0;
  for (const term of terms) {
    if (term === name) total += 100;
    else if (name.includes(term)) total += 3;
    else if (description.includes(term)) total += 1;
  }
  return total;
};

const utf8Bytes = (value: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

export const make = (
  /** What `tools/list` would pin for the calling thread, so a search before the first list pins the same snapshot. */
  tools: () => ReadonlyArray<McpSchema.Tool>,
  announceListChanged: () => Effect.Effect<void>,
  catalog: McpToolCatalog["Service"] | undefined,
) => {
  const loaded = new Map<string, Set<string>>();
  const load = (providerSessionId: string, names: ReadonlyArray<string>) => {
    const listed = loaded.get(providerSessionId) ?? new Set<string>();
    loaded.delete(providerSessionId);
    loaded.set(providerSessionId, listed);
    for (const name of names) listed.add(name);
    for (const oldest of loaded.keys()) {
      if (loaded.size <= MAX_SESSIONS) break;
      loaded.delete(oldest);
    }
  };
  return McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (scope, query, options) {
      const { providerSessionId, threadId } = scope.thread;
      const terms = query
        .toLowerCase()
        .split(/[^a-z0-9_]+/u)
        .filter(Boolean);
      if (
        options?.mode === "deferred-proxy" &&
        terms.some((term) => term === "remind" || term === "reminder" || term === "reminders")
      ) {
        terms.push("schedule_task");
      }
      // Results outside the thread's pinned list, or a list_changed the stored list does not back, would break its frozen list.
      const stored = <A, E>(effect: Effect.Effect<A, E>, failure: string) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logError(failure, { threadId, cause }).pipe(
              Effect.andThen(
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message:
                      "The thread's tool list is temporarily unavailable. Retry tool_search.",
                  }),
                ),
              ),
            ),
          ),
        );
      // A search before the thread's first list pins, so what it loads stays in every later list.
      const pinned =
        catalog === undefined
          ? undefined
          : ((yield* stored(
              catalog.read(scope),
              "Failed to read the pinned MCP tool catalog for search",
            )) ??
            (yield* stored(
              catalog.pin(scope, tools()),
              "Failed to pin the MCP tool catalog for search",
            )));
      const found = (pinned?.tools ?? tools())
        .filter((tool) => tool.name !== TOOL_SEARCH && tool.name !== TOOL_CALL)
        .map(({ name, description, inputSchema }) => ({
          name,
          description: description ?? "",
          inputSchema,
        }))
        .map((tool) => ({ tool, score: score(tool, terms) }))
        .filter((match) => match.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, MAX_RESULTS)
        .map(({ tool }) => tool);
      if (options?.mode === "deferred-proxy") {
        const results: Array<ListedTool> = [];
        for (const tool of found) {
          const withSchema: ListedTool = {
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          };
          if (utf8Bytes({ tools: [...results, withSchema] }) <= MAX_PROXY_SCHEMA_BYTES) {
            results.push(withSchema);
            continue;
          }
          const compact: ListedTool = { name: tool.name, description: tool.description };
          if (utf8Bytes({ tools: [...results, compact] }) <= MAX_PROXY_SCHEMA_BYTES) {
            results.push(compact);
            continue;
          }
          if (results.length === 0) {
            results.push({
              name: tool.name,
              description: `${tool.description.slice(0, 200)} (Truncated: exceeds response budget.)`,
            });
          }
          break;
        }
        return results;
      }
      if (found.length > 0) {
        const names = found.map((tool) => tool.name);
        if (catalog === undefined) load(providerSessionId, names);
        else {
          yield* stored(catalog.load(threadId, names), "Failed to load deferred MCP tools");
        }
        yield* announceListChanged();
      }
      return found.map(({ name, description }) => ({ name, description }));
    }),
    isListed: (providerSessionId, tool, mode = "deferred") =>
      mode === "deferred-proxy"
        ? isProxyDirectTool(tool)
        : isDirectTool(tool) || loaded.get(providerSessionId)?.has(tool) === true,
  });
};
