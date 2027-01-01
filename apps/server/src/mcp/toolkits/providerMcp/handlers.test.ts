import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  PROVIDER_MCP_DRIVER_KINDS,
  type ProviderMcpSetEnabledInput,
} from "@t3tools/contracts/providerMcp";
import type { ProviderRetryUsageLimitResult } from "@t3tools/contracts/providerUsageLimits";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { Tool } from "effect/ai";

import * as AccountRouting from "../../../orchestration-v2/AccountRouting.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProviderMcp from "../../../provider/ProviderMcp.ts";
import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ProviderMcpHandlers from "./handlers.ts";
import { ProviderMcpToolkit } from "./tools.ts";

const instanceId = ProviderInstanceId.make("codex");

const clientScope = (
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:provider-mcp"),
  requestNamespace: "client:provider-mcp",
  thread: undefined,
  client: { sessionId: "provider-mcp", label: "Claude Code", access },
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
});

it.effect("a read-only client lists provider MCP servers but cannot turn one off", () =>
  Effect.gen(function* () {
    const switched = yield* Ref.make<ReadonlyArray<ProviderMcpSetEnabledInput>>([]);
    const dependencies = Layer.mergeAll(
      Layer.mock(ThreadManagement.ThreadManagementService)({}),
      Layer.mock(ProviderMcp.ProviderMcp)({
        list: () =>
          Effect.succeed({
            servers: [
              {
                name: "docs",
                status: "connected",
                origin: "config",
                canSignIn: false,
                canSignOut: false,
                removable: true,
              },
            ],
          }),
        setEnabled: (input) => Ref.update(switched, (all) => [...all, input]),
      }),
    );
    const call = (
      access: McpInvocationContext.McpClientCaller["access"],
      params: { readonly action: "list" | "disable" | "edit"; readonly name?: string },
    ) =>
      Effect.gen(function* () {
        const toolkit = yield* ProviderMcpToolkit;
        const results = yield* toolkit
          .handle("t3_provider_mcp_servers", { instanceId, ...params })
          .pipe(Stream.unwrap, Stream.runCollect);
        return results.at(-1)?.result;
      }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope(access)),
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProviderMcpHandlers.layer).pipe(
            Layer.provideMerge(dependencies),
          ),
        ),
      );

    expect(yield* call("read-only", { action: "list" })).toMatchObject({
      servers: [{ name: "docs" }],
    });
    expect(yield* call("read-only", { action: "disable", name: "docs" })).toMatchObject({
      code: "capability_denied",
    });
    expect(yield* call("full-access", { action: "edit", name: "docs" })).toMatchObject({
      code: "invalid_request",
    });
    expect(yield* call("full-access", { action: "disable", name: "docs" })).toMatchObject({
      message: "Turned off docs; its settings are kept. New sessions leave it out.",
    });
    expect(yield* Ref.get(switched)).toEqual([{ instanceId, name: "docs", enabled: false }]);
  }),
);

it("t3_provider_mcp_servers says which providers it works on before an agent calls it", () => {
  const tool = ProviderMcpToolkit.tools.t3_provider_mcp_servers;
  const schema = advertisedJsonSchema(tool) as {
    readonly properties: { readonly instanceId: { readonly description?: string } };
  };
  for (const text of [Tool.getDescription(tool), schema.properties.instanceId.description]) {
    for (const kind of PROVIDER_MCP_DRIVER_KINDS) expect(text).toContain(kind);
    expect(text).toMatch(/\bnot\b.*Antigravity.*Cursor/u);
  }
  // The text names these two as unsupported, so neither may join the list without a rewrite.
  expect(PROVIDER_MCP_DRIVER_KINDS).not.toContain("antigravity");
  expect(PROVIDER_MCP_DRIVER_KINDS).not.toContain("cursor");
});

it.effect.each([{ action: "list" }, { action: "disable", name: "docs" }] as const)(
  "$action on a provider without MCP management names the providers that have it",
  (params) =>
    Effect.gen(function* () {
      const antigravity = ProviderInstanceId.make("antigravity");
      const toolkit = yield* ProviderMcpToolkit;
      const results = yield* toolkit
        .handle("t3_provider_mcp_servers", { instanceId: antigravity, ...params })
        .pipe(Stream.unwrap, Stream.runCollect);
      const failure = results.at(-1)?.result;
      expect(failure).toMatchObject({ code: "provider_unavailable" });
      for (const kind of PROVIDER_MCP_DRIVER_KINDS) {
        expect(failure).toMatchObject({ message: expect.stringContaining(kind) });
      }
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("full-access")),
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProviderMcpHandlers.layer).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.mock(ThreadManagement.ThreadManagementService)({}),
              ProviderMcp.layer.pipe(
                Layer.provide(
                  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                    // Only the fields ProviderMcp reads; this instance has no `mcp`.
                    getInstance: (id) =>
                      Effect.succeed({ instanceId: id } as unknown as ProviderInstance),
                    listInstances: Effect.succeed([]),
                  }),
                ),
                Layer.provide(NodeCrypto.layer),
              ),
            ),
          ),
        ),
      ),
    ),
);

it.effect("only a full-access client releases a usage-limited account", () =>
  Effect.gen(function* () {
    const released = yield* Ref.make<ReadonlyArray<ProviderInstanceId>>([]);
    const admission = yield* Ref.make<ProviderRetryUsageLimitResult>({});
    const retry = (access: McpInvocationContext.McpClientCaller["access"]) =>
      Effect.gen(function* () {
        const toolkit = yield* ProviderMcpToolkit;
        const results = yield* toolkit
          .handle("t3_provider_retry_usage_limit", { instanceId })
          .pipe(Stream.unwrap, Stream.runCollect);
        return results.at(-1)?.result;
      }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope(access)),
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProviderMcpHandlers.layer).pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.mock(ThreadManagement.ThreadManagementService)({}),
                Layer.mock(ProviderMcp.ProviderMcp)({}),
                Layer.mock(AccountRouting.AccountRouting)({
                  retryAccount: (id) =>
                    Ref.update(released, (all) => [...all, id]).pipe(
                      Effect.andThen(Ref.get(admission)),
                    ),
                }),
              ),
            ),
          ),
        ),
      );

    expect(yield* retry("read-only")).toMatchObject({ code: "capability_denied" });
    expect(yield* Ref.get(released)).toEqual([]);
    expect(yield* retry("full-access")).toEqual({
      message: "Released codex. New work can start on it now.",
    });
    expect(yield* Ref.get(released)).toEqual([instanceId]);

    yield* Ref.set(admission, { credits: "spending" });
    expect(yield* retry("full-access")).toEqual({
      message:
        "Released codex. New work can start on it now. It runs on the prepaid credits the user allowed for this work.",
    });

    yield* Ref.set(admission, { limitedUntil: "2026-11-06T00:00:00.000Z", credits: "not_enabled" });
    expect(yield* retry("full-access")).toEqual({
      message:
        "Released codex's recorded refusals, but new work still cannot start on it until 2026-11-06T00:00:00.000Z: a usage limit holds it, and spending its prepaid credits is off. That is the user's money: only the user turns it on, with Spend prepaid credits in Settings > Providers.",
    });
  }),
);
