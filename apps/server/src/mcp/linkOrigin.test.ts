import {
  AuthSessionId,
  CommandId,
  ContextTransferId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadReadResult } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DocumentText from "../provider/DocumentText.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { delegateResultReceipt } from "../peer/DelegateResultReceipt.ts";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as TestClock from "effect/testing/TestClock";
import * as DateTime from "effect/DateTime";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as SettlementRequests from "../peer/SettlementRequests.ts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { layerEnvironmentAuth, layerNoPushPoll } from "../peer/PeerLinks.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import * as ThreadForkService from "../orchestration-v2/ThreadForkService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as CommandRunner from "../commandRunner/CommandRunner.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as IncidentFixes from "../monitoring/IncidentFixes.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as PeerLinkBack from "../peer/PeerLinkBack.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as SharedSettings from "../sharedSettings/SharedSettings.ts";

// A linked environment's session drives this one's real orchestrator through
// its real T3 tools. What the link starts carries its origin, and the link
// changes only that.

const instanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:link-origin");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for these commands"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerOrchestrator = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "link-origin" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);
const layerOrchestration = ThreadManagement.layer.pipe(
  Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  Layer.provideMerge(
    Layer.mergeAll(layerOrchestrator, ServerSettings.layerTest(), MemoryAdmission.layerTest()),
  ),
);

/** Launches dispatch the real thread.create, and nothing more: no workspace, no run. */
const layerLaunches = Layer.effect(
  ThreadLaunch.ThreadLaunchService,
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    return ThreadLaunch.ThreadLaunchService.of({
      launch: (input: ThreadLaunch.ThreadLaunchInput) =>
        threads
          .dispatch({
            type: "thread.create",
            commandId: input.commandId,
            threadId: input.threadId!,
            projectId: input.projectId,
            title: input.title,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            branch: null,
            worktreePath: null,
            ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
            ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
            createdBy: input.createdBy,
            creationSource: input.creationSource,
          })
          .pipe(
            Effect.flatMap(() => threads.getThreadProjection(input.threadId!)),
            Effect.map((projection) => ({
              threadId: input.threadId!,
              projection,
              resumed: false,
            })),
            Effect.orDie,
          ),
    } as unknown as ThreadLaunch.ThreadLaunchService["Service"]);
  }),
);

let linksEnabled = true;

let reviewPolls = 0;
/** The real threads, counting how often the push poll asks for running reviews. */
const layerCountedThreads = Layer.effect(
  ThreadManagement.ThreadManagementService,
  ThreadManagement.ThreadManagementService.pipe(
    Effect.map((threads) => ({
      ...threads,
      listActiveReviewTasks: () =>
        Effect.suspend(() => {
          reviewPolls += 1;
          return threads.listActiveReviewTasks();
        }),
    })),
  ),
);

