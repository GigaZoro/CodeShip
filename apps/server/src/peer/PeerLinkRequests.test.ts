import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  type PeerLinkBackOutcome,
  type PeerLinkCreateInput,
  PEER_LINK_AGENTS_ONLY_NOTE,
} from "@t3tools/contracts/peerLink";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import { buildBoundedThreadStreamSnapshot } from "../orchestration-v2/ThreadStream.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as SharedSettings from "../sharedSettings/SharedSettings.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinkBack from "./PeerLinkBack.ts";
import * as PeerLinkRequests from "./PeerLinkRequests.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { SettlementRequests } from "./SettlementRequests.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  retryProbesAtOnce,
  servePeer,
  type ServedPeer,
} from "./PeerLinks.testkit.ts";
import * as CommandRunner from "../commandRunner/CommandRunner.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";

// The laptop's agent asks the user to link the box. The laptop is its real
// orchestrator and toolkit; the box is its real descriptor and MCP OAuth on a
// socket. The user's answer goes through PeerLinkRequests, as the card's does.

// The user's own session answers the card, so it holds every scope a link back could grant.
const OWNER = { scopes: AuthEnvironmentScope.literals };

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const threadId = ThreadId.make("thread:laptop");
const runId = RunId.make("run:laptop");
const rootNode = NodeId.make("node:laptop:root");

/** The box needs no tools of its own: linking only signs in to its /mcp. */
const NoTools = Toolkit.make(
  Tool.make("noop", {
    success: Schema.Struct({}),
    failure: OrchestratorMcpFailure,
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagement.ThreadManagementService,
    ],
  }),
);
const serveBox = servePeer(
  box,
  McpHttpServer.toolkitRegistration(
    NoTools,
    McpToolAccess.toLayer(NoTools, { noop: McpToolAccess.reads(() => Effect.succeed({})) }),
  ),
);

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "peer-link-requests", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "peer-link-requests", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: laptop.environmentId,
  requestNamespace: "provider-session:laptop",
  thread: {
    threadId,
    providerSessionId: "provider-session:laptop",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** A real orchestrator and links; the wrapper can hold a link in progress. */
const makeLaptopWith = (
  wrapLinks?: (links: PeerLinks.PeerLinks["Service"]) => PeerLinks.PeerLinks["Service"],
) =>
  Effect.gen(function* () {
    const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
    const answering =
      wrapLinks === undefined
        ? linking
        : Context.add(
            linking,
            PeerLinks.PeerLinks,
            wrapLinks(Context.get(linking, PeerLinks.PeerLinks)),
          );
    // The orchestrator's own database, apart from the one links are kept in.
    const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
    const layerDatabase = Layer.succeedContext(database);
    const layerOrchestrator = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "peer-link-requests" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ).pipe(
      Layer.provide(
        Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: () => Effect.void,
          take: Effect.never,
        }),
      ),
    );
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    );
    const linkAsked = yield* Ref.make<ReadonlyArray<PeerLinkCreateInput>>([]);
    const backOutcome = yield* Ref.make<PeerLinkBackOutcome | undefined>(undefined);
    const peerLinks = Context.get(answering, PeerLinks.PeerLinks);
    const layerLinkBack = Layer.succeed(
      PeerLinkBack.PeerLinkBack,
      PeerLinkBack.PeerLinkBack.of({
        link: ({ reverse, ...input }) =>
          Ref.update(linkAsked, (asked) => [
            ...asked,
            { ...input, ...(reverse ? { reverse } : {}) },
          ]).pipe(
            Effect.andThen(peerLinks.link(input)),
            Effect.zipWith(Ref.get(backOutcome), (linked, back) =>
              reverse === undefined
                ? linked
                : {
                    ...linked,
                    back: back ?? ({ status: "linked", access: reverse.access } as const),
                  },
            ),
          ),
        accept: () => Effect.die("unused"),
      }),
    );
    const layerHere = Layer.merge(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerThreadToolkit.pipe(
        Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
        Layer.provide(Layer.mock(SettlementRequests)({})),
      ),
    ).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(PeerLinkRequests.layer),
      Layer.provide(layerLinkBack),
      Layer.provide(MemoryAdmission.layerTest()),
      Layer.provide(Layer.mock(CommandRunner.CommandRunner)({})),
      Layer.provide(Layer.mock(SharedSettings.SharedSettings)({})),
      Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
      Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
      Layer.provide(Layer.succeedContext(answering)),
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(layerThreads),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
          Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        ),
      ),
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-link-requests-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.provide(NodeServices.layer),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    const server = Context.get(here, McpServer.McpServer);
    return {
      links: peerLinks,
      linkAsked,
      backOutcome,
      linksSql: Context.get(linking, SqlClient.SqlClient),
      requests: Context.get(here, PeerLinkRequests.PeerLinkRequests),
      orchestrator: Context.get(here, Orchestrator.OrchestratorV2),
      sink: Context.get(here, EventSink.EventSinkV2),
      receipts: Context.get(here, CommandReceiptStore.CommandReceiptStoreV2),
      projections: Context.get(here, ProjectionStore.ProjectionStoreV2),
      sql: Context.get(database, SqlClient.SqlClient),
      call: (args: Record<string, unknown>, callScope = scope, name = "t3_environment_link") =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, callScope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          ),
    };
  });
const makeLaptop = makeLaptopWith();
type Laptop = Effect.Success<typeof makeLaptop>;

