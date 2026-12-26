import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PEER_LINK_AGENTS_ONLY_NOTE } from "@t3tools/contracts/peerLink";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { SourceControlCloneRepositoryInput } from "@t3tools/contracts/sourceControl";
import * as DocumentText from "../provider/DocumentText.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ProjectionTimelinePageOptions } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { originalDemandId } from "../orchestration-v2/demandId.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandRunner from "../commandRunner/CommandRunner.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";
import { withIsolatedMachineChecks } from "./MachinePlacement.testkit.ts";
import * as RepoConcurrencyAdmission from "./RepoConcurrencyAdmission.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as IncidentFixes from "../monitoring/IncidentFixes.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { liveThreadShell, threadRecordsFromShell } from "../mcp/McpToolAccess.testkit.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import { PEER_OFFLINE_MESSAGE } from "./PeerFailure.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as SharedSettings from "../sharedSettings/SharedSettings.ts";
import * as PeerLinkBack from "./PeerLinkBack.ts";
import * as PeerLinkRequests from "./PeerLinkRequests.ts";
import { SettlementRequests } from "./SettlementRequests.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  layerNoPushPoll,
  linkTo,
  servePeer,
} from "./PeerLinks.testkit.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const boxThread = ThreadId.make("thread:box-auto");
const boxRun = RunId.make("run:box-auto");
/** What the laptop's full-access agent's running turn serves; its plan-mode agent serves none. */
const laptopDemand = originalDemandId("message", "thread:laptop-full", "message:laptop-full");

/** What B's thread service was asked to do. */
interface Seen {
  readonly sends: ReadonlyArray<ThreadManagement.ThreadManagementSendInput>;
  readonly waits: ReadonlyArray<ThreadManagement.ThreadManagementWaitInput>;
  readonly reads: ReadonlyArray<ProjectionTimelinePageOptions>;
  readonly launches: ReadonlyArray<ThreadLaunch.ThreadLaunchInput>;
  readonly projects: ReadonlyArray<ProjectService.ProjectCreateInput>;
  readonly clones: ReadonlyArray<SourceControlCloneRepositoryInput>;
  /** Commands dispatched and delegated-task stops, as `<type> <threadId>`. */
  readonly stops: ReadonlyArray<string>;
  /** How often its push poll asked for running reviews. */
  readonly reviewPolls: number;
}
const nothingSeen: Seen = {
  sends: [],
  waits: [],
  reads: [],
  launches: [],
  projects: [],
  clones: [],
  stops: [],
  reviewPolls: 0,
};

/** The box user's own thread, which no link started. */
const usersThread = ThreadId.make("thread:box-users-own");
/** A finished thread the laptop's link started on the box: a send there wakes it. */
const boxIdleThread = ThreadId.make("thread:box-idle");
/** The laptop's thread that its own records say moves finished changes on. */
const laptopReviewer = ThreadId.make("thread:laptop-reviewer");

/**
 * B's threads: one `auto` thread in `boxProject` that the laptop's link
 * started, whose run finishes on the third wait, and the box user's own.
 * Every send and wait is recorded.
 */
