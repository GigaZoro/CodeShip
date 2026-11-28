import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpEnvironmentTarget,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import {
  liveThreadShell,
  liveThreadsLayer,
  threadRecordsFromShell,
} from "./McpToolAccess.testkit.ts";
import { assertFullAccess } from "./threadAccess.ts";
import { MCP_TOOLKITS } from "./toolkits.testkit.ts";

const supervisedThreadId = ThreadId.make("thread:supervised");
const planThreadId = ThreadId.make("thread:plan");
const fullAccessThreadId = ThreadId.make("thread:full-access");
const endedThreadId = ThreadId.make("thread:ended");
const backgroundThreadId = ThreadId.make("thread:background");
const oldProviderThreadId = ThreadId.make("thread:old-provider-background");
const archivedThreadId = ThreadId.make("thread:archived-background");
const unknownOwnerThreadId = ThreadId.make("thread:unknown-background-owner");
const readOnlyGuestThreadId = ThreadId.make("thread:read-only-guest");

const backgroundShell = (threadId: ThreadId, providerInstanceId: ProviderInstanceId) => ({
  ...liveThreadShell(threadId, { activeRunId: null }),
  pendingBackgroundTasks: [
    { taskId: "task:background", kind: "subagent" as const, providerInstanceId },
  ],
});

const shells = new Map([
  [supervisedThreadId, liveThreadShell(supervisedThreadId, { runtimeMode: "approval-required" })],
  [
    planThreadId,
    liveThreadShell(planThreadId, { runtimeMode: "approval-required", interactionMode: "plan" }),
  ],
  [fullAccessThreadId, liveThreadShell(fullAccessThreadId)],
  [
    readOnlyGuestThreadId,
    { ...liveThreadShell(readOnlyGuestThreadId), readOnlyGuestShare: true as const },
  ],
  [endedThreadId, liveThreadShell(endedThreadId, { activeRunId: null })],
  [backgroundThreadId, backgroundShell(backgroundThreadId, ProviderInstanceId.make("codex"))],
  [oldProviderThreadId, backgroundShell(oldProviderThreadId, ProviderInstanceId.make("claude"))],
  [
    archivedThreadId,
    {
      ...backgroundShell(archivedThreadId, ProviderInstanceId.make("codex")),
      archivedAt: liveThreadShell(archivedThreadId).updatedAt,
    },
  ],
  [
    unknownOwnerThreadId,
    {
      ...liveThreadShell(unknownOwnerThreadId, { activeRunId: null }),
      pendingBackgroundTasks: [{ taskId: "task:unknown", kind: "subagent" as const }],
    },
  ],
]);

