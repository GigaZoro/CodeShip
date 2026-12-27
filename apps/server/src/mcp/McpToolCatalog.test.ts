import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { AnyProtocolAdapter } from "effect/ai/McpProtocol";
import * as McpSchema from "effect/ai/McpSchema";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "./McpInvocationContext.ts";
import { type McpToolCatalog, withThreadCatalog } from "./McpToolCatalog.ts";

it.effect("asks for the served tools of a pinned chat only when its client reads them", () =>
  Effect.gen(function* () {
    let served = 0;
    const tool = McpSchema.Tool.make({ name: "command_run", inputSchema: { type: "object" } });
    let list = (_client: string): Effect.Effect<ReadonlyArray<McpSchema.Tool>> =>
      Effect.succeed([]);
    const protocol = withThreadCatalog(
      {
        installHandlers: (core: {
          readonly tools: { readonly list: (invocation: object) => ReturnType<typeof list> };
        }) =>
          Effect.sync(() => {
            list = (name) => core.tools.list({ requestContext: { clientInfo: { name } } });
          }),
      } as unknown as AnyProtocolAdapter<"2025-06-18", never, never>,
      {
        read: () => Effect.succeed({ tools: [tool], direct: new Set<string>() }),
      } as unknown as McpToolCatalog["Service"],
    );
    yield* protocol.installHandlers(
      { tools: { list: () => Effect.sync(() => (served++, [tool])) } },
      undefined,
      undefined,
    );
    const listAs = (client: string) =>
      list(client).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          thread: { threadId: ThreadId.make("pinned") },
        } as unknown as McpInvocationContext.McpInvocationScope),
      );

    expect(yield* listAs("codex-mcp-client")).toEqual([tool]);
    expect(served).toBe(0);
    expect(yield* listAs("claude-code")).toEqual([tool]);
    expect(served).toBe(1);
  }),
);