/** The laptop's thread, mid-turn when its agent asks, in `runtimeMode`. */
const seedThread = (
  a: Laptop,
  runtimeMode: RuntimeMode = "full-access",
  linkOrigin?: { readonly sessionId: string; readonly label: string },
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider-thread:laptop");
    yield* a.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop"),
      threadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Laptop",
      modelSelection,
      runtimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...(linkOrigin === undefined ? {} : { linkOrigin }),
    });
    yield* a.sink.write({
      commandId: CommandId.make("command:seed:laptop"),
      events: [
        {
          id: EventId.make("event:seed-provider-thread"),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: rootNode,
            nativeThreadRef: { driver, nativeId: "native:laptop", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:seed-node"),
          type: "node.updated",
          threadId,
          runId,
          nodeId: rootNode,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: rootNode,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId: rootNode,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make("event:seed-run"),
          type: "run.updated",
          threadId,
          runId,
          nodeId: rootNode,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make("message:seed-user"),
            rootNodeId: rootNode,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
  });

const cardOf = (a: Laptop) =>
  a.orchestrator
    .getThreadProjection(threadId)
    .pipe(
      Effect.map((projection) => projection.turnItems.find((item) => item.type === "link_request")),
    );

/** The open card the agent's call left, as the user's client sees it. */
const pendingCard = (a: Laptop) =>
  Effect.gen(function* () {
    const card = yield* cardOf(a);
    expect(card).toMatchObject({ status: "waiting", linkStatus: "pending" });
    return card as Extract<NonNullable<typeof card>, { readonly type: "link_request" }>;
  });

/** The outcome notifications the thread received: what the agent reads and the user sees. */
const outcomeMessages = (a: Laptop) =>
  a.orchestrator.getThreadProjection(threadId).pipe(
    Effect.map((projection) => ({
      messages: projection.messages.filter((message) => message.notification !== undefined),
      items: projection.turnItems.filter((item) => item.type === "notification"),
    })),
  );

/** The agent's turn ends; the card outlives it. */
const endRun = (a: Laptop) =>
  Effect.gen(function* () {
    const projection = yield* a.orchestrator.getThreadProjection(threadId);
    const run = projection.runs.find((candidate) => candidate.id === runId)!;
    const now = yield* DateTime.now;
    yield* a.sink.write({
      commandId: CommandId.make("command:end-run:laptop"),
      events: [
        {
          id: EventId.make("event:end-run"),
          type: "run.updated",
          threadId,
          runId,
          nodeId: rootNode,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: { ...run, status: "completed", completedAt: now },
        },
      ],
    });
  });

/** A steer restarts the agent's turn: its run gets a new root node. */
const restartRun = (a: Laptop) =>
  Effect.gen(function* () {
    const projection = yield* a.orchestrator.getThreadProjection(threadId);
    const run = projection.runs.find((candidate) => candidate.id === runId)!;
    const node = projection.nodes.find((candidate) => candidate.id === rootNode)!;
    const restarted = NodeId.make("node:laptop:root:2");
    const now = yield* DateTime.now;
    yield* a.sink.write({
      commandId: CommandId.make("command:restart-run:laptop"),
      events: [
        {
          id: EventId.make("event:restart-node"),
          type: "node.updated",
          threadId,
          runId,
          nodeId: restarted,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: { ...node, id: restarted, rootNodeId: restarted, startedAt: now },
        },
        {
          id: EventId.make("event:restart-run"),
          type: "run.updated",
          threadId,
          runId,
          nodeId: restarted,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: { ...run, rootNodeId: restarted },
        },
      ],
    });
  });

/** What `request` records for a new card, as if it read the run before anything changed. */
const recordPendingCard = (a: Laptop, key: string) =>
  a.orchestrator.dispatch({
    type: "link_request.record",
    commandId: CommandId.make(`command:pending:${key}`),
    threadId,
    runId,
    nodeId: rootNode,
    turnItemId: TurnItemId.make(`turn-item:link-request:${key}`),
    reason: "",
    linkStatus: "pending",
  });

/**
 * Every row of every table in the laptop's database, as text, to scan for
 * anything leaked: events, projections, receipts and outbox alike.
 */
const storedText = (a: Laptop) =>
  Effect.gen(function* () {
    const tables = yield* a.sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
    `;
    const rows = yield* Effect.forEach(tables, ({ name }) =>
      a.sql.unsafe<Record<string, unknown>>(`SELECT * FROM "${name}"`),
    );
    const text = rows
      .flat()
      .map((row) => JSON.stringify(row))
      .join("\n");
    // The scan saw the card itself, so it read what the thread recorded.
    expect(text).toContain("link_request");
    return text;
  });

const errorOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const withBoth = <A, E, R>(body: (a: Laptop, b: ServedPeer) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      return yield* body(a, b);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest));

it.effect("the agent asks without waiting, and the user links the box after its turn ended", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      const asked = yield* a.call({
        url: b.url,
        reason: "Run the suite on the box.",
        requestedAccess: "approval-required",
        clientRequestId: "link-box",
      });
      const card = yield* pendingCard(a);
      // The call returns at once: no tool call outlives a provider's timeout.
      expect(asked.isError).toBe(false);
      expect(asked.structuredContent).toEqual({ status: "pending", turnItemId: card.id });
      expect(card).toMatchObject({
        url: b.url,
        reason: "Run the suite on the box.",
        requestedAccess: "approval-required",
      });
      // Anything can answer at an address as the box, so the card names no machine.
      expect(card.environmentId).toBeUndefined();
      expect(card.label).toBeUndefined();
      // The agent waits on the user, so the thread asks for input.
      expect((yield* a.orchestrator.getThreadShell(threadId))?.pendingRuntimeRequest).toMatchObject(
        { kind: "user_input" },
      );

      for (const secretStatus of ["pending", "saved"] as const) {
        yield* a.orchestrator.dispatch({
          type: "secret_request.record",
          commandId: CommandId.make("command:secret-" + secretStatus),
          threadId,
          runId,
          nodeId: rootNode,
          turnItemId: TurnItemId.make("turn-item:snoozed-secret"),
          label: "Credential",
          reason: "Connect",
          secretStatus,
        });
        if (secretStatus === "pending") {
          yield* a.orchestrator.dispatch({
            type: "thread.snooze",
            commandId: CommandId.make("command:snooze-secret"),
            threadId,
            snoozedUntil: "2099-01-01T00:00:00.000Z",
          });
          expect((yield* a.projections.getThread(threadId)).snoozedUntil).not.toBeNull();
        } else {
          expect((yield* a.projections.getThread(threadId)).snoozedUntil).toBeNull();
        }
      }

      // The agent ends its turn; the card stays answerable, and the thread still asks.
      yield* endRun(a);
      expect(yield* cardOf(a)).toMatchObject({ status: "waiting", linkStatus: "pending" });
      expect((yield* a.orchestrator.getThreadShell(threadId))?.pendingRuntimeRequest).toMatchObject(
        { kind: "user_input" },
      );
      expect(
        ProjectionStore.threadShellFromProjection(
          yield* a.orchestrator.getThreadProjection(threadId),
        ).pendingRuntimeRequest,
      ).toMatchObject({ kind: "user_input" });
      expect(yield* a.projections.getSettlementCandidates(threadId)).toEqual([]);

      // Once the user writes in the thread again, the card stops asking but stays answerable.
      const wroteAt = DateTime.add(card.startedAt!, { seconds: 1 });
      yield* a.sink.write({
        commandId: CommandId.make("command:user-writes:laptop"),
        events: [
          {
            id: EventId.make("event:user-writes"),
            type: "message.updated",
            threadId,
            occurredAt: wroteAt,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: MessageId.make("message:user-writes"),
              threadId,
              runId: null,
              nodeId: null,
              role: "user",
              text: "Something else",
              attachments: [],
              streaming: false,
              createdAt: wroteAt,
              updatedAt: wroteAt,
            },
          },
        ],
      });
      expect((yield* a.orchestrator.getThreadShell(threadId))?.pendingRuntimeRequest).toBeNull();
      expect(
        ProjectionStore.threadShellFromProjection(
          yield* a.orchestrator.getThreadProjection(threadId),
        ).pendingRuntimeRequest,
      ).toBeNull();
      expect(
        (yield* a.projections.getSettlementCandidates(threadId)).map((thread) => thread.id),
      ).toEqual([threadId]);
      expect(yield* cardOf(a)).toMatchObject({ status: "waiting", linkStatus: "pending" });

      yield* a.orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("command:snooze-link"),
        threadId,
        snoozedUntil: "2099-01-01T00:00:00.000Z",
      });
      expect((yield* a.projections.getThread(threadId)).snoozedUntil).not.toBeNull();

      // The user's client mints a code on the box and picks more than the agent suggested.
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.requests.answer(
        {
          threadId,
          turnItemId: card.id,
          answer: { type: "link", urls: [b.url], access: "auto", pairingCode: pairing.credential },
        },
        OWNER,
      );

      expect((yield* a.projections.getThread(threadId)).snoozedUntil).toBeNull();

      const link = yield* a.links.get(box.environmentId);
      expect(Option.getOrUndefined(link)?.access).toBe("auto");
      expect(yield* cardOf(a)).toMatchObject({
        status: "completed",
        linkStatus: "linked",
        linkedEnvironmentId: box.environmentId,
        linkedLabel: "Box",
        linkedAccess: "auto",
      });
      expect((yield* b.linkedSessions).length).toBe(1);

      // The agent hears it as a notification in its thread, not a user message.
      const { messages, items } = yield* outcomeMessages(a);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        role: "user",
        createdBy: "agent",
        creationSource: "server",
        notification: { outcome: "completed", summary: "Linked Box" },
      });
      expect(messages[0]!.text).toContain(box.environmentId);
      expect(messages[0]!.text).toContain("auto");
      expect(messages[0]!.text).toContain(PEER_LINK_AGENTS_ONLY_NOTE);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ type: "notification", summary: "Linked Box" });

      // The code appears in nothing the thread recorded or the agent received.
      expect(yield* storedText(a)).not.toContain(pairing.credential);

      // A card is answered once.
      const again = yield* a.requests
        .answer({ threadId, turnItemId: card.id, answer: { type: "decline" } }, OWNER)
        .pipe(Effect.flip);
      expect(again.reason).toBe("already_answered");

      // A retry that lost the first result gets the card's outcome, and records nothing.
      const before = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.length;
      const retried = yield* a.call({ url: b.url, clientRequestId: "link-box" });
      expect(retried.structuredContent).toEqual({
        status: "linked",
        environmentId: box.environmentId,
        label: "Box",
        access: "auto",
        note: PEER_LINK_AGENTS_ONLY_NOTE,
      });
      expect((yield* a.orchestrator.getThreadProjection(threadId)).turnItems).toHaveLength(before);
      expect((yield* outcomeMessages(a)).messages).toHaveLength(1);
    }),
  ),
);

it.effect("three requests after unlink survive later tool activity and a bounded reconnect", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* linkTo(a.links, b);
      const unlinked = yield* a.call(
        { environmentId: box.environmentId },
        undefined,
        "t3_environment_unlink",
      );
      expect(unlinked.isError).toBe(false);
      expect(Option.isNone(yield* a.links.get(box.environmentId))).toBe(true);

      const hints = ["Box", "Desktop", "Laptop"];
      for (const hint of hints) {
        const result = yield* a.call({
          hint,
          clientRequestId: hint,
          requestedAccess: "full-access",
        });
        expect(result.structuredContent).toMatchObject({ status: "pending" });
      }

      const now = yield* DateTime.now;
      const { turnItems } = yield* a.orchestrator.getThreadProjection(threadId);
      const last = turnItems.at(-1)!;
      yield* a.sink.write({
        commandId: CommandId.make("command:later-tool-results"),
        events: Array.from({ length: 4 }, (_, index) => {
          const id = `later-tool-${index}`;
          return {
            id: EventId.make(`event:${id}`),
            type: "turn-item.updated" as const,
            threadId,
            runId,
            nodeId: rootNode,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(id),
              type: "dynamic_tool" as const,
              threadId,
              runId,
              nodeId: rootNode,
              providerThreadId: last.providerThreadId ?? null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: last.ordinal + index + 1,
              status: "completed" as const,
              title: null,
              toolName: "later_tool",
              input: {},
              output: {},
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          };
        }),
      });
      yield* endRun(a);
      const snapshot = buildBoundedThreadStreamSnapshot(
        yield* a.orchestrator.getThreadSnapshotWindow(threadId, { rowLimit: 2 }),
      );
      const retained = snapshot.projection.turnItems.flatMap((item) =>
        item.type === "link_request" && item.linkStatus === "pending" ? [item] : [],
      );
      expect(retained.map((item) => item.hint)).toEqual(hints);
      expect((yield* a.requests.listPending).map((item) => item.id)).toEqual(
        retained.map((item) => item.id),
      );
      const listed = yield* a.call({ action: "list" }, undefined, "t3_pending_request");
      expect(listed.structuredContent).toEqual({
        requestIds: [],
        linkRequests: retained.map(({ id }) => ({ turnItemId: id, status: "pending" })),
      });
      yield* a.requests.answer(
        { threadId, turnItemId: retained[0]!.id, answer: { type: "decline" } },
        OWNER,
      );
      expect((yield* a.requests.listPending).map((item) => item.hint)).toEqual(hints.slice(1));

      const rewound = (yield* a.orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.id === runId,
      )!;
      yield* a.sink.write({
        commandId: CommandId.make("command:rewind-fixture"),
        events: [
          {
            id: EventId.make("event:rewind-fixture"),
            type: "run.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: { ...rewound, status: "rolled_back" },
          },
        ],
      });
      expect(yield* a.requests.listPending).toEqual([]);
      expect((yield* a.orchestrator.getThreadShell(threadId))?.pendingRuntimeRequest).toBeNull();
      expect(
        (yield* a.call({ action: "list" }, undefined, "t3_pending_request")).structuredContent,
      ).toEqual({ requestIds: [] });
      expect(
        buildBoundedThreadStreamSnapshot(
          yield* a.orchestrator.getThreadSnapshotWindow(threadId, { rowLimit: 2 }),
        ).projection.turnItems.some((item) => item.type === "link_request"),
      ).toBe(false);
      expect(
        (yield* a.requests
          .answer({ threadId, turnItemId: retained[1]!.id, answer: { type: "decline" } }, OWNER)
          .pipe(Effect.flip)).reason,
      ).toBe("not_found");
    }),
  ),
);

it.effect("a retry of a pending request returns pending and shows no second card", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      const first = yield* a.call({ url: b.url, clientRequestId: "link-box" });
      const retried = yield* a.call({ url: b.url, clientRequestId: "link-box" });
      expect(retried.structuredContent).toEqual(first.structuredContent);
      const cards = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.filter(
        (item) => item.type === "link_request",
      );
      expect(cards).toHaveLength(1);
    }),
  ),
);

it.effect("a command receipt without a visible card returns a tool error", () =>
  withBoth((a) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      const key = "receipt-without-card";
      const id = `turn-item:link-request:${encodeURIComponent(threadId)}:${encodeURIComponent(scope.requestNamespace)}:${key}`;
      const inserted = yield* a.receipts.insertIfAbsent({
        commandId: CommandId.make(`command:mcp:${id}:pending`),
        threadId,
        commandType: "link_request.record",
        acceptedAt: yield* DateTime.now,
        resultSequence: 0,
        status: "accepted",
        error: null,
      });
      expect(inserted).toBe(true);
      const result = yield* a.call({ hint: "Box", clientRequestId: key });
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: "orchestration_error",
        message: expect.stringContaining("card could not be shown"),
      });
      expect(yield* a.requests.listPending).toEqual([]);
    }),
  ),
);

it.effect("a new MCP credential reusing a clientRequestId gets a card of its own", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      const first = yield* a.call({ url: b.url, clientRequestId: "link" });
      const later = yield* a.call(
        { environmentId: box.environmentId, clientRequestId: "link" },
        {
          ...scope,
          requestNamespace: "provider-session:laptop-2",
          thread: { ...scope.thread!, providerSessionId: "provider-session:laptop-2" },
        },
      );
      expect(later.structuredContent).toMatchObject({ status: "pending" });
      expect(later.structuredContent).not.toEqual(first.structuredContent);
      const cards = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.filter(
        (item) => item.type === "link_request",
      );
      expect(cards).toHaveLength(2);
    }),
  ),
);

it.effect("a declined request links nothing and tells the agent", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* a.call({ url: b.url });
      const card = yield* pendingCard(a);
      yield* a.requests.answer(
        { threadId, turnItemId: card.id, answer: { type: "decline" } },
        OWNER,
      );
      expect(Option.isNone(yield* a.links.get(box.environmentId))).toBe(true);
      expect(yield* cardOf(a)).toMatchObject({ status: "cancelled", linkStatus: "declined" });
      const { messages } = yield* outcomeMessages(a);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        notification: { outcome: "cancelled", summary: `Declined to link ${b.url}` },
      });
      expect(messages[0]!.text).toContain("declined");
    }),
  ),
);

it.effect("stopping the thread closes its open card, which then takes no answer", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* a.call({ url: b.url });
      const card = yield* pendingCard(a);
      yield* a.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:stop:laptop"),
        threadId,
      });
      expect(yield* cardOf(a)).toMatchObject({ status: "cancelled", linkStatus: "cancelled" });
      const late = yield* a.requests
        .answer(
          {
            threadId,
            turnItemId: card.id,
            answer: { type: "link", urls: [b.url], access: "auto", pairingCode: "late-code" },
          },
          OWNER,
        )
        .pipe(Effect.flip);
      expect(late.reason).toBe("already_answered");
      expect(Option.isNone(yield* a.links.get(box.environmentId))).toBe(true);
      // An answer already linking when Stop landed keeps the card closed and wakes nobody.
      yield* a.orchestrator.dispatch({
        type: "link_request.record",
        commandId: CommandId.make("command:late-answer:laptop"),
        threadId,
        runId,
        nodeId: rootNode,
        turnItemId: card.id,
        url: card.url,
        reason: card.reason,
        linkStatus: "declined",
        wake: {
          messageId: MessageId.make("message:late-answer"),
          text: "The user declined.",
          notification: {
            source: { kind: "background_task" },
            outcome: "cancelled",
            summary: "Declined",
          },
        },
      });
      expect(yield* cardOf(a)).toMatchObject({ status: "cancelled", linkStatus: "cancelled" });
      // The user stopped the thread: nothing wakes the agent.
      expect((yield* outcomeMessages(a)).messages).toHaveLength(0);
    }),
  ),
);

it.effect("a request that read the run before Stop shows no card once Stop lands", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* a.call({ url: b.url });
      const open = yield* pendingCard(a);
      yield* a.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:stop:laptop"),
        threadId,
      });
      const late = yield* recordPendingCard(a, "after-stop").pipe(Effect.flip);
      expect(String(late.cause)).toContain("not active");
      const cards = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.filter(
        (item) => item.type === "link_request",
      );
      expect(cards.map((card) => card.id)).toEqual([open.id]);
    }),
  ),
);

it.effect("a card shows up only while its run is going, and takes an answer after", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* a.call({ url: b.url });
      const card = yield* pendingCard(a);
      yield* endRun(a);
      const late = yield* recordPendingCard(a, "after-end").pipe(Effect.flip);
      expect(String(late.cause)).toContain("not active");
      yield* a.requests.answer(
        { threadId, turnItemId: card.id, answer: { type: "decline" } },
        OWNER,
      );
      expect(yield* cardOf(a)).toMatchObject({ linkStatus: "declined" });
    }),
  ),
);

it.effect("a steer that restarts the turn leaves its open card answerable", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* a.call({ url: b.url });
      const card = yield* pendingCard(a);
      yield* restartRun(a);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.requests.answer(
        {
          threadId,
          turnItemId: card.id,
          answer: { type: "link", urls: [b.url], access: "auto", pairingCode: pairing.credential },
        },
        OWNER,
      );
      // The card keeps the node it was asked from, and the agent hears the answer.
      expect(yield* cardOf(a)).toMatchObject({
        linkStatus: "linked",
        nodeId: rootNode,
        linkedEnvironmentId: box.environmentId,
      });
      expect((yield* outcomeMessages(a)).messages).toHaveLength(1);
    }),
  ),
);

it.effect("a slow machine holds up only its own card's answer", () =>
  withBoth((a, b) =>
    Effect.scoped(
      Effect.gen(function* () {
        // A machine that takes the descriptor request and answers when the test says.
        const reached = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const slow = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
        const server = Context.get(slow, HttpServer.HttpServer);
        yield* server.serve(
          Deferred.succeed(reached, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(HttpServerResponse.empty({ status: 404 })),
          ),
        );
        if (server.address._tag === "UnixPathAddress") return yield* Effect.die("expected TCP");
        const slowUrl = `http://127.0.0.1:${server.address.port}`;

        yield* seedThread(a);
        // Recorded directly: asking would probe the slow machine before the answer does.
        const slowCard = { id: TurnItemId.make("turn-item:link-request:slow") };
        yield* a.orchestrator.dispatch({
          type: "link_request.record",
          commandId: CommandId.make("command:pending:slow"),
          threadId,
          runId,
          nodeId: rootNode,
          turnItemId: slowCard.id,
          url: slowUrl,
          reason: "",
          linkStatus: "pending",
        });
        yield* a.call({ url: b.url, clientRequestId: "box" });
        const boxCard = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.find(
          (item) => item.type === "link_request" && item.url === b.url,
        )!;

        const slowAnswer = yield* a.requests
          .answer(
            {
              threadId,
              turnItemId: slowCard.id,
              answer: { type: "link", urls: [slowUrl], access: "auto", pairingCode: "code" },
            },
            OWNER,
          )
          .pipe(retryProbesAtOnce, Effect.forkChild);
        yield* Deferred.await(reached);

        // While the slow machine holds its card, the user answers the other one.
        yield* a.requests.answer(
          { threadId, turnItemId: boxCard.id, answer: { type: "decline" } },
          OWNER,
        );
        const items = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems;
        expect(items.find((item) => item.id === boxCard.id)).toMatchObject({
          linkStatus: "declined",
        });
        expect(items.find((item) => item.id === slowCard.id)).toMatchObject({
          linkStatus: "pending",
        });

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(slowAnswer);
        const failed = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.find(
          (item) => item.id === slowCard.id,
        );
        expect(failed).toMatchObject({ linkStatus: "failed" });
      }),
    ),
  ),
);