const threadCaller = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const clientCaller = (
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "client:session",
  thread: undefined,
  client: { sessionId: "session", label: "Claude Code", access },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const probe = {
  success: Schema.Struct({ ran: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
  ],
};
const ProbeToolkit = Toolkit.make(
  Tool.make("reads", probe),
  Tool.make("reads_as_caller", probe).annotate(
    McpSchema.EnabledWhen,
    McpInvocationContext.hiddenFromOutsideClients,
  ),
  Tool.make("acts_as_caller", probe).annotate(
    McpSchema.EnabledWhen,
    McpInvocationContext.hiddenFromOutsideClients,
  ),
  Tool.make("acts_as_caller_full_access", probe).annotate(
    McpSchema.EnabledWhen,
    McpInvocationContext.hiddenFromOutsideClients,
  ),
  Tool.make("writes", probe),
  Tool.make("writes_with_capability", probe),
  Tool.make("writes_threads", {
    ...probe,
    parameters: Schema.Struct({ threadId: Schema.optional(ThreadId) }),
  }),
  Tool.make("starts_threads", {
    ...probe,
    parameters: Schema.Struct({
      runtimeMode: Schema.optional(RuntimeMode),
      interactionMode: Schema.optional(ProviderInteractionMode),
    }),
  }),
  Tool.make("writes_environment", probe),
  Tool.make("writes_owner_work", probe),
);
const ran = Effect.succeed({ ran: "ran" });
const probeHandlers: McpToolAccess.Handlers<typeof ProbeToolkit.tools> = {
  reads: McpToolAccess.reads(() => ran),
  reads_as_caller: McpToolAccess.readsAsCaller(() => ran),
  acts_as_caller: McpToolAccess.actsAsCaller(() => ran),
  acts_as_caller_full_access: McpToolAccess.actsAsCaller(() => ran, {
    caller: (caller) => assertFullAccess(caller, "Needs full access."),
  }),
  writes: McpToolAccess.writes(() => ran),
  writes_with_capability: McpToolAccess.writesWithCapability(() => ran),
  writes_threads: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    () => ran,
  ),
  starts_threads: McpToolAccess.startsThreads(
    (input) => input,
    (_, modes) => Effect.succeed({ ran: `${modes.runtimeMode}/${modes.interactionMode}` }),
    "stamped",
  ),
  writes_environment: McpToolAccess.writesEnvironment(() => ran),
  writes_owner_work: McpToolAccess.writesOwnerWork("drive owner work", () => ran),
};
const layerProbeHandlers = McpToolAccess.toLayer(ProbeToolkit, probeHandlers);

const unchecked = () => ran;

// `@ts-expect-error` fails the build if one ever compiles. Never called.
export const refusedAtCompileTime = () => {
  McpToolAccess.toLayer(ProbeToolkit, {
    ...probeHandlers,
    // @ts-expect-error a handler that skips its declaration
    reads: unchecked,
  });
  McpToolAccess.toLayer(ProbeToolkit, {
    ...probeHandlers,
    // @ts-expect-error a declaration's fields copied onto an unchecked handler
    reads: Object.assign(
      unchecked,
      McpToolAccess.reads(() => ran),
    ),
  });
  // @ts-expect-error a declaration built outside McpToolAccess
  McpToolAccess.Declaration.make(unchecked);
  // @ts-expect-error a declaration constructed directly
  new McpToolAccess.Declaration(unchecked); // oxlint-disable-line eslint/no-new -- This type-contract test checks direct construction.
  // @ts-expect-error a handlers layer built outside McpToolAccess
  McpToolAccess.HandlersLayer.make(Layer.empty);
  // @effect-diagnostics-next-line anyUnknownInErrorContext:off
  McpHttpServer.toolkitRegistration(
    ProbeToolkit,
    // @ts-expect-error a handlers layer that skipped `McpToolAccess.toLayer`
    ProbeToolkit.toLayer({
      reads: unchecked,
      reads_as_caller: unchecked,
      acts_as_caller: unchecked,
      acts_as_caller_full_access: unchecked,
      writes: unchecked,
      writes_with_capability: unchecked,
      writes_threads: unchecked,
      starts_threads: unchecked,
      writes_environment: unchecked,
      writes_owner_work: unchecked,
    }),
  );
};

const probeServer = (threads: Layer.Layer<ThreadManagement.ThreadManagementService>) =>
  McpHttpServer.toolkitRegistration(ProbeToolkit, layerProbeHandlers).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(threads),
  );

const decodeOutcome = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([Schema.Struct({ ran: Schema.String }), Schema.Struct({ code: Schema.String })]),
  ),
);

const call = (
  tool: string,
  scope: McpInvocationContext.McpInvocationScope,
  args: Record<string, unknown> = {},
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: tool, arguments: args })),
    Effect.flatMap(({ content }) =>
      decodeOutcome(content.map((part) => (part.type === "text" ? part.text : "")).join("")),
    ),
    Effect.map((outcome) => ("code" in outcome ? outcome.code : outcome.ran)),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const supervised = threadCaller(supervisedThreadId);
const plan = threadCaller(planThreadId);
const fullAccess = threadCaller(fullAccessThreadId);
const ended = threadCaller(endedThreadId);
const background = threadCaller(backgroundThreadId);
const oldProviderBackground = threadCaller(oldProviderThreadId);
const archivedBackground = threadCaller(archivedThreadId);
const unknownOwnerBackground = threadCaller(unknownOwnerThreadId);
const readOnlyGuest = threadCaller(readOnlyGuestThreadId);
const mismatchedProvider = {
  ...background,
  thread: { ...background.thread!, providerInstanceId: ProviderInstanceId.make("claude") },
};
const supervisedClient = clientCaller("approval-required");
const fullAccessClient = clientCaller("full-access");
const readOnlyClient = clientCaller("read-only");
const linkedClient: McpInvocationContext.McpInvocationScope = {
  ...supervisedClient,
  client: { ...supervisedClient.client!, linked: true },
};
// A full-access link's agents can do anything this environment's user can.
const fullAccessLinkedClient: McpInvocationContext.McpInvocationScope = {
  ...fullAccessClient,
  client: { ...fullAccessClient.client!, linked: true },
};
// An administrator's ceiling narrows every client to it.
const atCeilingClient: McpInvocationContext.McpInvocationScope = {
  ...fullAccessClient,
  runtimeModeCeiling: "auto",
  client: {
    ...fullAccessClient.client!,
    narrowedTo: { runtimeMode: "auto", interactionMode: "default" },
  },
};
const previewOnly = { ...fullAccess, capabilities: new Set(["preview"] as const) };