const boxThreads = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) => {
  const base = { ...liveThreadShell(boxThread, { runtimeMode: "auto" }), projectId: boxProject };
  const linked = Ref.get(linkSession).pipe(
    Effect.map((sessionId) => ({
      ...base,
      linkOrigin: { sessionId, label: "T3.CodeShip · Laptop" },
    })),
  );
  const users = { ...liveThreadShell(usersThread, { runtimeMode: "auto" }), projectId: boxProject };
  const run = (status: OrchestrationV2Run["status"]) =>
    ({
      id: boxRun,
      ordinal: 1,
      status,
      modelSelection: base.modelSelection,
      requestedAt: base.createdAt,
      startedAt: null,
      completedAt: null,
    }) as unknown as OrchestrationV2Run;
  const shellOf = (threadId: ThreadId): Effect.Effect<OrchestrationV2ThreadShell | null> =>
    threadId === boxThread
      ? linked
      : threadId === boxIdleThread
        ? linked.pipe(Effect.map((shell) => ({ ...shell, id: boxIdleThread })))
        : Effect.succeed(threadId === usersThread ? users : null);
  const projectionOf = (threadId: ThreadId) =>
    shellOf(threadId).pipe(
      Effect.map(
        (thread) =>
          ({
            thread,
            runs: threadId === boxIdleThread ? [] : [run("running")],
            runtimeRequests: [],
            providerTurns: [],
          }) as never,
      ),
    );
  return Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: shellOf,
    getProjectThreadRecords: (input) => projectionOf(input.threadId),
    getThreadRecords: (threadId) => projectionOf(threadId),
    getRunCount: () => Effect.succeed(1),
    hasReceipt: () => Effect.succeed(false),
    getTimelinePage: (_threadId, options) =>
      Ref.update(seen, (current) => ({ ...current, reads: [...current.reads, options] })).pipe(
        Effect.as({ items: [], totalItems: 0, hasMore: false, hasEarlier: false }),
      ),
    listProjectThreads: () => linked.pipe(Effect.map((shell) => [shell] as never)),
    getShellSnapshot: () => linked.pipe(Effect.map((shell) => ({ threads: [shell] }) as never)),
    listActiveShellIndex: () => Effect.succeed([]),
    listActiveReviewTasks: () =>
      Ref.update(seen, (current) => ({ ...current, reviewPolls: current.reviewPolls + 1 })).pipe(
        Effect.as([]),
      ),
    sendToThread: (input) =>
      Ref.update(seen, (current) => ({ ...current, sends: [...current.sends, input] })).pipe(
        Effect.as({ run: run("running"), delivery: "started" } as never),
      ),
    dispatch: (command) =>
      Ref.update(seen, (current) => ({
        ...current,
        stops: [
          ...current.stops,
          `${command.type} ${"threadId" in command ? command.threadId : ""}`,
        ],
      })).pipe(
        // The stop asks the provider to interrupt the thread's running turn.
        Effect.as({
          sequence: 0,
          storedEvents: [
            {
              sequence: 1,
              commandId: command.commandId,
              event: {
                type: "turn-item.updated",
                runId: boxRun,
                payload: {
                  type: "run_interrupt_request",
                  providerTurnId: "provider-turn:box-auto",
                },
              },
            },
          ],
        } as never),
      ),
    stopDelegatedTasks: (input) =>
      Ref.update(seen, (current) => ({
        ...current,
        stops: [...current.stops, `delegated-tasks.stop ${input.threadId}`],
      })),
    waitForThread: (input) =>
      Ref.update(seen, (current) => ({ ...current, waits: [...current.waits, input] })).pipe(
        Effect.as({ threadId: input.threadId, run: run("completed"), timedOut: false }),
      ),
  });
};

/** B launches whatever it is asked to, and records it. */
const boxLaunches = (seen: Ref.Ref<Seen>) =>
  Layer.mock(ThreadLaunch.ThreadLaunchService)({
    launch: (input) =>
      Ref.update(seen, (current) => ({ ...current, launches: [...current.launches, input] })).pipe(
        Effect.as({
          threadId: input.threadId,
          projection: {
            thread: {
              ...liveThreadShell(ThreadId.make(input.threadId ?? input.commandId), input),
              linkOrigin: input.linkOrigin,
              projectId: input.projectId,
              modelSelection: input.modelSelection,
              title: input.title,
            },
            runs: [],
          },
          resumed: false,
        } as unknown as ThreadLaunch.ThreadLaunchResult),
      ),
  });

/** B clones and registers whatever it is asked to, and records it. */
const boxProjects = (seen: Ref.Ref<Seen>) =>
  Layer.merge(
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === boxProject
            ? Option.some({
                id,
                title: "t3code",
                workspaceRoot: "/box/t3code",
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-18T00:00:00.000Z",
                updatedAt: "2026-10-18T00:00:00.000Z",
                deletedAt: null,
              })
            : Option.none(),
        ),
      create: (input) =>
        Ref.update(seen, (current) => ({
          ...current,
          projects: [...current.projects, input],
        })).pipe(
          Effect.as({
            id: input.projectId,
            title: input.title,
            workspaceRoot: input.workspaceRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-18T00:00:00.000Z",
            updatedAt: "2026-10-18T00:00:00.000Z",
            deletedAt: null,
          }),
        ),
    }),
    Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
      cloneRepository: (input) =>
        Ref.update(seen, (current) => ({ ...current, clones: [...current.clones, input] })).pipe(
          Effect.as({
            cwd: input.destinationPath,
            remoteUrl: "https://github.com/pingdotgg/t3code.git",
            repository: null,
          }),
        ),
    }),
  );