it.effect("archiving the thread closes its open card", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* a.call({ url: b.url });
      yield* pendingCard(a);
      yield* endRun(a);
      yield* a.orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive:laptop"),
        threadId,
      });
      expect(yield* cardOf(a)).toMatchObject({ status: "cancelled", linkStatus: "cancelled" });
    }),
  ),
);

it.effect("settling the thread closes its open card, so it no longer reads as asking", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* a.call({ url: b.url });
      yield* pendingCard(a);
      yield* endRun(a);
      yield* a.orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("command:settle:laptop"),
        threadId,
      });
      expect(yield* cardOf(a)).toMatchObject({ status: "cancelled", linkStatus: "cancelled" });
      expect((yield* a.orchestrator.getThreadShell(threadId))?.pendingRuntimeRequest).toBeNull();
    }),
  ),
);

it.effect("a code the box refuses fails the request with its reason, and links nothing", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* a.call({ url: b.url });
      const card = yield* pendingCard(a);
      yield* a.requests.answer(
        {
          threadId,
          turnItemId: card.id,
          answer: {
            type: "link",
            urls: [b.url],
            access: "auto",
            pairingCode: "not-a-real-code",
          },
        },
        OWNER,
      );
      const failed = yield* cardOf(a);
      expect(failed).toMatchObject({ status: "failed", linkStatus: "failed" });
      const reason = failed?.type === "link_request" ? failed.failure : undefined;
      expect(reason?.length).toBeGreaterThan(0);
      const { messages } = yield* outcomeMessages(a);
      expect(messages[0]).toMatchObject({ notification: { outcome: "failed" } });
      expect(messages[0]!.text).toContain(reason);
      expect(Option.isNone(yield* a.links.get(box.environmentId))).toBe(true);
      expect(yield* storedText(a)).not.toContain("not-a-real-code");
    }),
  ),
);