it.effect.each([
  ["reads", ended, {}, "ran"],
  ["reads", supervisedClient, {}, "ran"],
  ["reads", readOnlyClient, {}, "ran"],

  ["writes", readOnlyClient, {}, "capability_denied"],
  ["writes_threads", readOnlyClient, { threadId: supervisedThreadId }, "capability_denied"],
  ["starts_threads", readOnlyClient, {}, "capability_denied"],
  ["writes_environment", readOnlyClient, {}, "capability_denied"],

  ["reads", readOnlyGuest, {}, "capability_denied"],
  ["reads_as_caller", readOnlyGuest, {}, "capability_denied"],
  ["acts_as_caller", readOnlyGuest, {}, "capability_denied"],
  ["writes", readOnlyGuest, {}, "capability_denied"],
  ["writes_with_capability", readOnlyGuest, {}, "capability_denied"],
  ["writes_threads", readOnlyGuest, { threadId: supervisedThreadId }, "capability_denied"],
  ["starts_threads", readOnlyGuest, {}, "capability_denied"],
  ["writes_environment", readOnlyGuest, {}, "capability_denied"],

  ["reads_as_caller", ended, {}, "ran"],
  ["acts_as_caller", supervised, {}, "ran"],
  ["acts_as_caller", ended, {}, "parent_not_active"],
  ["acts_as_caller", background, {}, "ran"],
  ["acts_as_caller", oldProviderBackground, {}, "parent_not_active"],
  ["acts_as_caller", mismatchedProvider, {}, "parent_not_active"],
  ["acts_as_caller", archivedBackground, {}, "parent_not_active"],
  ["acts_as_caller", unknownOwnerBackground, {}, "parent_not_active"],
  ["acts_as_caller_full_access", fullAccess, {}, "ran"],
  ["acts_as_caller_full_access", supervised, {}, "capability_denied"],
  ["acts_as_caller_full_access", plan, {}, "capability_denied"],

  ["writes", supervised, {}, "ran"],
  ["writes", ended, {}, "parent_not_active"],
  ["writes", background, {}, "ran"],
  ["writes", oldProviderBackground, {}, "parent_not_active"],
  ["writes", supervisedClient, {}, "ran"],
  ["writes", previewOnly, {}, "capability_denied"],
  ["writes_environment", previewOnly, {}, "capability_denied"],

  ["writes_with_capability", previewOnly, {}, "ran"],
  ["writes_with_capability", readOnlyClient, {}, "capability_denied"],
  ["writes_with_capability", ended, {}, "parent_not_active"],
  ["writes", linkedClient, {}, "capability_denied"],
  ["writes_with_capability", linkedClient, {}, "capability_denied"],
  ["writes", fullAccessLinkedClient, {}, "ran"],
  ["writes_with_capability", fullAccessLinkedClient, {}, "ran"],

  ["writes_threads", supervised, {}, "ran"],
  ["writes_threads", supervised, { threadId: planThreadId }, "ran"],
  [
    "writes_threads",
    supervised,
    { threadId: fullAccessThreadId },
    "runtime_mode_escalation_denied",
  ],
  ["writes_threads", plan, { threadId: supervisedThreadId }, "interaction_mode_escalation_denied"],
  ["writes_threads", fullAccess, { threadId: supervisedThreadId }, "ran"],
  ["writes_threads", ended, { threadId: supervisedThreadId }, "parent_not_active"],
  ["writes_threads", supervisedClient, { threadId: supervisedThreadId }, "ran"],
  [
    "writes_threads",
    supervisedClient,
    { threadId: fullAccessThreadId },
    "runtime_mode_escalation_denied",
  ],
  ["writes_threads", supervised, { threadId: "thread:missing" }, "ran"],

  ["starts_threads", supervised, {}, "approval-required/default"],
  ["starts_threads", supervised, { runtimeMode: "full-access" }, "runtime_mode_escalation_denied"],
  ["starts_threads", plan, {}, "approval-required/plan"],
  ["starts_threads", plan, { interactionMode: "default" }, "interaction_mode_escalation_denied"],
  ["starts_threads", fullAccess, { runtimeMode: "auto", interactionMode: "plan" }, "auto/plan"],
  ["starts_threads", ended, {}, "parent_not_active"],
  ["starts_threads", supervisedClient, {}, "approval-required/default"],
  ["starts_threads", supervisedClient, { runtimeMode: "auto" }, "runtime_mode_escalation_denied"],
  ["starts_threads", fullAccessClient, { runtimeMode: "full-access" }, "full-access/default"],

  ["writes_environment", fullAccess, {}, "ran"],
  ["writes_environment", supervised, {}, "capability_denied"],
  ["writes_environment", plan, {}, "capability_denied"],
  ["writes_environment", fullAccessClient, {}, "ran"],
  ["writes_environment", supervisedClient, {}, "capability_denied"],

  ["writes_owner_work", fullAccess, {}, "ran"],
  ["writes_owner_work", supervised, {}, "capability_denied"],
  ["writes_owner_work", plan, {}, "capability_denied"],
  ["writes_owner_work", ended, {}, "parent_not_active"],
  ["writes_owner_work", fullAccessClient, {}, "ran"],
  ["writes_owner_work", supervisedClient, {}, "capability_denied"],
  ["writes_owner_work", readOnlyClient, {}, "capability_denied"],
  ["writes_owner_work", linkedClient, {}, "capability_denied"],
  ["writes_owner_work", fullAccessLinkedClient, {}, "ran"],
  ["writes_owner_work", atCeilingClient, {}, "ran"],
  ["writes_environment", atCeilingClient, {}, "capability_denied"],
] as const)("%s from %o with %o: %s", ([tool, scope, args, expected]) =>
  call(tool, scope, args).pipe(
    Effect.map((outcome) => expect(outcome).toBe(expected)),
    Effect.provide(
      probeServer(
        Layer.mock(ThreadManagement.ThreadManagementService)(
          threadRecordsFromShell((threadId) => Effect.succeed(shells.get(threadId) ?? null)),
        ),
      ),
    ),
  ),
);