/**
 * The orchestrator and project toolkits on B's real `/mcp`, behind its real
 * OAuth. `linkSession` is filled in once A links, so B's fixture thread reads
 * as one that link started.
 */
const serveBox = (
  seen: Ref.Ref<Seen>,
  linkSession: Ref.Ref<string>,
  admission?: Layer.Layer<RepoConcurrencyAdmission.RepoConcurrencyAdmission>,
) => {
  const threads = boxThreads(seen, linkSession);
  return servePeer(
    box,
    Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerThreadToolkit,
    ).pipe(
      Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(threads),
      Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
      Layer.provide(Layer.merge(boxLaunches(seen), Layer.mock(IncidentFixes.IncidentFixes)({}))),
      Layer.provide(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/projects" }),
      ),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
      Layer.provide(boxProjects(seen)),
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-forwarding-box-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.provide(NodeServices.layer),
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      ),
      Layer.provide(
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
      ),
      Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
      Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
      Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
      Layer.provide(Layer.merge(ServerSettings.layerTest(), MemoryAdmission.layerTest())),
      Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
      Layer.provide(
        Layer.merge(
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
          Layer.mock(SettlementRequests)({}),
          Layer.mock(PeerLinkBack.PeerLinkBack)({}),
          Layer.mock(SharedSettings.SharedSettings)({}),
        ),
      ),
      Layer.provide(Layer.merge(Layer.mock(PeerLinks.PeerLinks)({}), admission ?? Layer.empty)),
    ),
    Layer.empty,
    { threads },
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "peer-forwarding-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "peer-forwarding-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/**
 * Environment A: its own orchestrator toolkit with forwarding, and a thread
 * caller whose modes the test picks. Its local threads never matter here.
 */