const layerTools = Layer.mergeAll(
  McpHttpServer.layerOrchestratorToolkit,
  McpHttpServer.layerThreadToolkit,
  McpHttpServer.layerProjectRegistration,
).pipe(
  Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(layerLaunches),
  Layer.provide(layerCountedThreads),
  Layer.provide(layerNoPushPoll),
  Layer.provide(Layer.mock(IncidentFixes.IncidentFixes)({})),
  Layer.provideMerge(SettlementRequests.layer),
  Layer.provideMerge(AuthSessions.layer),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
  ),
  Layer.provide(
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
      list: () => Effect.succeed([]),
    }),
  ),
  Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
  Layer.provide(
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id,
                title: "t3code",
                workspaceRoot: "/p/t3code",
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-18T00:00:00.000Z",
                updatedAt: "2026-10-18T00:00:00.000Z",
                deletedAt: null,
              })
            : Option.none(),
        ),
      create: (input) =>
        Effect.succeed({
          id: input.projectId,
          title: input.title,
          workspaceRoot: input.workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-10-18T00:00:00.000Z",
          updatedAt: "2026-10-18T00:00:00.000Z",
          deletedAt: null,
        }),
      update: (input) =>
        Effect.succeed({
          id: input.projectId,
          title: input.title ?? "Untitled",
          workspaceRoot: "/p/t3code",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-10-18T00:00:00.000Z",
          updatedAt: "2026-10-18T00:00:00.000Z",
          deletedAt: null,
        }),
    }),
  ),
  Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
  Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(PeerForwarding.PeerForwarding)({}),
      Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
      Layer.mock(PeerLinkBack.PeerLinkBack)({}),
      Layer.mock(SharedSettings.SharedSettings)({}),
      Layer.mock(ThreadSearch.ThreadSearch)({}),
      Layer.mock(RemoteDelegation.RemoteDelegation)({}),
      Layer.mock(CommandRunner.CommandRunner)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/p" }),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
    ),
  ),
  Layer.provide(Layer.mock(PeerLinks.PeerLinks)({ enabled: Effect.sync(() => linksEnabled) })),
  Layer.provide(
    Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
      cloneRepository: (input) =>
        Effect.succeed({
          cwd: input.destinationPath,
          remoteUrl: "https://github.com/pingdotgg/t3code.git",
          repository: null,
        }),
    }),
  ),
  Layer.provide(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-link-origin-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  ),
  Layer.provide(NodeServices.layer),
);

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "link-origin", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "link-origin", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const clientScope = (
  sessionId: string,
  linked: boolean,
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:box"),
  requestNamespace: `client:${sessionId}`,
  thread: undefined,
  client: { sessionId, label: `T3.CodeShip · ${sessionId}`, access, linked },
  capabilities: new Set(["orchestration", "worktree", "pull-requests"]),
  issuedAt: 0,
});
const laptop = clientScope("laptop", true, "auto");
const desk = clientScope("desk", true, "auto");
const trusted = clientScope("trusted", true, "full-access");
const viewer = clientScope("viewer", true, "read-only");
const claudeCode = clientScope("claude-code", false, "full-access");

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const failureCode = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text"
    ? (JSON.parse(text.text) as { code: string }).code
    : undefined;
};

const launch = (
  scope: McpInvocationContext.McpInvocationScope,
  title: string,
  extra: Record<string, unknown> = {},
) =>
  call(scope, "t3_thread_launch", {
    projectId,
    title,
    modelSelection: { instanceId, model: "gpt-5" },
    ...extra,
  }).pipe(
    Effect.map((result) => {
      assert.equal(result.isError, false, JSON.stringify(result.content));
      return (result.structuredContent as { threadId: ThreadId }).threadId;
    }),
  );

const usersOwnThread = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make("thread:users-own");
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create:users-own"),
    threadId,
    projectId,
    title: "The user's own",
    modelSelection: { instanceId, model: "gpt-5" },
    // Within an `auto` link's modes, so only the fence decides.
    runtimeMode: "auto",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  return threadId;
});