it("refuses a declaration or handlers layer that only wears another's fields", () => {
  const copiedDeclaration = Object.assign(
    unchecked,
    McpToolAccess.reads(() => ran),
  );
  expect(() =>
    McpToolAccess.toLayer(ProbeToolkit, {
      ...probeHandlers,
      // @ts-expect-error a declaration's fields copied onto an unchecked handler
      reads: copiedDeclaration,
    }),
  ).toThrow(TypeError);
  const copiedLayer = Object.assign(Layer.empty, layerProbeHandlers);
  expect(() => McpToolAccess.HandlersLayer.layer(copiedLayer)).toThrow(TypeError);
});

it.effect("refuses a change when the calling thread cannot be read", () =>
  call("writes", supervised).pipe(
    Effect.map((outcome) => expect(outcome).toBe("orchestration_error")),
    Effect.provide(
      probeServer(
        Layer.mock(ThreadManagement.ThreadManagementService)(
          threadRecordsFromShell((threadId) =>
            Effect.fail(new OrchestratorProjectionError({ threadId, cause: "unreadable" })),
          ),
        ),
      ),
    ),
  ),
);

const box = EnvironmentId.make("environment-box");
const here = EnvironmentId.make("environment");
const linkedProbe = {
  ...probe,
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
  }),
};
const LinkedProbeToolkit = Toolkit.make(
  Tool.make("reads", linkedProbe),
  Tool.make("writes", linkedProbe),
  Tool.make("writes_with_capability", linkedProbe),
  Tool.make("writes_threads", linkedProbe),
  Tool.make("writes_threads_full_access", linkedProbe),
  Tool.make("starts_threads", linkedProbe),
  Tool.make("writes_environment", linkedProbe),
);
/** Runs here, and tells whether `environmentId` reached the handler. */
const ranHere = <P extends object>(params: P) =>
  Effect.succeed({ ran: "environmentId" in params ? "saw environmentId" : "here" });