it.live("a card an older server left naming a machine beside its address links no machine", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* a.orchestrator.dispatch({
        type: "link_request.record",
        commandId: CommandId.make("command:pending:older"),
        threadId,
        runId,
        nodeId: rootNode,
        turnItemId: TurnItemId.make("turn-item:link-request:older"),
        url: b.url,
        environmentId: box.environmentId,
        label: "Box",
        reason: "",
        linkStatus: "pending",
      });
      const card = yield* pendingCard(a);
      // An older client takes the machine from the card and mints a code on it.
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.requests.answer(
        {
          threadId,
          turnItemId: card.id,
          answer: {
            type: "link",
            environmentId: box.environmentId,
            label: "Box",
            urls: [b.url],
            access: "auto",
            pairingCode: pairing.credential,
          },
        },
        OWNER,
      );
      expect(yield* cardOf(a)).toMatchObject({ linkStatus: "failed" });
      expect(Option.isNone(yield* a.links.get(box.environmentId))).toBe(true);
      expect(yield* b.linkedSessions).toEqual([]);
    }),
  ),
);

it.live("an agent below full access may not ask, and no card is shown", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a, "auto");
      const refused = yield* a.call({ url: b.url });
      expect(errorOf(refused)).toMatchObject({ code: "capability_denied" });
      expect(yield* cardOf(a)).toBeUndefined();
    }),
  ),
);