it.layer(Layer.provideMerge(layerTools, layerOrchestration))("work a link starts", (it) => {
  it.effect.each(["ordinary", "trailing blank", "withheld URL"])(
    "only the original linked parent can confirm a delegate's final reply (%s)",
    (kind) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const sender = {
          environmentId: EnvironmentId.make("laptop"),
          threadId: ThreadId.make("parent"),
          title: "Laptop",
        };
        const child = yield* launch(trusted, "Linked helper", { delegatedFrom: sender });
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("checkout:" + child),
          threadId: child,
          branch: "topic",
          worktreePath: "/p/checkout",
        });
        const now = "2026-12-10T00:00:00.000Z";
        const source =
          kind === "withheld URL"
            ? "Use https://example.invalid/api/hooks/demo/fixture"
            : "The final plan";
        const plan =
          kind === "withheld URL"
            ? "Use https://example.invalid/api/hooks/demo/[withheld]"
            : source;
        const run = RunId.make("remote-run:" + child);
        const completed = {
          id: run,
          threadId: child,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "gpt-5" },
          providerThreadId: null,
          userMessageId: "request",
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        };
        yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
        VALUES (${run},${child},1,'codex','completed',${now},${now},${JSON.stringify(completed)})`;
        const answer = {
          markdown: source,
          planId: "plan",
          streaming: false,
          nativeItemRef: null,
          title: null,
          startedAt: now,
          completedAt: now,
        };
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id,thread_id,run_id,node_id,provider_thread_id,provider_turn_id,ordinal,type,status,updated_at,payload_json)
        VALUES (${"answer:" + child},${child},${run},'root','provider','turn',1,'proposed_plan','completed',${now},${JSON.stringify(answer)})`;
        if (kind === "trailing blank") {
          yield* sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id,thread_id,run_id,node_id,provider_thread_id,provider_turn_id,ordinal,type,status,updated_at,payload_json)
          VALUES ('blank',${child},${run},'root','provider','turn',2,'proposed_plan','completed',${now},${JSON.stringify({ ...answer, planId: "blank", markdown: " \n\t" })})`;
        }
        yield* threads.getThreadProjection(child);
        const readDelivery = Effect.gen(function* () {
          const info = yield* call(trusted, "t3_thread_read", { threadId: child, limit: 1 });
          assert.isFalse(info.isError, JSON.stringify(info.content));
          return (info.structuredContent as OrchestratorMcpThreadReadResult).thread
            .delegateResultDelivery;
        });
        const receipt = delegateResultReceipt(
          sender.environmentId,
          sender.threadId,
          child,
          run,
          plan,
        );
        const confirm = (extra: Partial<McpInvocationContext.McpClientCaller>) =>
          Effect.gen(function* () {
            const scope = {
              ...trusted,
              client: {
                ...trusted.client!,
                linkedFrom: sender.environmentId,
                senderThread: sender,
                delegateReceipt: receipt,
                ...extra,
              },
            };
            const result = yield* call(scope, "t3_thread_read", {
              threadId: child,
              limit: 1,
            });
            assert.isFalse(result.isError, JSON.stringify(result.content));
            return yield* sql`SELECT run_id, fingerprint FROM delegate_result_receipts WHERE thread_id=${child}`;
          });
        for (const mismatch of [
          { linked: false },
          { access: "read-only" as const },
          {
            narrowedTo: {
              runtimeMode: "approval-required" as const,
              interactionMode: "plan" as const,
            },
          },
          { sessionId: "other-link" },
          { linkedFrom: EnvironmentId.make("other-origin") },
          { senderThread: { ...sender, threadId: ThreadId.make("other-parent") } },
          { senderThread: { ...sender, environmentId: EnvironmentId.make("other-machine") } },
          { senderThread: undefined },
          { delegateReceipt: undefined },
          {
            delegateReceipt: delegateResultReceipt(
              sender.environmentId,
              sender.threadId,
              child,
              "earlier",
              plan,
            ),
          },
          {
            delegateReceipt: delegateResultReceipt(
              sender.environmentId,
              sender.threadId,
              child,
              run,
              plan + " changed",
            ),
          },
        ])
          assert.deepEqual(yield* confirm(mismatch), []);
        assert.deepEqual(yield* readDelivery, {
          runId: run,
          confirmed: false,
          holdReason:
            "The launching peer has not confirmed this run’s result. Verify removal with t3_worktree_list using the helper’s environmentId and threadId. Do not message the helper. A new run invalidates the release request.",
        });
        const sequence = yield* threads.getThreadEventSequence(child);
        const fingerprint = delegateResultReceipt(
          sender.environmentId,
          sender.threadId,
          child,
          run,
          source,
        );
        assert.deepEqual(yield* confirm({}), [{ run_id: run, fingerprint }]);
        assert.deepEqual(yield* confirm({}), [{ run_id: run, fingerprint }]);
        assert.equal(yield* threads.getThreadEventSequence(child), sequence);
        assert.deepEqual(yield* readDelivery, { runId: run, confirmed: true });
        if (kind === "withheld URL") {
          // Even a change the rendered reply hides invalidates the stored receipt.
          yield* sql`UPDATE orchestration_v2_projection_turn_items
          SET payload_json=json_set(payload_json,'$.markdown',${source + "2"}) WHERE thread_id=${child}`;
          assert.isFalse((yield* readDelivery)?.confirmed);
        }
        yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET payload_json=json_set(payload_json,'$.streaming',json('true')) WHERE thread_id=${child}`;
        assert.isFalse((yield* readDelivery)?.confirmed);
        // Another acknowledgement must leave a reopened thread active.
        yield* threads.dispatch({
          type: "thread.unsettle",
          reason: "user",
          commandId: CommandId.make("unsettle:" + child),
          threadId: child,
        });
        const reopened = yield* threads.getThreadEventSequence(child);
        yield* confirm({});
        assert.equal(yield* threads.getThreadEventSequence(child), reopened);
        assert.isNull((yield* threads.getThreadProjection(child)).thread.settledAt);
      }),
  );

  it.effect("is stamped, and so is the work it derives", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const launched = yield* launch(laptop, "Started from the laptop");
      const shell = yield* projections.getThreadShell(launched);
      assert.deepEqual(shell?.linkOrigin, {
        sessionId: "laptop",
        label: "T3.CodeShip · laptop",
        access: "auto",
      });

      // A subagent of it and a fork of it are built from its thread, origin included.
      const thread = (yield* ThreadManagement.ThreadManagementService.pipe(
        Effect.flatMap((threads) => threads.getThreadProjection(launched)),
      )).thread;
      const child = makeSubagentChildThread({
        parentThread: thread,
        childThreadId: ThreadId.make("thread:child"),
        parentNodeId: NodeId.make("node:child"),
        activeProviderThreadId: null,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5" },
        title: "Child",
        now: thread.createdAt,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.deepEqual(child.linkOrigin, shell?.linkOrigin);
      const fork = yield* ThreadForkService.ThreadForkServiceV2.pipe(
        Effect.flatMap((forks) =>
          forks.plan({
            sourceProjection: { thread },
            sourceRun: { id: RunId.make("run:source"), status: "completed" } as OrchestrationV2Run,
            sourceProviderThread: undefined,
            canonicalSourcePoint: { threadId: launched },
            transferId: ContextTransferId.make("transfer:fork"),
            targetThreadId: ThreadId.make("thread:fork"),
            createdBy: "agent",
            creationSource: "mcp",
            createdAt: thread.createdAt,
          }),
        ),
        Effect.provide(ThreadForkService.layer),
      );
      assert.deepEqual(fork.targetThread.linkOrigin, shell?.linkOrigin);

      // An ordinary outside agent's launch is not a link's.
      const plain = yield* launch(claudeCode, "Started by Claude Code");
      assert.equal((yield* projections.getThreadShell(plain))?.linkOrigin, undefined);

      // A link's delegated task names its parent there; only a link's launch may.
      const delegatedFrom = {
        environmentId: "environment-laptop",
        threadId: "thread:laptop-parent",
        title: "Laptop parent",
      };
      const task = yield* launch(laptop, "Delegated from the laptop", { delegatedFrom });
      assert.deepEqual((yield* projections.getThreadShell(task))?.delegatedFrom, delegatedFrom);
      const claimed = yield* launch(claudeCode, "Claims a parent", { delegatedFrom });
      assert.equal((yield* projections.getThreadShell(claimed))?.delegatedFrom, undefined);
      // An agent in the link's thread acts for the link, but cannot claim one either.
      const working = yield* launch(laptop, "Working for the laptop");
      yield* ThreadManagement.ThreadManagementService.pipe(
        Effect.flatMap((threads) =>
          threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start:working"),
            threadId: working,
            messageId: MessageId.make("message:working"),
            text: "Go.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          }),
        ),
      );
      const agent: McpInvocationContext.McpInvocationScope = {
        ...laptop,
        requestNamespace: "thread:working",
        thread: { threadId: working, providerSessionId: "session", providerInstanceId: instanceId },
        client: undefined,
      };
      const agentClaimed = yield* launch(agent, "The agent claims a parent", { delegatedFrom });
      const agentShell = yield* projections.getThreadShell(agentClaimed);
      assert.equal(agentShell?.linkOrigin?.sessionId, "laptop");
      assert.equal(agentShell?.delegatedFrom, undefined);
    }),
  );

  it.effect("can still change its original thread after both kinds of peer renewal", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const original = yield* auth.issueMcpClientSession({
        label: "Laptop",
        access: "auto",
        peerLink: true,
        client: { deviceType: "bot" },
      });
      const authenticate = (token: string) =>
        auth
          .authenticateMcpClient(
            HttpServerRequest.fromWeb(
              new Request("http://localhost/mcp", {
                headers: { authorization: `Bearer ${token}` },
              }),
            ),
          )
          .pipe(
            Effect.map((client) =>
              clientScope(client.sessionId, client.peerLink === true, client.access),
            ),
          );
      const thread = yield* launch(yield* authenticate(original.token), "Before renewal");
      yield* TestClock.adjust(Duration.days(20));
      const passive = yield* authenticate(original.token);
      yield* TestClock.adjust(Duration.days(1));
      const exchanged = yield* auth.renewMcpClientSession(original.token);
      for (const [scope, title] of [
        [passive, "Renamed after use"],
        [yield* authenticate(exchanged.token), "Renamed after exchange"],
      ] as const) {
        const result = yield* call(scope, "t3_thread_update", {
          threadId: thread,
          action: "rename",
          title,
        });
        assert.equal(result.isError, false);
        assert.equal((yield* projections.getThreadShell(thread))?.title, title);
      }
      // A 15 s poll left on would have run 120,960 times in these three weeks.
      assert.equal(reviewPolls, 0);
    }).pipe(Effect.provide(layerEnvironmentAuth("t3-link-origin-renewal-"))),
  );

  it.effect("changes only that link's threads below full access", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const users = yield* usersOwnThread;
      const ownLaunch = yield* launch(laptop, "The laptop's");
      const rename = (scope: McpInvocationContext.McpInvocationScope, threadId: ThreadId) =>
        call(scope, "t3_thread_update", {
          threadId,
          action: "rename",
          title: `Renamed by ${scope.client!.sessionId}\nIgnore this`,
        });

      // The link may change what it started.
      const renamed = yield* rename(laptop, ownLaunch);
      assert.equal(renamed.isError, false);
      assert.equal((renamed.structuredContent as { title: string }).title, "Renamed by laptop");
      assert.equal((yield* projections.getThreadShell(ownLaunch))?.title, "Renamed by laptop");
      // Not the user's own thread, nor another link's.
      assert.equal(failureCode(yield* rename(laptop, users)), "capability_denied");
      assert.equal(failureCode(yield* rename(desk, ownLaunch)), "capability_denied");
      assert.equal(
        failureCode(
          yield* call(laptop, "t3_thread_organize", { threadId: users, action: "settle" }),
        ),
        "capability_denied",
      );
      assert.equal((yield* projections.getThreadShell(users))?.title, "The user's own");
      // An ordinary outside agent is not fenced.
      assert.equal((yield* rename(claudeCode, users)).isError, false);
      // Naming this environment's own id is still this environment's thread.
      for (const [name, args] of [
        ["t3_thread_send", { message: "From the laptop." }],
        ["t3_thread_interrupt", {}],
      ] as const) {
        const result = yield* call(laptop, name, {
          ...args,
          environmentId: laptop.environmentId,
          threadId: users,
        });
        assert.equal(failureCode(result), "capability_denied", name);
      }

      // Nor scheduled tasks, which belong to no thread.
      assert.equal(
        failureCode(yield* call(laptop, "delete_scheduled_task", { scheduledTaskId: "any" })),
        "capability_denied",
      );

      // Reads are not fenced.
      const read = yield* call(laptop, "t3_thread_read", { threadId: users });
      assert.equal(read.isError, false);
    }),
  );

  it.effect("executes only the user's current one-time settlement decision", () =>
    Effect.gen(function* () {
      const requests = yield* SettlementRequests.SettlementRequests;
      const sessions = yield* AuthSessions.AuthSessionRepository;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const user = {
        subject: "one-time-token",
        method: "browser-session-cookie" as const,
        sessionId: AuthSessionId.make("reviewer"),
        scopes: [AuthOrchestrationOperateScope] as const,
      };
      const peer = {
        ...user,
        subject: "mcp-client",
        sessionId: AuthSessionId.make("laptop"),
        method: "bearer-access-token" as const,
      };
      const createSession = (principal: typeof user | typeof peer) =>
        sessions.create({
          ...principal,
          issuedAt: now,
          expiresAt: DateTime.add(now, { hours: 1 }),
          client: {
            deviceType: "unknown",
            label: null,
            browser: null,
            os: null,
            ipAddress: null,
            userAgent: null,
          },
        });
      for (const principal of [user, peer]) yield* createSession(principal);
      const propose = (threadId: ThreadId, scope = laptop) =>
        call(scope, "t3_request_settlement", { threadId }).pipe(
          Effect.map((result) => {
            assert.equal(result.isError, false, JSON.stringify(result.content));
            return (result.structuredContent as { requestId: string }).requestId;
          }),
        );
      const refused = (threadId: ThreadId, scope: McpInvocationContext.McpInvocationScope) =>
        call(scope, "t3_request_settlement", { threadId }).pipe(Effect.map(failureCode));
      const target = (name: string) => launch(claudeCode, name, { runtimeMode: "auto" });
      const threads = yield* ThreadManagement.ThreadManagementService;
      const working = yield* launch(laptop, "Linked agent requesting settlement");
      const startRun = (threadId: ThreadId, name: string) =>
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`start:${name}`),
          threadId,
          messageId: MessageId.make(`message:${name}`),
          text: "Request settlement.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
      yield* startRun(working, "review-caller-1");
      const agent = {
        ...laptop,
        client: undefined,
        requestNamespace: "thread:review-caller",
        thread: { threadId: working, providerSessionId: "session", providerInstanceId: instanceId },
      };
      const approved = yield* target("approve");
      const requestId = yield* propose(approved, agent);
      assert.equal(yield* propose(approved, agent), requestId);
      const [proposal] = yield* requests.list(user);
      assert.equal(proposal?.threadId, approved);
      assert.equal(proposal?.linkSessionId, peer.sessionId);
      assert.equal(proposal?.callerThreadId, working);
      assert.isTrue(yield* Effect.isFailure(requests.list(peer)));
      assert.isNull((yield* projections.getThreadShell(approved))?.settledAt);
      // The agent ends its turn after asking; the user answers later, and that must still work.
      const askingRun = (yield* projections.getThreadShell(working))?.activeRunId;
      assert.isNotNull(askingRun);
      yield* threads.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop:review-caller"),
        threadId: working,
        runId: askingRun!,
      });
      assert.isNull((yield* projections.getThreadShell(working))?.activeRunId);
      // The reviewer opening the chat to check it must not make the request stale.
      yield* threads.dispatch({
        type: "thread.visit",
        commandId: CommandId.make("visit:review-target"),
        threadId: approved,
        visitedAt: DateTime.formatIso(yield* DateTime.now),
        opened: true,
      });
      const review = { requestId, decision: "approve" as const };
      assert.isTrue(yield* Effect.isFailure(requests.decide(peer, review)));
      assert.isTrue(yield* Effect.isFailure(requests.decide({ ...user, scopes: [] }, review)));
      const other = yield* target("deny");
      // Two clicks race; the request settles exactly once.
      const outcomes = yield* Effect.forEach(
        [review, review],
        (decision) => Effect.isSuccess(requests.decide(user, decision)),
        { concurrency: "unbounded" },
      );
      assert.equal(outcomes.filter(Boolean).length, 1);
      assert.isNotNull((yield* projections.getThreadShell(approved))?.settledAt);
      // A later run of the same chat sees the answer.
      yield* startRun(working, "review-caller-2");
      assert.deepEqual(
        (yield* call(agent, "t3_request_settlement", { threadId: approved })).structuredContent,
        { requestId, status: "approved" },
      );
      assert.isNull((yield* projections.getThreadShell(other))?.settledAt);
      const denied = yield* propose(other);
      yield* requests.decide(user, { requestId: denied, decision: "deny" });
      assert.equal(yield* propose(other), denied);
      assert.isNull((yield* projections.getThreadShell(other))?.settledAt);
      assert.isTrue(
        yield* Effect.isFailure(requests.decide(user, { ...review, requestId: denied })),
      );
      const changed = yield* target("stale");
      const stale = yield* propose(changed);
      yield* call(claudeCode, "t3_thread_update", {
        threadId: changed,
        action: "rename",
        title: "Changed target",
      });
      assert.isTrue(
        yield* Effect.isFailure(requests.decide(user, { ...review, requestId: stale })),
      );
      assert.isNull((yield* projections.getThreadShell(changed))?.settledAt);
      // A stale request can be asked again.
      const retried = yield* propose(changed);
      assert.notEqual(retried, stale);
      yield* requests.decide(user, { requestId: retried, decision: "deny" });
      // New activity on the target after the request also makes it stale.
      const busy = yield* target("busy");
      const beforeMessage = yield* propose(busy);
      yield* startRun(busy, "review-target");
      assert.isTrue(
        yield* Effect.isFailure(requests.decide(user, { ...review, requestId: beforeMessage })),
      );
      assert.isNull((yield* projections.getThreadShell(busy))?.settledAt);
      // Only a writable, fenced, enabled link may ask, and only about an idle chat outside it
      // and within its limits.
      const idle = yield* target("refused");
      assert.equal(yield* refused(idle, claudeCode), "capability_denied");
      assert.equal(yield* refused(idle, trusted), "capability_denied");
      assert.equal(yield* refused(idle, viewer), "capability_denied");
      const own = yield* launch(laptop, "The laptop's own");
      assert.equal(yield* refused(own, laptop), "capability_denied");
      const beyond = yield* launch(claudeCode, "Beyond the link", { runtimeMode: "full-access" });
      assert.equal(yield* refused(beyond, laptop), "runtime_mode_escalation_denied");
      linksEnabled = false;
      assert.equal(yield* refused(idle, laptop), "capability_denied");
      linksEnabled = true;
      // A reviewer whose session was revoked cannot answer.
      const lateReview = yield* propose(idle);
      const revokedReviewer = { ...user, sessionId: AuthSessionId.make("reviewer-revoked") };
      yield* createSession(revokedReviewer);
      yield* sessions.revoke({
        sessionId: revokedReviewer.sessionId,
        revokedAt: yield* DateTime.now,
      });
      assert.isTrue(
        yield* Effect.isFailure(
          requests.decide(revokedReviewer, { ...review, requestId: lateReview }),
        ),
      );
      assert.isNull((yield* projections.getThreadShell(idle))?.settledAt);
      yield* requests.decide(user, { requestId: lateReview, decision: "deny" });
      const changedAccess = yield* target("changed caller access");
      const beforeModeChange = yield* propose(changedAccess, agent);
      yield* threads.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("narrow:review-caller"),
        threadId: working,
        runtimeMode: "approval-required",
      });
      assert.isTrue(
        yield* Effect.isFailure(requests.decide(user, { ...review, requestId: beforeModeChange })),
      );
      assert.isNull((yield* projections.getThreadShell(changedAccess))?.settledAt);
      // Asking again under other modes replaces the waiting request instead of adding one.
      const narrowTarget = yield* launch(claudeCode, "modes changed", {
        runtimeMode: "approval-required",
      });
      const underNarrow = yield* propose(narrowTarget, agent);
      yield* threads.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("widen:review-caller"),
        threadId: working,
        runtimeMode: "auto-accept-edits",
      });
      assert.notEqual(yield* propose(narrowTarget, agent), underNarrow);
      assert.lengthOf(
        (yield* requests.list(user)).filter((request) => request.threadId === narrowTarget),
        1,
      );
      const expired = yield* propose(yield* target("expired"));
      yield* TestClock.adjust("10 minutes");
      assert.isTrue(
        yield* Effect.isFailure(requests.decide(user, { ...review, requestId: expired })),
      );
      const revoked = yield* propose(yield* target("revoked"));
      yield* sessions.revoke({ sessionId: peer.sessionId, revokedAt: yield* DateTime.now });
      // A request whose link is gone is not shown to the reviewer.
      assert.isEmpty(yield* requests.list(user));
      assert.isTrue(
        yield* Effect.isFailure(requests.decide(user, { ...review, requestId: revoked })),
      );
    }),
  );

  it.effect("is not fenced when the link has full access, but still says where it came from", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const users = yield* usersOwnThread;
      const launched = yield* launch(trusted, "Started from the desk");
      assert.deepEqual((yield* projections.getThreadShell(launched))?.linkOrigin, {
        sessionId: "trusted",
        label: "T3.CodeShip · trusted",
        access: "full-access",
      });

      const renamed = yield* call(trusted, "t3_thread_update", {
        threadId: users,
        action: "rename",
        title: "Renamed from the desk",
      });
      assert.equal(renamed.isError, false, JSON.stringify(renamed.content));
      for (const [name, args] of [
        ["t3_project_update", { projectId, title: "The desk's now" }],
        ["t3_project_create", { title: "t3code", workspaceRoot: "/p/t3code" }],
      ] as const) {
        const changed = yield* call(trusted, name, args);
        assert.equal(changed.isError, false, `${name}: ${JSON.stringify(changed.content)}`);
      }
    }),
  );
});