const linkedProbeServer = McpHttpServer.toolkitRegistration(
  LinkedProbeToolkit,
  McpToolAccess.toLayer(LinkedProbeToolkit, {
    reads: McpToolAccess.reads(ranHere),
    writes: McpToolAccess.writes(ranHere),
    writes_with_capability: McpToolAccess.writesWithCapability(ranHere),
    writes_threads: McpToolAccess.writesThreads((input) => [input.threadId], ranHere),
    writes_threads_full_access: McpToolAccess.writesThreads((input) => [input.threadId], ranHere, {
      caller: (caller) => assertFullAccess(caller, "Needs full access."),
    }),
    starts_threads: McpToolAccess.startsThreads((input) => input, ranHere, "stamped"),
    writes_environment: McpToolAccess.writesEnvironment(ranHere),
  }),
).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(
    Layer.mock(ThreadManagement.ThreadManagementService)(
      threadRecordsFromShell((threadId) => Effect.succeed(shells.get(threadId) ?? null)),
    ),
  ),
  // Stands in for the linked environment, answering with where the call went.
  Layer.provide(
    Layer.mock(PeerForwarding.PeerForwarding)({
      call: (_scope, tool, environmentId) =>
        Effect.succeed({ ran: `${tool.name} in ${environmentId}` } as never),
    }),
  ),
);

it.effect.each([
  ["reads", supervised, { environmentId: box }, "reads in environment-box"],
  ["reads", supervised, { environmentId: here }, "here"],
  ["reads", supervised, {}, "here"],

  // The caller is checked here before anything goes.
  ["writes", readOnlyClient, { environmentId: box }, "capability_denied"],
  ["writes", ended, { environmentId: box }, "parent_not_active"],
  ["writes", supervised, { environmentId: box }, "writes in environment-box"],
  ["writes_with_capability", readOnlyClient, { environmentId: box }, "capability_denied"],
  [
    "starts_threads",
    plan,
    { environmentId: box, interactionMode: "default" },
    "interaction_mode_escalation_denied",
  ],
  ["starts_threads", plan, { environmentId: box }, "starts_threads in environment-box"],
  ["writes_environment", supervised, { environmentId: box }, "capability_denied"],
  [
    "writes_environment",
    fullAccess,
    { environmentId: box },
    "writes_environment in environment-box",
  ],
  ["writes_environment", fullAccess, { environmentId: here }, "here"],

  // A thread id names a thread where the call runs, and is checked there.
  [
    "writes_threads",
    supervised,
    { environmentId: box, threadId: fullAccessThreadId },
    "writes_threads in environment-box",
  ],
  [
    "writes_threads",
    supervised,
    { environmentId: here, threadId: fullAccessThreadId },
    "runtime_mode_escalation_denied",
  ],
  // Its own caller check runs here first, ahead of the thread checks.
  [
    "writes_threads_full_access",
    supervised,
    { environmentId: box, threadId: fullAccessThreadId },
    "capability_denied",
  ],
  [
    "writes_threads_full_access",
    supervised,
    { environmentId: here, threadId: fullAccessThreadId },
    "capability_denied",
  ],
  [
    "writes_threads_full_access",
    fullAccess,
    { environmentId: box, threadId: fullAccessThreadId },
    "writes_threads_full_access in environment-box",
  ],
] as const)("a linked %s from %o with %o: %s", ([tool, scope, args, expected]) =>
  call(tool, scope, args).pipe(
    Effect.map((outcome) => expect(outcome).toBe(expected)),
    Effect.provide(linkedProbeServer),
  ),
);

it.effect("refuses a linked environment to a tool that acts as its calling thread", () =>
  Effect.gen(function* () {
    const CallerToolkit = Toolkit.make(
      Tool.make("acts_as_caller", linkedProbe).annotate(
        McpSchema.EnabledWhen,
        McpInvocationContext.hiddenFromOutsideClients,
      ),
    );
    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(
        McpToolAccess.toLayer(CallerToolkit, {
          acts_as_caller: McpToolAccess.actsAsCaller(ranHere),
        }),
      ),
    ).pipe(Effect.scoped, Effect.exit);
    expect(Exit.isFailure(built) && Cause.hasDies(built.cause)).toBe(true);
  }),
);