it.effect("work another environment's link started may not ask, and no card is shown", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a, "full-access", {
        sessionId: "session:desk",
        label: "T3.CodeShip · Desk",
      });
      const refused = yield* a.call({ url: b.url });
      expect(errorOf(refused)).toMatchObject({ code: "capability_denied" });
      expect(errorOf(refused).message).toContain("T3.CodeShip · Desk");
      expect(yield* cardOf(a)).toBeUndefined();
    }),
  ),
);

it.effect(
  "an agent that names no machine leaves the pick to the user, who links one by its addresses",
  () =>
    withBoth((a, b) =>
      Effect.gen(function* () {
        yield* seedThread(a);
        const asked = yield* a.call({ reason: "Delegate the build to the vps.", hint: "vps" });
        expect(asked.structuredContent).toMatchObject({ status: "pending" });
        const card = yield* pendingCard(a);
        expect(card).toMatchObject({ reason: "Delegate the build to the vps.", hint: "vps" });
        expect(card.url).toBeUndefined();
        expect(card.environmentId).toBeUndefined();

        // The user picks the box; their client knows a stale address for it first.
        const pairing = yield* b.auth.issuePairingCredential();
        yield* a.requests
          .answer(
            {
              threadId,
              turnItemId: card.id,
              answer: {
                type: "link",
                environmentId: box.environmentId,
                label: "Box",
                urls: ["http://127.0.0.1:9", b.url],
                access: "auto",
                pairingCode: pairing.credential,
              },
            },
            OWNER,
          )
          .pipe(retryProbesAtOnce);
        expect(Option.getOrUndefined(yield* a.links.get(box.environmentId))).toMatchObject({
          urls: [b.url],
          access: "auto",
        });
        expect(yield* cardOf(a)).toMatchObject({
          linkStatus: "linked",
          linkedEnvironmentId: box.environmentId,
        });
        expect((yield* outcomeMessages(a)).messages[0]!.text).toContain("linked Box");
      }),
    ),
);

