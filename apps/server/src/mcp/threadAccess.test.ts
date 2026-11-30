import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import { readableThread, readThread } from "./threadAccess.ts";

const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
const client: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:thread-access"),
  requestNamespace: "client:thread-access",
  thread: undefined,
  client: { sessionId: "thread-access", label: "Claude Code", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const readBare = (existing: ReadonlyArray<ThreadId>) =>
  readThread(bareId).pipe(
    Effect.flip,
    Effect.provideService(McpInvocationContext.McpInvocationContext, client),
    Effect.provide(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) =>
          Effect.succeed(existing.includes(threadId) ? liveThreadShell(threadId) : null),
      }),
    ),
  );

it.effect("points a bare uuid at the mcp: thread it belongs to", () =>
  Effect.gen(function* () {
    const error = yield* readBare([ThreadId.make(`mcp:${bareId}`)]);

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toBe(`The thread was not found. Did you mean \`mcp:${bareId}\`?`);
  }),
);

it.effect("refuses a credential without orchestration and a deleted thread", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("mcp:read-target");
    const read = (
      capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
      deleted: boolean,
    ) =>
      readableThread(threadId).pipe(
        Effect.flip,
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...client,
          capabilities: new Set(capabilities),
        }),
        Effect.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed(
                id === threadId
                  ? {
                      ...liveThreadShell(id),
                      ...(deleted ? { deletedAt: liveThreadShell(id).createdAt } : {}),
                    }
                  : null,
              ),
          }),
        ),
      );

    expect((yield* read(["preview"], false)).code).toBe("capability_denied");
    expect((yield* read(["orchestration"], true)).code).toBe("thread_not_found");
  }),
);