/** The link a tool returns for a thread, to a T3.CodeShip caller or to `client`. */
const linkTo = (
  environmentId: EnvironmentId,
  threadId: ThreadId,
  client?: McpInvocationContext.McpClientCaller,
) => McpInvocationContext.threadLinkFor({ environmentId, client }, threadId);
const outsideClient: McpInvocationContext.McpInvocationScope = {
  ...supervisedClient,
  client: { ...supervisedClient.client!, hostedAppUrl: "https://laptop.example" },
};
// Ids are taken as written: escapes and slashes are part of them.
const writtenThreadId = ThreadId.make("mcp:odd/thread%3A1");

const threadsNamed = (params: object) =>
  ["threadId", "targetThreadId"]
    .flatMap((key) => (key in params ? [String(params[key as keyof typeof params])] : []))
    .join(" ");
const threadLinkProbe = {
  ...probe,
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    targetThreadId: Schema.optional(ThreadId),
  }),
};
const ThreadLinkProbeToolkit = Toolkit.make(
  Tool.make("routed", threadLinkProbe),
  Tool.make("here_only", { ...probe, parameters: Schema.Struct({ threadId: ThreadId }) }),
);
const threadLinkProbeServer = McpHttpServer.toolkitRegistration(
  ThreadLinkProbeToolkit,
  McpToolAccess.toLayer(ThreadLinkProbeToolkit, {
    routed: McpToolAccess.reads((params) =>
      Effect.succeed({ ran: `here: ${threadsNamed(params)}` }),
    ),
    here_only: McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (params) => Effect.succeed({ ran: `here: ${threadsNamed(params)}` }),
    ),
  }),
).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(
    Layer.mock(ThreadManagement.ThreadManagementService)(
      threadRecordsFromShell((threadId) => Effect.succeed(shells.get(threadId) ?? null)),
    ),
  ),
  Layer.provide(
    Layer.mock(PeerForwarding.PeerForwarding)({
      call: (_scope, _tool, environmentId, params) =>
        Effect.succeed({
          ran: `${environmentId}: ${threadsNamed(params as Record<string, unknown>)}`,
        } as never),
    }),
  ),
);

it.effect.each([
  ["routed", supervised, { threadId: linkTo(here, planThreadId) }, "here: thread:plan"],
  [
    "routed",
    supervised,
    { threadId: linkTo(here, planThreadId).slice(1, -1) },
    "here: thread:plan",
  ],
  [
    "routed",
    supervised,
    { threadId: `[Plan](${linkTo(here, planThreadId).slice(1, -1)})` },
    "here: thread:plan",
  ],
  ["routed", supervised, { threadId: "t3-thread://v1/thread:plan" }, "here: thread:plan"],
  ["routed", supervised, { threadId: planThreadId }, "here: thread:plan"],
  ["routed", supervised, { threadId: linkTo(box, writtenThreadId) }, `${box}: ${writtenThreadId}`],
  [
    "routed",
    supervised,
    { environmentId: box, threadId: linkTo(box, planThreadId) },
    `${box}: thread:plan`,
  ],
  [
    "routed",
    supervised,
    { threadId: linkTo(box, planThreadId), targetThreadId: endedThreadId },
    `${box}: thread:plan thread:ended`,
  ],
  [
    "routed",
    supervised,
    { environmentId: here, threadId: linkTo(box, planThreadId) },
    "invalid_request",
  ],
  [
    "routed",
    supervised,
    { threadId: linkTo(here, planThreadId), targetThreadId: linkTo(box, endedThreadId) },
    "invalid_request",
  ],
  ["routed", supervised, { threadId: "t3-thread://v2/environment" }, "invalid_request"],
  [
    "routed",
    supervised,
    { threadId: "<t3-thread://v3/environment/thread:plan>" },
    "invalid_request",
  ],
  // An outside client gets a web link to the thread, and passes that back.
  [
    "routed",
    outsideClient,
    { threadId: linkTo(here, planThreadId, outsideClient.client) },
    "here: thread:plan",
  ],
  [
    "routed",
    outsideClient,
    { threadId: linkTo(box, writtenThreadId, outsideClient.client) },
    `${box}: ${writtenThreadId}`,
  ],
  ["here_only", supervised, { threadId: linkTo(here, planThreadId) }, "here: thread:plan"],
  // The thread the link names is the one the access checks hold to the caller's modes.
  [
    "here_only",
    supervised,
    { threadId: linkTo(here, fullAccessThreadId) },
    "runtime_mode_escalation_denied",
  ],
  ["here_only", supervised, { threadId: linkTo(box, planThreadId) }, "invalid_request"],
] as const)("a thread link to %s from %o with %o: %s", ([tool, scope, args, expected]) =>
  call(tool, scope, args).pipe(
    Effect.map((outcome) => expect(outcome).toBe(expected)),
    Effect.provide(threadLinkProbeServer),
  ),
);