it.effect("naming a machine that is already linked returns the link at once, with no card", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      const asked = yield* a.call({ environmentId: box.environmentId });
      expect(asked.structuredContent).toEqual({
        status: "linked",
        environmentId: box.environmentId,
        label: "Box",
        access: "auto",
        note: PEER_LINK_AGENTS_ONLY_NOTE,
      });
      expect(yield* cardOf(a)).toBeUndefined();

      // Not both: the address could name another machine than the id.
      const both = yield* a.call({ environmentId: box.environmentId, url: b.url });
      expect(errorOf(both)).toMatchObject({ code: "invalid_request" });
    }),
  ),
);

it.effect("a retry naming a machine linked meanwhile closes the card it left as linked", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* a.call({ url: b.url, clientRequestId: "link-box" });
      yield* pendingCard(a);
      // Linked from Settings meanwhile, not through the card.
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });

      const retried = yield* a.call({
        environmentId: box.environmentId,
        clientRequestId: "link-box",
      });
      expect(retried.structuredContent).toEqual({
        status: "linked",
        environmentId: box.environmentId,
        label: "Box",
        access: "auto",
        note: PEER_LINK_AGENTS_ONLY_NOTE,
      });
      expect(yield* cardOf(a)).toMatchObject({
        linkStatus: "linked",
        linkedEnvironmentId: box.environmentId,
      });
      expect((yield* a.orchestrator.getThreadShell(threadId))?.pendingRuntimeRequest).toBeNull();
    }),
  ),
);

it.effect("a link that expired goes through the card, so the user can link it again", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* linkTo(a.links, b, "read-only");
      yield* TestClock.adjust(Duration.days(31));
      const asked = yield* a.call({ environmentId: box.environmentId });
      expect(asked.structuredContent).toMatchObject({ status: "pending" });
      const card = yield* pendingCard(a);

      // Keeping the expired link is no answer: the card fails and says why.
      yield* a.requests.answer(
        {
          threadId,
          turnItemId: card.id,
          answer: { type: "use-existing", environmentId: box.environmentId },
        },
        OWNER,
      );
      expect(yield* cardOf(a)).toMatchObject({ linkStatus: "failed" });
      expect((yield* outcomeMessages(a)).messages[0]!.text).toContain("expired");
    }),
  ),
);

it.effect("a link made before links were fenced goes through the card, as an expired one", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* linkTo(a.links, b);
      yield* a.linksSql`UPDATE peer_environment_links SET fenced = 0`;
      const asked = yield* a.call({ environmentId: box.environmentId });
      expect(asked.structuredContent).toMatchObject({ status: "pending" });
      yield* pendingCard(a);
    }),
  ),
);

it.effect(
  "a card for a machine named by id keeps it, and the user may keep a link it already has",
  () =>
    withBoth((a, b) =>
      Effect.gen(function* () {
        yield* seedThread(a);
        yield* a.call({ environmentId: box.environmentId });
        const card = yield* pendingCard(a);
        expect(card.environmentId).toBe(box.environmentId);
        // Linked from Settings meanwhile; the card answers with that link.
        const pairing = yield* b.auth.issuePairingCredential();
        yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "read-only" });
        yield* a.requests.answer(
          {
            threadId,
            turnItemId: card.id,
            answer: { type: "use-existing", environmentId: box.environmentId },
          },
          OWNER,
        );
        expect(yield* cardOf(a)).toMatchObject({
          linkStatus: "linked",
          linkedAccess: "read-only",
        });
        expect((yield* b.linkedSessions).length).toBe(1);
      }),
    ),
);

it.effect(
  "an answer that asks to link back passes that on, and tells the agent it was linked back",
  () =>
    withBoth((a, b) =>
      Effect.gen(function* () {
        yield* seedThread(a);
        yield* a.call({ url: b.url });
        const card = yield* pendingCard(a);
        const pairing = yield* b.auth.issuePairingCredential();
        const reverse = { access: "auto", urls: ["https://laptop.example.ts.net"] } as const;

        const result = yield* a.requests.answer(
          {
            threadId,
            turnItemId: card.id,
            answer: {
              type: "link",
              urls: [b.url],
              access: "full-access",
              pairingCode: pairing.credential,
              reverse,
            },
          },
          OWNER,
        );

        expect(result).toEqual({ linked: true, back: { status: "linked", access: "auto" } });
        const [asked] = yield* Ref.get(a.linkAsked);
        expect(asked?.reverse).toEqual(reverse);
        expect(yield* cardOf(a)).toMatchObject({
          linkStatus: "linked",
          linkedAccess: "full-access",
        });
        const { messages } = yield* outcomeMessages(a);
        expect(messages[0]!.text).toContain(
          "Box was also linked back to this machine with auto access.",
        );
      }),
    ),
);