const makeLaptop = Effect.gen(function* () {
  const reviewPolls = yield* Ref.make(0);
  const threadWaits = yield* Ref.make<string[]>([]);
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  const layerHere = Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerProjectRegistration,
    McpHttpServer.layerThreadToolkit,
  ).pipe(
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerNoPushPoll),
    Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
    Layer.provide(Layer.mock(ThreadLaunch.ThreadLaunchService)({})),
    Layer.provide(Layer.mock(IncidentFixes.IncidentFixes)({})),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/projects" }),
    ),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({})),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-forwarding-laptop-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(NodeServices.layer),
    Layer.provide(PeerForwarding.layer),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        registerThreadWait: ({ threadId, runId, tool }) =>
          Effect.acquireRelease(
            Ref.update(threadWaits, (calls) => [...calls, `${threadId} ${runId} ${tool}`]),
            () => Ref.update(threadWaits, (calls) => [...calls, "released"]),
          ),
        hasDrainSender: (threadIds) => Effect.succeed(threadIds.includes(laptopReviewer)),
      }),
    ),
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(NodeCrypto.layer),
    Layer.provideMerge(
      (() => {
        const laptopThreadRecords = threadRecordsFromShell((threadId) =>
          Effect.succeed(
            threadId === ThreadId.make("thread:laptop-from-desk")
              ? {
                  ...liveThreadShell(threadId, { runtimeMode: "full-access" }),
                  // Work another environment's link started on this laptop.
                  linkOrigin: { sessionId: "session:desk", label: "T3.CodeShip · Desk" },
                }
              : liveThreadShell(
                  threadId,
                  threadId === ThreadId.make("thread:laptop-plan")
                    ? { runtimeMode: "full-access", interactionMode: "plan" }
                    : { runtimeMode: "full-access", activeRunId: RunId.make("run:laptop-full") },
                ),
          ),
        );
        return Layer.mock(ThreadManagement.ThreadManagementService)({
          ...laptopThreadRecords,
          listActiveReviewTasks: () =>
            Ref.update(reviewPolls, (count) => count + 1).pipe(Effect.as([])),
          getProjectThreadRecords: ({ threadId }) =>
            Effect.succeed({
              thread: liveThreadShell(threadId, { runtimeMode: "full-access" }),
            } as never),
          getThreadRecords: (threadId, fields, filter) =>
            laptopThreadRecords.getThreadRecords(threadId, fields, filter).pipe(
              Effect.map(
                (records) =>
                  ({
                    ...records,
                    runs: (threadId === ThreadId.make("thread:laptop-full")
                      ? [
                          {
                            id: RunId.make("run:laptop-full"),
                            ordinal: 1,
                            status: "running",
                            demandId: laptopDemand,
                          },
                        ]
                      : []
                    ).filter((run) => filter?.runIds?.includes(run.id) ?? true),
                  }) as never,
              ),
            ),
        });
      })(),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        ServerSettings.layerTest(),
        MemoryAdmission.layerTest(),
        Layer.mock(CommandRunner.CommandRunner)({}),
        // No thread here delegated to the box, so a send there is no follow-up.
        Layer.mock(RemoteDelegation.RemoteDelegation)({
          followUp: (_scope, _environmentId, _request, sent) => Effect.succeed(sent),
        }),
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.mock(SettlementRequests)({}),
        Layer.mock(PeerLinkBack.PeerLinkBack)({}),
        Layer.mock(SharedSettings.SharedSettings)({}),
      ),
    ),
    Layer.fresh,
  );
  const here = yield* Layer.build(layerHere);
  const server = Context.get(here, McpServer.McpServer);
  const scopeOf = (
    caller: string,
    capabilities: ReadonlySet<McpInvocationContext.McpCapability> = new Set(["orchestration"]),
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: laptop.environmentId,
    requestNamespace: `provider-session:${caller}`,
    thread: {
      threadId: ThreadId.make(caller),
      providerSessionId: `provider-session:${caller}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities,
    issuedAt: 1,
  });
  const call = (
    caller: string,
    name: string,
    args: Record<string, unknown>,
    capabilities?: ReadonlySet<McpInvocationContext.McpCapability>,
  ) =>
    server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeOf(caller, capabilities),
        ),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
  const callAsClient = (name: string, args: Record<string, unknown>) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...scopeOf("outside-client"),
        requestNamespace: "client:session-1",
        thread: undefined,
        client: { sessionId: "session-1", label: "claude.ai", access: "read-only" },
      }),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
  return {
    links: Context.get(linking, PeerLinks.PeerLinks),
    call,
    callAsClient,
    reviewPolls,
    threadWaits,
  };
});

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

it.live("reports the offline relay through the link list and forwarded tools", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox(yield* Ref.make<Seen>(nothingSeen), yield* Ref.make(""));
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      const list = a.call("thread:laptop-full", "t3_environment_links", {});
      const read = a.call("thread:laptop-full", "t3_thread_list", {
        environmentId: box.environmentId,
        projectId: boxProject,
      });
      expect((yield* read).isError).toBe(false);

      expect(PEER_OFFLINE_MESSAGE).toBe(
        "The peer is offline: the relay has no connected origin. Bring the machine or its T3.CodeShip app back online.",
      );
      for (const edge of [
        { status: 530, body: "error code: 1033" },
        { status: 502, body: "<html>Bad gateway: canary-secret</html>" },
        {
          status: 502,
          body: '{"error":"upstream unavailable","detail":"canary-secret"}',
          contentType: "application/json",
        },
      ]) {
        yield* Ref.set(b.relayError, edge);
        const [failed, listed] = yield* Effect.all([read, list], { concurrency: "unbounded" });
        expect(yield* a.links.resolve(box.environmentId).pipe(Effect.flip)).toMatchObject({
          reason: "unreachable",
          message: PEER_OFFLINE_MESSAGE,
        });
        expect(failed.isError).toBe(true);
        const content = failed.content[0];
        expect(content?.type === "text" ? JSON.parse(content.text) : content).toMatchObject({
          code: "peer_offline",
          executed: "no",
          message: PEER_OFFLINE_MESSAGE,
        });
        expect(listed.structuredContent).toMatchObject({
          links: [{ status: "unreachable", lastError: PEER_OFFLINE_MESSAGE }],
        });
        expect(JSON.stringify(listed.structuredContent)).not.toContain("versionWarning");
        expect(JSON.stringify([failed.content, listed.structuredContent])).not.toContain(edge.body);
      }

      yield* Ref.set(b.relayError, undefined);
      expect((yield* read).isError).toBe(false);
      expect((yield* list).structuredContent).toMatchObject({
        links: [{ status: "reachable", lastError: null }],
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("an agent here works on a linked environment's threads within its own modes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

      const listed = yield* a.call("thread:laptop-full", "t3_environment_links", {});
      expect(listed.structuredContent).toMatchObject({
        environmentId: laptop.environmentId,
        links: [
          { environmentId: box.environmentId, label: "Box", status: "reachable", access: "auto" },
        ],
        appList: PEER_LINK_AGENTS_ONLY_NOTE,
      });

      const threads = yield* a.call("thread:laptop-full", "t3_thread_list", {
        environmentId: box.environmentId,
        projectId: boxProject,
        fields: "full",
      });
      expect(threads.isError).toBe(false);
      expect(threads.structuredContent).toMatchObject({
        projectId: boxProject,
        threads: [{ threadId: boxThread, runtimeMode: "auto" }],
      });

      // A full-access agent here is held to the link's `auto` there, which
      // the box's `auto` thread is within.
      const sent = yield* a.call("thread:laptop-full", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Carry on there.",
        clientRequestId: "send-1",
      });
      expect(sent.isError).toBe(false);
      expect(sent.structuredContent).toMatchObject({ threadId: boxThread, delivery: "started" });
      // The box records which thread here sent it.
      expect((yield* Ref.get(seen)).sends[0]?.linkedSender).toEqual({
        environmentId: laptop.environmentId,
        threadId: "thread:laptop-full",
        title: "thread:laptop-full",
      });
      // The message there serves the work the agent's own turn here serves.
      expect((yield* Ref.get(seen)).sends[0]?.demandId).toBe(laptopDemand);

      // A plan-mode agent here may not steer that thread there: the box
      // refuses it, because the call carries the agent's own modes.
      const planned = yield* a.call("thread:laptop-plan", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Change course.",
      });
      expect(failureOf(planned)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);

      // stop=true stops the thread there as its Stop button does: the whole
      // thread and the tasks it delegated, not just the running turn.
      const stopped = yield* a.call("thread:laptop-full", "t3_thread_interrupt", {
        environmentId: box.environmentId,
        threadId: boxThread,
        stop: true,
        clientRequestId: "stop-1",
      });
      expect(stopped.structuredContent).toMatchObject({
        threadId: boxThread,
        runId: boxRun,
        status: "interrupt_requested",
      });
      expect((yield* Ref.get(seen)).stops).toEqual([
        `thread.stop ${boxThread}`,
        `delegated-tasks.stop ${boxThread}`,
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "the box passes red checks on main for the laptop's reviewer, not for its ordinary chat",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen = yield* Ref.make<Seen>(nothingSeen);
        const linkSession = yield* Ref.make("");
        // The box enforces its gates: only a drain sender's message passes red checks on main.
        const admission = RepoConcurrencyAdmission.layerTest({
          withReservation: (input, use) =>
            Effect.gen(function* () {
              const drains = input.linkedSenderDrains === true;
              const decision = {
                allowed: drains,
                activeCount: 0,
                requestedCount: 1,
                limit: 4,
                repoKey: "github.com/gigazoro/codeship",
                breakdown: [],
                ...(drains ? {} : { gateFailure: "main_red" as const }),
              };
              if (!drains) return { admitted: false as const, decision };
              return { admitted: true as const, decision, value: yield* use(decision) };
            }),
        });
        const b = yield* serveBox(seen, linkSession, admission);
        const a = yield* makeLaptop;
        yield* linkTo(a.links, b, "auto");
        yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

        const sendFrom = (caller: string, clientRequestId: string) =>
          a.call(caller, "t3_thread_send", {
            environmentId: box.environmentId,
            threadId: boxIdleThread,
            message: "Address the review.",
            clientRequestId,
          });
        expect((yield* sendFrom(laptopReviewer, "review-1")).isError).toBe(false);
        expect((yield* sendFrom("thread:laptop-full", "ordinary-1")).isError).toBe(false);

        const sends = (yield* Ref.get(seen)).sends;
        expect(sends.map((send) => [send.linkedSender?.drains, send.holdForRepoCap])).toEqual([
          [true, undefined],
          [undefined, true],
        ]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a linked machine sends its admission log only for view full (AB#12633)", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const decisions = [{ time: "2026-12-25T03:00:00.000Z", decision: "held" }];
      const b = yield* serveBox(
        yield* Ref.make<Seen>(nothingSeen),
        yield* Ref.make(""),
        Layer.mock(RepoConcurrencyAdmission.RepoConcurrencyAdmission)({
          recentDecisions: Effect.succeed(decisions),
          lastObservedFleetSeats: Effect.succeed(0),
        }),
      );
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      const ask = (args: Record<string, unknown>) =>
        a.call("thread:laptop-full", "orchestrator_capabilities", {
          environmentId: box.environmentId,
          ...args,
        });

      const ordinary = yield* ask({});
      expect(ordinary.structuredContent).toMatchObject({ capacity: { activeThreads: 0 } });
      expect(ordinary.structuredContent).not.toHaveProperty("capacity.recentAdmissionDecisions");
      expect((yield* ask({ view: "full" })).structuredContent).toMatchObject({
        capacity: { recentAdmissionDecisions: decisions },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest), withIsolatedMachineChecks),
);

it.effect("an agent here reaches a thread by the link a tool returned, here or linked", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

      const listed = yield* a.call("thread:laptop-full", "t3_thread_list", {
        environmentId: box.environmentId,
        projectId: boxProject,
      });
      const link = (listed.structuredContent as { threads: ReadonlyArray<{ link: string }> })
        .threads[0]!.link;
      const href = `t3-thread://v2/${box.environmentId}/${boxThread}`;
      expect(link).toBe(`[${boxThread}](${href})`);

      const waited = yield* a.call("thread:laptop-full", "t3_thread_wait", { threadId: link });
      expect(waited.structuredContent).toMatchObject({ threadId: boxThread, status: "completed" });
      expect(yield* Ref.get(a.threadWaits)).toEqual([
        "thread:laptop-full run:laptop-full t3_thread_wait",
        "released",
      ]);

      const sent = yield* a.call("thread:laptop-full", "t3_thread_send", {
        threadId: href,
        message: "Carry on there.",
      });
      expect(sent.structuredContent).toMatchObject({ threadId: boxThread, delivery: "started" });
      expect((yield* Ref.get(seen)).sends).toMatchObject([{ threadId: boxThread }]);

      const conflicting = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: laptop.environmentId,
        threadId: link,
      });
      expect(failureOf(conflicting)).toMatchObject({ code: "invalid_request" });

      const unknown = yield* a.call("thread:laptop-full", "t3_thread_read", {
        threadId: "<t3-thread://v2/environment-elsewhere/thread:x>",
      });
      expect(failureOf(unknown)?.message).toContain("environment-elsewhere");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a forwarded wait short and its retries scoped to the caller", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

      const waited = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 600_000,
      });
      expect(waited.structuredContent).toEqual({
        threadId: boxThread,
        runId: boxRun,
        status: "completed",
        timedOut: false,
      });
      // One capped piece, so the caller's MCP request returns before its client times out.
      expect((yield* Ref.get(seen)).waits.map(({ timeoutMs }) => timeoutMs)).toEqual([45_000]);

      const send = (caller: string, clientRequestId: string) =>
        a.call(caller, "t3_thread_send", {
          environmentId: box.environmentId,
          threadId: boxThread,
          message: "Once.",
          clientRequestId,
        });
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-other", "same-key");
      const [first, retried, other] = (yield* Ref.get(seen)).sends.map((input) => input.commandId);
      // The box sees every caller here as the one link, so the key is scoped
      // to its caller before it leaves: a retry matches, another agent's same
      // key does not.
      expect(retried).toBe(first);
      expect(other).not.toBe(first);
      expect(first).not.toContain("same-key");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("launches in a linked environment with the caller's modes, retry-safe", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
      const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      const launch = (caller: string, args: Record<string, unknown> = {}) =>
        a.call(caller, "t3_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Run the suite there",
          modelSelection: codex,
          message: "Run the suite.",
          clientRequestId: "launch-1",
          ...args,
        });

      const first = yield* launch("thread:laptop-plan");
      expect(first.isError).toBe(false);
      expect(first.structuredContent).toMatchObject({
        projectId: boxProject,
        modelSelection: codex,
      });
      const retried = yield* launch("thread:laptop-plan");
      const [launched, relaunched] = (yield* Ref.get(seen)).launches;
      // The thread there runs with the caller's own modes here, below the
      // link's full access, and a retry asks for the same thread.
      expect(launched).toMatchObject({ runtimeMode: "full-access", interactionMode: "plan" });
      expect(relaunched?.threadId).toBe(launched?.threadId);
      expect(retried.structuredContent).toEqual(first.structuredContent);

      // An escalation past the caller's own modes is refused here.
      const escalated = yield* launch("thread:laptop-plan", { interactionMode: "default" });
      expect(failureOf(escalated)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      // A pending upload lives here, so it cannot go along.
      yield* Ref.set(b.bearers, []);
      const withUpload = yield* launch("thread:laptop-full", {
        clientRequestId: "launch-2",
        attachments: [
          { type: "image", id: "upload-1", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
        ],
      });
      expect(failureOf(withUpload)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* Ref.get(seen)).launches).toHaveLength(2);

      // The thread there serves the demand of the turn that launched it here; a caller whose turn
      // names none still starts one demand there, the same on a retry.
      expect(launched?.initialMessage?.demandId).toBe(
        originalDemandId(
          "thread-launch",
          launched!.threadId!,
          launched!.initialMessage!.messageId!,
        ),
      );
      expect(relaunched?.initialMessage?.demandId).toBe(launched?.initialMessage?.demandId);
      yield* launch("thread:laptop-full", { clientRequestId: "launch-3" });
      expect((yield* Ref.get(seen)).launches[2]?.initialMessage?.demandId).toBe(laptopDemand);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("an agent's launch in a linked environment is top-level, whatever it claims", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

      // Only delegate_task records the parent's side of a delegation, so a
      // child claimed here would be hidden there with no parent listing it.
      const launched = yield* a.call("thread:laptop-full", "t3_thread_launch", {
        environmentId: box.environmentId,
        projectId: boxProject,
        title: "Run the suite there",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        message: "Run the suite.",
        clientRequestId: "launch-claimed-child",
        delegatedFrom: {
          environmentId: laptop.environmentId,
          threadId: "thread:laptop-full",
          title: "Laptop thread",
        },
      });
      expect(failureOf(launched)).toBeUndefined();
      const [received] = (yield* Ref.get(seen)).launches;
      expect(received?.delegatedFrom).toBeUndefined();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("brings a repository to a linked environment, only through full access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const b = yield* serveBox(seen, yield* Ref.make(""));
      const a = yield* makeLaptop;
      const clone = { repository: "pingdotgg/t3code", destinationPath: "/home/box/t3code" };
      const register = { title: "t3code", workspaceRoot: "/home/box/t3code" };

      yield* linkTo(a.links, b, "full-access");
      const cloned = yield* a.call("thread:laptop-full", "t3_project_clone", {
        environmentId: box.environmentId,
        ...clone,
      });
      expect(cloned.structuredContent).toMatchObject({ cwd: clone.destinationPath });
      const created = yield* a.call("thread:laptop-full", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(created.structuredContent).toMatchObject(register);
      expect((yield* Ref.get(seen)).clones).toEqual([clone]);
      expect((yield* Ref.get(seen)).projects).toMatchObject([register]);

      // A plan-mode agent here may not, and nothing leaves.
      yield* Ref.set(b.bearers, []);
      const planned = yield* a.call("thread:laptop-plan", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(failureOf(planned)).toMatchObject({ code: "capability_denied" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Nor may a full-access agent through a link with less: the box holds it.
      yield* linkTo(a.links, b, "auto");
      for (const [name, args] of [
        ["t3_project_clone", clone],
        ["t3_project_create", register],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, {
          environmentId: box.environmentId,
          ...args,
        });
        const failure = failureOf(refused);
        expect(failure, name).toMatchObject({ code: "capability_denied" });
        // The agent's thread is full access; what holds it is the link's access.
        expect(failure.message, name).toContain("linked environment");
        expect(failure.message, name).not.toContain("calling thread");
      }
      expect((yield* Ref.get(seen)).clones).toHaveLength(1);
      expect((yield* Ref.get(seen)).projects).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("runs any tool that takes a linked environment there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

      const there = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(there.structuredContent).toMatchObject({ threadId: boxThread, runtimeMode: "auto" });
      const pinned = yield* a.call("thread:laptop-full", "t3_thread_organize", {
        environmentId: box.environmentId,
        threadId: boxThread,
        action: "pin",
      });
      expect(pinned.isError).toBe(false);
      expect((yield* Ref.get(seen)).stops).toEqual([`thread.pin ${boxThread}`]);
      // A cursorless read from here gets the newest page there, as it does locally.
      const read = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(read.isError).toBe(false);
      const clientRead = yield* a.callAsClient("t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(clientRead.isError).toBe(false);
      expect((yield* Ref.get(seen)).reads).toEqual([
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
      ]);

      // This environment's own id keeps the call here.
      const own = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: laptop.environmentId,
      });
      expect(own.structuredContent).toMatchObject({
        threadId: "thread:laptop-full",
        runtimeMode: "full-access",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses what a linked environment cannot take before anything leaves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
      yield* Ref.set(b.bearers, []);

      const unknown = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: EnvironmentId.make("environment-elsewhere"),
        threadId: boxThread,
      });
      expect(failureOf(unknown)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // The box sees only the link's credential, so one that may not control
      // threads here may not reach them there either.
      const previewOnly = new Set<McpInvocationContext.McpCapability>(["preview"]);
      for (const [name, args] of [
        ["t3_environment_links", {}],
        ["t3_project_list", { environmentId: box.environmentId }],
        ["t3_thread_list", { environmentId: box.environmentId, projectId: boxProject }],
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        ["t3_thread_wait", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "Carry on there." },
        ],
        [
          "t3_thread_organize",
          { environmentId: box.environmentId, threadId: boxThread, action: "archive" },
        ],
        [
          "t3_thread_launch",
          {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Start there",
            modelSelection: { instanceId: "codex", model: "gpt-5" },
            message: "Start there.",
          },
        ],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, args, previewOnly);
        expect(failureOf(refused), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Work a desk's link started here never uses this laptop's links: the
      // box would see the laptop, not the desk, so its fence could not hold.
      for (const [name, args] of [
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "From the desk." },
        ],
        [
          "t3_thread_launch",
          { environmentId: box.environmentId, projectId: boxProject, title: "x" },
        ],
      ] as const) {
        const relayed = yield* a.call("thread:laptop-from-desk", name, args);
        expect(failureOf(relayed), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses a launch there above the link's access, naming the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

      // A full-access agent here asks for more than the link allows there.
      const launchAboveLink = a.call("thread:laptop-full", "t3_thread_launch", {
        environmentId: box.environmentId,
        projectId: boxProject,
        title: "Run the suite there",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        message: "Run the suite.",
        runtimeMode: "full-access",
      });
      const { message } = failureOf(yield* launchAboveLink);
      expect(message).toContain('"Box"');
      expect(message).toContain("auto");
      expect(message).toContain("full-access");
      expect(message).not.toContain("parent mode");
      expect((yield* Ref.get(seen)).launches).toEqual([]);

      // Once the link has expired, that is what the agent needs to hear.
      yield* TestClock.adjust(Duration.days(31));
      expect(failureOf(yield* launchAboveLink).message).toContain("expired");
      // A 15 s poll left on would have run 178,560 times on each side.
      expect((yield* Ref.get(seen)).reviewPolls).toBe(0);
      expect(yield* Ref.get(a.reviewPolls)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const refusedRead = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const beforePositionRefusal = refusedRead(
  `Invalid parameters for tool 't3_thread_read': Unknown argument "beforePosition". Accepted arguments: limit, view.`,
);

it("recognizes only a validation refusal of beforePosition", () => {
  const cases: Array<[OrchestratorMcpFailure, boolean]> = [
    [beforePositionRefusal, true],
    [
      refusedRead(
        `Invalid parameters for tool 't3_thread_read': Unknown arguments "runLimit", "beforePosition". Accepted arguments: limit.`,
      ),
      true,
    ],
    [refusedRead(`Invalid parameters for tool 't3_thread_read': Unknown argument "limit".`), false],
    // A thread id can carry the same words; only the refusal's code and prefix count.
    [
      new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: `Thread Unknown argument "beforePosition". Accepted arguments: x. is no longer available.`,
      }),
      false,
    ],
  ];
  for (const [failure, expected] of cases) {
    expect(PeerForwarding.refusesBeforePosition(failure)).toBe(expected);
  }
});

it.effect("retries a newest-page read without its cursor when the peer refuses the cursor", () =>
  Effect.gen(function* () {
    const sent: Array<unknown> = [];
    const olderPeer = (args: unknown): Effect.Effect<string, OrchestratorMcpFailure> => {
      sent.push(args);
      return "beforePosition" in (args as object)
        ? Effect.fail(beforePositionRefusal)
        : Effect.succeed("forward page");
    };
    const params = { threadId: "thread:box-auto", limit: 35 };
    const newest = { ...params, beforePosition: Number.MAX_SAFE_INTEGER };

    const page = yield* PeerForwarding.readNewestOrRetry(olderPeer, newest, params);

    expect(page).toBe("forward page");
    expect(sent).toEqual([newest, params]);
  }),
);