const failureMessage = (tool: string, args: Record<string, unknown>) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: tool, arguments: args })),
    Effect.map(({ content }) => (content[0]?.type === "text" ? JSON.parse(content[0].text) : {})),
    Effect.provideService(McpInvocationContext.McpInvocationContext, supervised),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
    Effect.provide(threadLinkProbeServer),
  );

it.effect(
  "a thread link it cannot follow says which id to pass, never that the thread is gone",
  () =>
    Effect.gen(function* () {
      expect(
        yield* failureMessage("here_only", { threadId: linkTo(box, planThreadId) }),
      ).toMatchObject({
        code: "invalid_request",
        message: `threadId links thread thread:plan on environment ${box}, but here_only works only on this environment's threads.`,
      });
      expect(
        yield* failureMessage("routed", { threadId: "t3-thread://v2/environment" }),
      ).toMatchObject({
        code: "invalid_request",
        message: "threadId is a thread link that names no thread. Pass the thread id instead.",
      });
    }),
);

const threadTools = MCP_TOOLKITS.flatMap((toolkit): ReadonlyArray<Tool.Any> =>
  Object.values(toolkit.tools),
).filter((tool) => McpToolAccess.threadParameters(tool).length > 0);

// A tool without parameters takes Record<string, never>, whose `never` would match ThreadId.
type ThreadParameterKinds<P> = {
  [Key in keyof P as string extends Key ? never : Key]-?: NonNullable<P[Key]> extends ThreadId
    ? Key
    : never;
};
type ThreadParameterNames<P> = ThreadParameterKinds<P>[keyof ThreadParameterKinds<P>];
// Per toolkit: a union of their tool maps shares no key, so it would name nothing.
type MisnamedThreadParameters<Tools> = Tools extends unknown
  ? {
      [Name in keyof Tools]: Exclude<
        ThreadParameterNames<Tool.Parameters<Tools[Name]>>,
        "threadId" | `${string}ThreadId`
      >;
    }[keyof Tools]
  : never;
type NamesEveryThreadParameter<Tools> = [MisnamedThreadParameters<Tools>] extends [never]
  ? true
  : never;
const misnamedThreadTool = Tool.make("misnamed", { parameters: Schema.Struct({ chat: ThreadId }) });

it("finds every thread parameter of every tool by its name", () => {
  // A thread parameter named otherwise would take links unresolved; this fails the build.
  const named: NamesEveryThreadParameter<(typeof MCP_TOOLKITS)[number]["tools"]> = true;
  // @ts-expect-error a ThreadId parameter outside the naming rule
  const misnamed: NamesEveryThreadParameter<
    (typeof ThreadLinkProbeToolkit)["tools"] | { misnamed: typeof misnamedThreadTool }
  > = true;
  expect([named, misnamed]).toEqual([true, true]);
  expect(threadTools.map((tool) => tool.name)).toEqual(
    expect.arrayContaining([
      "t3_thread_read",
      "t3_thread_send",
      "t3_thread_wait",
      "t3_thread_interrupt",
      "t3_thread_send_attachments",
      "t3_thread_transfer",
      "terminal_read",
      "link_pull_request",
      "t3_worktree_list",
    ]),
  );
});

/**
 * Each real thread tool's own thread parameters, routing and failure schema, behind a handler
 * that answers with the ids it was given: every handler layer comes from `McpToolAccess.toLayer`.
 */