it.effect("a link back the box does not make still links it, and the agent hears that", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* a.call({ url: b.url });
      const card = yield* pendingCard(a);
      yield* Ref.set(a.backOutcome, { status: "not_linked", message: "Box has links off." });
      const pairing = yield* b.auth.issuePairingCredential();

      const result = yield* a.requests.answer(
        {
          threadId,
          turnItemId: card.id,
          answer: {
            type: "link",
            urls: [b.url],
            access: "auto",
            pairingCode: pairing.credential,
            reverse: { access: "auto" },
          },
        },
        OWNER,
      );

      expect(result).toEqual({
        linked: true,
        back: { status: "not_linked", message: "Box has links off." },
      });
      expect(Option.isSome(yield* a.links.get(box.environmentId))).toBe(true);
      const { messages } = yield* outcomeMessages(a);
      expect(messages[0]!.text).toContain("Box could not be linked back to this machine.");
    }),
  ),
);

it.effect("a refused link tells a client that asked to link back it was not linked at all", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* a.call({ url: b.url });
      const card = yield* pendingCard(a);

      const result = yield* a.requests.answer(
        {
          threadId,
          turnItemId: card.id,
          answer: {
            type: "link",
            urls: [b.url],
            access: "auto",
            pairingCode: "not-a-real-code",
            reverse: { access: "auto" },
          },
        },
        OWNER,
      );

      expect(result).toEqual({ linked: false });
      const { messages } = yield* outcomeMessages(a);
      expect(messages[0]!.text).not.toContain("linked back");
    }),
  ),
);

it.effect("an answer that does not ask to link back returns nothing and says nothing of it", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* a.call({ url: b.url });
      const card = yield* pendingCard(a);
      const pairing = yield* b.auth.issuePairingCredential();

      const result = yield* a.requests.answer(
        {
          threadId,
          turnItemId: card.id,
          answer: { type: "link", urls: [b.url], access: "auto", pairingCode: pairing.credential },
        },
        OWNER,
      );

      // Nothing is what an older client decodes.
      expect(result).toBeUndefined();
      expect((yield* Ref.get(a.linkAsked))[0]?.reverse).toBeUndefined();
      const { messages } = yield* outcomeMessages(a);
      expect(messages[0]!.text).not.toContain("linked back");
    }),
  ),
);

const linkCards = (a: Laptop) =>
  a.orchestrator
    .getThreadProjection(threadId)
    .pipe(
      Effect.map((projection) =>
        projection.turnItems.flatMap((item) => (item.type === "link_request" ? [item] : [])),
      ),
    );

const ask = (a: Laptop, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const asked = yield* a.call(args);
    const { turnItemId } = asked.structuredContent as { readonly turnItemId: TurnItemId };
    return (yield* linkCards(a)).find((card) => card.id === turnItemId)!;
  });

const linkBox = (a: Laptop, b: ServedPeer, cardId: TurnItemId) =>
  Effect.gen(function* () {
    const pairing = yield* b.auth.issuePairingCredential();
    yield* a.requests.answer(
      {
        threadId,
        turnItemId: cardId,
        answer: {
          type: "link",
          urls: [b.url],
          access: "full-access",
          pairingCode: pairing.credential,
        },
      },
      OWNER,
    );
    return pairing.credential;
  });

const recordCard = (
  a: Laptop,
  key: string,
  fields: {
    readonly url?: string;
    readonly environmentId?: typeof box.environmentId;
    readonly hint?: string;
    readonly requestedAccess?: "read-only" | "full-access";
  },
) =>
  Effect.gen(function* () {
    const id = TurnItemId.make(`turn-item:link-request:${key}`);
    yield* a.orchestrator.dispatch({
      type: "link_request.record",
      commandId: CommandId.make(`command:pending:${key}`),
      threadId,
      runId,
      nodeId: rootNode,
      turnItemId: id,
      reason: "",
      linkStatus: "pending",
      ...fields,
    });
    return id;
  });

it.live("a link ends older cards that asked for the same machine by hint, id or address", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      // The agent first asks by the user's word, then again by the box's address.
      const older = yield* ask(a, {
        reason: "Delegate to the box.",
        hint: "Box",
        requestedAccess: "full-access",
        clientRequestId: "by-hint",
      });
      const byId = yield* ask(a, {
        environmentId: box.environmentId,
        requestedAccess: "full-access",
        clientRequestId: "by-id",
      });
      const byAddress = yield* recordCard(a, "by-address", {
        url: b.url,
        requestedAccess: "full-access",
      });
      const newer = yield* ask(a, {
        url: b.url,
        reason: "Delegate to the box.",
        hint: "Box",
        requestedAccess: "full-access",
        clientRequestId: "by-url",
      });
      const credential = yield* linkBox(a, b, newer.id);

      const cards = yield* linkCards(a);
      expect(cards.find((card) => card.id === newer.id)).toMatchObject({
        status: "completed",
        linkStatus: "linked",
        linkedEnvironmentId: box.environmentId,
      });
      // The older card keeps what it asked and ends; it no longer asks the user.
      expect(cards.find((card) => card.id === older.id)).toMatchObject({
        status: "cancelled",
        linkStatus: "cancelled",
        hint: "Box",
        reason: "Delegate to the box.",
        requestedAccess: "full-access",
      });
      for (const id of [byId.id, byAddress]) {
        expect(cards.find((card) => card.id === id)).toMatchObject({ linkStatus: "cancelled" });
      }
      expect((yield* a.orchestrator.getThreadShell(threadId))?.pendingRuntimeRequest).toBeNull();
      expect(
        ProjectionStore.threadShellFromProjection(
          yield* a.orchestrator.getThreadProjection(threadId),
        ).pendingRuntimeRequest,
      ).toBeNull();
      // The agent hears of the one link it made, and nothing about the card that link ended.
      expect((yield* outcomeMessages(a)).messages).toHaveLength(1);
      expect(yield* storedText(a)).not.toContain(credential);
    }),
  ),
);

