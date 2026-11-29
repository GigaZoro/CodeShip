import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  McpCapabilityUnavailableError,
  PreviewAutomationUnavailableError,
} from "@t3tools/contracts/previewAutomation";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import { originalDemandId } from "../orchestration-v2/demandId.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

it.effect("reports other missing capabilities with the neutral error", () => {
  const invocation: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread: {
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["preview"]),
    issuedAt: 1,
  };

  return Effect.gen(function* () {
    const error = yield* McpInvocationContext.requireMcpCapability("pull-requests").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.flip,
    );

    expect(error).toBeInstanceOf(McpCapabilityUnavailableError);
    expect(error).toMatchObject({
      capability: "pull-requests",
      threadId: invocation.thread?.threadId,
    });

    const scope = yield* McpInvocationContext.requireMcpCapability("preview").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    );
    expect(scope).toBe(invocation);
  });
});

it.effect("refuses thread-owned capabilities to a caller signed in from outside a thread", () => {
  const invocation: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "client:session-1",
    thread: undefined,
    client: { sessionId: "session-1", label: "Claude Code", access: "auto" },
    capabilities: new Set(["preview", "orchestration"]),
    issuedAt: 1,
  };

  return Effect.gen(function* () {
    const error = yield* McpInvocationContext.requireThreadMcpCapability("preview").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.flip,
    );
    expect(error).toBeInstanceOf(PreviewAutomationUnavailableError);
    expect(error).toMatchObject({ capability: "preview", environmentId: "environment-1" });
    expect(error.threadId).toBeUndefined();
  });
});

it("acts at an administrator's ceiling for a client approved above it", () => {
  const scope = (
    access: McpInvocationContext.McpClientCaller["access"],
    narrowedTo?: McpInvocationContext.ClientModes,
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "client:session-1",
    thread: undefined,
    client: { sessionId: "session-1", label: "Claude Code", access, narrowedTo },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  });
  const modes = (invocation: McpInvocationContext.McpInvocationScope, ceiling?: "auto") =>
    McpInvocationContext.clientModeCeiling(
      McpInvocationContext.withRuntimeModeCeiling(invocation, ceiling).client,
    );

  expect(modes(scope("full-access"), "auto")).toEqual({
    runtimeMode: "auto",
    interactionMode: "default",
  });
  // A narrower request and the approved mode still win below the ceiling.
  expect(
    modes(
      scope("full-access", { runtimeMode: "approval-required", interactionMode: "plan" }),
      "auto",
    ),
  ).toEqual({ runtimeMode: "approval-required", interactionMode: "plan" });
  expect(modes(scope("auto-accept-edits"), "auto").runtimeMode).toBe("auto-accept-edits");
  expect(modes(scope("full-access")).runtimeMode).toBe("full-access");
  // The scope says what the ceiling is, for a thread caller too.
  expect(
    McpInvocationContext.withRuntimeModeCeiling(scope("full-access"), "auto").runtimeModeCeiling,
  ).toBe("auto");
  expect(
    McpInvocationContext.withRuntimeModeCeiling(
      { ...scope("full-access"), client: undefined },
      "auto",
    ).runtimeModeCeiling,
  ).toBe("auto");
});

it("takes the demand a peer link forwards, and only a well-formed one from a link", () => {
  const demand = originalDemandId("message", "thread:laptop", "message:laptop");
  const scope = (linked: boolean): McpInvocationContext.McpInvocationScope => ({
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "client:session-1",
    thread: undefined,
    client: { sessionId: "session-1", label: "Mac", access: "full-access", linked },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  });
  const forwarded = (invocation: McpInvocationContext.McpInvocationScope, header?: string) =>
    McpInvocationContext.withForwardedDemand(invocation, header).client?.demandId;

  expect(forwarded(scope(true), demand)).toBe(demand);
  expect(forwarded(scope(true))).toBeUndefined();
  expect(forwarded(scope(true), "demand:not-a-hash")).toBeUndefined();
  // An outside client that is not a link starts demands of its own.
  expect(forwarded(scope(false), demand)).toBeUndefined();
});

it.effect.each([
  { name: "a thread caller", client: undefined, linkedEnvironments: undefined, visible: false },
  {
    name: "an outside client that is not a link",
    client: { sessionId: "s", label: "Claude", access: "approval-required" as const },
    linkedEnvironments: undefined,
    visible: false,
  },
  {
    name: "a peer link",
    client: { sessionId: "s", label: "Mac", access: "approval-required" as const, linked: true },
    linkedEnvironments: undefined,
    visible: true,
  },
  {
    name: "a peer link while linked environments is off",
    client: { sessionId: "s", label: "Mac", access: "approval-required" as const, linked: true },
    linkedEnvironments: false,
    visible: false,
  },
])("shows peer-link-only tools to $name: $visible", ({ client, linkedEnvironments, visible }) =>
  Effect.sync(() => McpInvocationContext.visibleToPeerLinks()).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment-1"),
      requestNamespace: "client:s",
      thread: undefined,
      client,
      capabilities: new Set<never>(),
      issuedAt: 1,
      ...(linkedEnvironments === undefined ? {} : { linkedEnvironments }),
    }),
    Effect.map((shown) => expect(shown).toBe(visible)),
  ),
);

it.effect.each([
  { caller: "parent", visible: true },
  { caller: "subagent", visible: false },
  { caller: "outside client", visible: false },
])("offers user decisions to $caller: $visible", ({ caller, visible }) =>
  Effect.sync(McpInvocationContext.visibleToParentThread).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment-1"),
      requestNamespace: "request",
      thread:
        caller === "outside client"
          ? undefined
          : {
              threadId: ThreadId.make("thread-1"),
              providerInstanceId: ProviderInstanceId.make("codex"),
              providerSessionId: "session",
              subagent: caller === "subagent",
            },
      client: undefined,
      capabilities: new Set<never>(),
      issuedAt: 1,
    }),
    Effect.map((shown) => expect(shown).toBe(visible)),
  ),
);