const threadToolProbe = (tool: Tool.Any) => {
  const fields = (
    tool.parametersSchema as unknown as Schema.Struct<Record<string, Schema.Codec<unknown>>>
  ).fields;
  const keys = McpToolAccess.threadParameters(tool);
  const routes = fields.environmentId === OrchestratorMcpEnvironmentTarget;
  const picked = Object.fromEntries(
    Object.entries(fields).filter(
      ([key]) => keys.includes(key) || (routes && key === "environmentId"),
    ),
  );
  const ProbeToolkit = Toolkit.make(
    Tool.make(tool.name, {
      parameters: Schema.Struct(picked),
      success: Schema.Struct({ ran: Schema.String }),
      failure: tool.failureSchema as Schema.Codec<unknown>,
      failureMode: "return",
      dependencies: [
        McpInvocationContext.McpInvocationContext,
        ThreadManagement.ThreadManagementService,
      ],
    }),
  );
  const echo = McpToolAccess.reads((params: Record<string, unknown>) =>
    Effect.succeed({ ran: `here: ${keys.map((key) => params[key]).join(" ")}` }),
  );
  const server = McpHttpServer.toolkitRegistration(
    ProbeToolkit,
    McpToolAccess.toLayer(ProbeToolkit, { [tool.name]: echo } as never),
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    // The cast handler map hides this requirement from the type checker.
    Layer.provide(liveThreadsLayer),
    Layer.provide(
      Layer.mock(PeerForwarding.PeerForwarding)({
        call: (_scope, _tool, environmentId, params) =>
          Effect.succeed({
            ran: `${environmentId}: ${keys.map((key) => (params as Record<string, unknown>)[key]).join(" ")}`,
          } as never),
      }),
    ),
  );
  const every = (value: string) => Object.fromEntries(keys.map((key) => [key, value]));
  const named = (environmentId: EnvironmentId) =>
    `${environmentId === here ? "here" : environmentId}: ${keys.map(() => planThreadId).join(" ")}`;
  return { server, routes, every, named };
};

it.effect.each(threadTools.map((tool) => [tool.name, tool] as const))(
  "%s takes the link a tool returned for each thread it names",
  ([name, tool]) => {
    const { server, routes, every, named } = threadToolProbe(tool);
    const outcome = (args: Record<string, unknown>) => call(name, supervised, args);
    return Effect.gen(function* () {
      expect(yield* outcome(every(linkTo(here, planThreadId)))).toBe(named(here));
      expect(yield* outcome(every(linkTo(here, planThreadId).slice(1, -1)))).toBe(named(here));
      expect(yield* outcome(every(linkTo(box, planThreadId)))).toBe(
        routes ? named(box) : "invalid_request",
      );
      expect(yield* outcome(every("t3-thread://v2/environment"))).toBe("invalid_request");
    }).pipe(Effect.provide(server));
  },
);

it.effect("hides a thread-bound tool when an outside client calls it by name", () =>
  call("acts_as_caller", fullAccessClient).pipe(
    Effect.flip,
    Effect.map((error) =>
      expect(error).toMatchObject({ message: "Tool 'acts_as_caller' not found" }),
    ),
    Effect.provide(probeServer(liveThreadsLayer)),
  ),
);

// Discovery hides these tools. The handler must refuse on its own if that ever changes.
it.effect.each(["reads_as_caller", "acts_as_caller"] as const)(
  "%s refuses an outside client behind discovery",
  (tool) =>
    Effect.gen(function* () {
      const built = yield* ProbeToolkit;
      const { result } = yield* built
        .handle(tool, {})
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
      expect(result).toMatchObject({ code: "thread_credential_required" });
    }).pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerProbeHandlers)),
      Effect.provideService(McpInvocationContext.McpInvocationContext, fullAccessClient),
      Effect.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
    ),
);

it.effect("refuses to build a thread-bound tool that outside clients would be offered", () =>
  Effect.gen(function* () {
    const CallerToolkit = Toolkit.make(Tool.make("reads_as_caller", probe));
    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(
        McpToolAccess.toLayer(CallerToolkit, {
          reads_as_caller: McpToolAccess.readsAsCaller(() => ran),
        }),
      ),
    ).pipe(Effect.scoped, Effect.exit);
    expect(Exit.isFailure(built) && Cause.pretty(built.cause)).toContain(
      "reads_as_caller acts as its calling thread",
    );
  }),
);

it.effect("requires peer-only discovery for reciprocal link requests", () =>
  Effect.gen(function* () {
    const toolkit = Toolkit.make(
      Tool.make("link_back", {
        ...probe,
        parameters: Schema.Struct({ environmentId: EnvironmentId }),
      }),
    );
    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(
        McpToolAccess.toLayer(toolkit, {
          link_back: McpToolAccess.linksBack(() => ran),
        }),
      ),
    ).pipe(Effect.scoped, Effect.exit);
    expect(Exit.isFailure(built) && Cause.pretty(built.cause)).toContain(
      "link_back may only be offered to an authenticated peer link",
    );
  }),
);