it.live("a link leaves open the cards that asked for something else, or asked later", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      const other = descriptorOf("environment-other", "Other");
      const left = [
        // Another machine, and a word that names neither.
        yield* recordCard(a, "other-hint", { hint: "vps", requestedAccess: "full-access" }),
        yield* recordCard(a, "no-hint", { requestedAccess: "full-access" }),
        // The same word, but for less access than the link was asked with.
        yield* recordCard(a, "less-access", { hint: "Box", requestedAccess: "read-only" }),
        // The same word, on a card that named another machine.
        yield* recordCard(a, "other-id", {
          environmentId: other.environmentId,
          hint: "Box",
          requestedAccess: "full-access",
        }),
        yield* recordCard(a, "other-address", {
          url: "http://127.0.0.1:9",
          hint: "Box",
          requestedAccess: "full-access",
        }),
        // A word the label only contains.
        yield* recordCard(a, "partial-hint", { hint: "Bo", requestedAccess: "full-access" }),
      ];
      const linked = yield* ask(a, { url: b.url, hint: "Box", requestedAccess: "full-access" });
      const later = yield* recordCard(a, "later", { hint: "Box", requestedAccess: "full-access" });
      yield* linkBox(a, b, linked.id);

      const cards = yield* linkCards(a);
      expect(cards.find((card) => card.id === linked.id)).toMatchObject({ linkStatus: "linked" });
      for (const id of [...left, later]) {
        expect(cards.find((card) => card.id === id)).toMatchObject({
          status: "waiting",
          linkStatus: "pending",
        });
      }
    }),
  ),
);

it.live("a later card's failed link leaves the older card open", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      const older = yield* ask(a, { hint: "Box", requestedAccess: "full-access" });
      const byAddress = yield* recordCard(a, "by-address", {
        url: b.url,
        requestedAccess: "full-access",
      });
      const newer = yield* ask(a, { url: b.url, hint: "Box", requestedAccess: "full-access" });
      yield* a.requests.answer(
        {
          threadId,
          turnItemId: newer.id,
          answer: { type: "link", urls: [b.url], access: "full-access", pairingCode: "not-a-code" },
        },
        OWNER,
      );

      const cards = yield* linkCards(a);
      expect(cards.find((card) => card.id === newer.id)).toMatchObject({ linkStatus: "failed" });
      for (const id of [older.id, byAddress]) {
        expect(cards.find((card) => card.id === id)).toMatchObject({
          status: "waiting",
          linkStatus: "pending",
        });
      }
      expect((yield* a.orchestrator.getThreadShell(threadId))?.pendingRuntimeRequest).toMatchObject(
        { kind: "user_input" },
      );

      // The older card still takes its answer, and the failed one stays as it ended.
      yield* linkBox(a, b, older.id);
      const after = yield* linkCards(a);
      expect(after.find((card) => card.id === older.id)).toMatchObject({ linkStatus: "linked" });
      expect(after.find((card) => card.id === newer.id)).toMatchObject({ linkStatus: "failed" });
    }),
  ),
);

const withHeldLinks = <A, E, R>(
  hold: (access: PeerLinkCreateInput["access"]) => Effect.Effect<void> | undefined,
  body: (a: Laptop, b: ServedPeer) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptopWith((links) => ({
        ...links,
        link: (input) =>
          (hold(input.access) ?? Effect.void).pipe(Effect.andThen(links.link(input))),
      }));
      return yield* body(a, b);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest));

it.live("an older card answered while a newer one links the same machine keeps its own link", () =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const fullAccessHeld = Deferred.succeed(reached, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
    );
    yield* withHeldLinks(
      (access) => (access === "full-access" ? fullAccessHeld : undefined),
      (a, b) =>
        Effect.gen(function* () {
          yield* seedThread(a);
          // Both cards suggest the same machine and access.
          const older = yield* ask(a, {
            url: b.url,
            requestedAccess: "full-access",
            clientRequestId: "older",
          });
          const newer = yield* ask(a, {
            url: b.url,
            requestedAccess: "full-access",
            clientRequestId: "newer",
          });
          const olderCode = yield* b.auth.issuePairingCredential();
          const newerCode = yield* b.auth.issuePairingCredential();

          // The user grants full access on the older card, which stalls while linking.
          const olderAnswer = yield* a.requests
            .answer(
              {
                threadId,
                turnItemId: older.id,
                answer: {
                  type: "link",
                  urls: [b.url],
                  access: "full-access",
                  pairingCode: olderCode.credential,
                },
              },
              OWNER,
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(reached);

          // Meanwhile the newer card links with read-only access and finishes.
          yield* a.requests.answer(
            {
              threadId,
              turnItemId: newer.id,
              answer: {
                type: "link",
                urls: [b.url],
                access: "read-only",
                pairingCode: newerCode.credential,
              },
            },
            OWNER,
          );
          // The older card is still being answered, so the newer link leaves it open.
          expect((yield* linkCards(a)).find((card) => card.id === older.id)).toMatchObject({
            status: "waiting",
            linkStatus: "pending",
          });

          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(olderAnswer);

          const cards = yield* linkCards(a);
          const stored = Option.getOrThrow(yield* a.links.get(box.environmentId));
          expect(cards.find((card) => card.id === newer.id)).toMatchObject({
            status: "completed",
            linkStatus: "linked",
            linkedAccess: "read-only",
          });
          // The older card says what the link the box now has grants, and the agent hears it.
          expect(stored.access).toBe("full-access");
          expect(cards.find((card) => card.id === older.id)).toMatchObject({
            status: "completed",
            linkStatus: "linked",
            linkedEnvironmentId: stored.environmentId,
            linkedAccess: stored.access,
          });
          const { messages } = yield* outcomeMessages(a);
          expect(messages.map((message) => message.notification?.outcome)).toEqual([
            "completed",
            "completed",
          ]);
        }),
    );
  }),
);

it.live("a card a newer link ended links nothing when answered after", () =>
  Effect.gen(function* () {
    let links = 0;
    yield* withHeldLinks(
      () => Effect.sync(() => void links++),
      (a, b) =>
        Effect.gen(function* () {
          yield* seedThread(a);
          const older = yield* ask(a, {
            url: b.url,
            requestedAccess: "full-access",
            clientRequestId: "older",
          });
          const newer = yield* ask(a, {
            url: b.url,
            requestedAccess: "full-access",
            clientRequestId: "newer",
          });
          yield* linkBox(a, b, newer.id);
          expect(links).toBe(1);

          const pairing = yield* b.auth.issuePairingCredential();
          const late = yield* a.requests
            .answer(
              {
                threadId,
                turnItemId: older.id,
                answer: {
                  type: "link",
                  urls: [b.url],
                  access: "read-only",
                  pairingCode: pairing.credential,
                },
              },
              OWNER,
            )
            .pipe(Effect.flip);
          expect(late.reason).toBe("already_answered");
          expect(links).toBe(1);
          expect(Option.getOrThrow(yield* a.links.get(box.environmentId)).access).toBe(
            "full-access",
          );
        }),
    );
  }),
);
