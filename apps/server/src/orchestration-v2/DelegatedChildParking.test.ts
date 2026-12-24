import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import {
  SourceControlProviderError,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CommandRunner from "../commandRunner/CommandRunner.ts";
import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as WorkspaceGuard from "../workspace/WorkspaceGuard.ts";
import * as WorktreeOwnershipStore from "../workspace/WorktreeOwnershipStore.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ParkedWork from "./ParkedWork.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { layerNoTaskFolders } from "./ProviderTurnStartService.testkit.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const PROJECT_ID = ProjectId.make("project:delegated-parking");
const ENV_ID = EnvironmentId.make("env:delegated-parking");
const NOW_ISO = "2026-12-22T14:00:00.000Z";
const CHILD_DONE_ISO = "2026-12-22T01:00:00.000Z";

const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Provider execution is deferred in parking tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const makeFixture = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const config = yield* ServerConfig.ServerConfig;

  const repoRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-delegate-park-repo-" });
  const childWorktree = path.join(config.worktreesDir, "delegated-parking", "child-wt");
  yield* fileSystem.makeDirectory(path.dirname(childWorktree), { recursive: true });

  const git = (cwd: string, args: ReadonlyArray<string>) =>
    driver
      .execute({ operation: "test.delegate-park", cwd, args: [...args] })
      .pipe(Effect.map((result) => result.stdout.trim()));

  yield* git(repoRoot, ["init", "-b", "main"]);
  yield* fileSystem.writeFileString(path.join(repoRoot, "README.md"), "base\n");
  yield* git(repoRoot, ["add", "README.md"]);
  yield* git(repoRoot, [
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=Test",
    "commit",
    "-m",
    "Initial commit",
  ]);
  const baseSha = yield* git(repoRoot, ["rev-parse", "HEAD"]);

  yield* git(repoRoot, ["worktree", "add", "-b", "feat/child-work", childWorktree, "main"]);
  yield* fileSystem.writeFileString(
    path.join(childWorktree, "feature.ts"),
    "export const v = 1;\n",
  );
  yield* git(childWorktree, ["add", "feature.ts"]);
  yield* git(childWorktree, [
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=Test",
    "commit",
    "-m",
    "Unmerged child work",
  ]);
  const childHeadSha = yield* git(childWorktree, ["rev-parse", "HEAD"]);
  yield* fileSystem.writeFileString(path.join(childWorktree, "draft.txt"), "uncommitted note\n");

  const activation = yield* Deferred.make<void>();
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest({
    sidebarAutoParkIdleHours: 12,
    sidebarAutoSettleAfterDays: null,
    sidebarAutoSettleIdleLandedHours: null,
    sidebarAutoSettleOnMerge: false,
  });
  const layerProject = Layer.mock(ProjectService.ProjectService)({
    getById: (id) =>
      Effect.succeedSome({
        id,
        title: "Delegated Parking Repo",
        workspaceRoot: repoRoot,
        repositoryIdentity: null,
        scripts: [],
      } as never),
  });
  const layerProjectStore = Layer.mock(ProjectStore.ProjectStoreV2)({
    listShells: () =>
      Effect.succeed([
        {
          id: PROJECT_ID,
          title: "Delegated Parking Repo",
          workspaceRoot: repoRoot,
          repositoryIdentity: null,
          scripts: [],
          createdAt: DateTime.makeUnsafe(CHILD_DONE_ISO),
          updatedAt: DateTime.makeUnsafe(CHILD_DONE_ISO),
          deletedAt: null,
        } as never,
      ]),
    getShell: (id) =>
      Effect.succeedSome({
        id,
        title: "Delegated Parking Repo",
        workspaceRoot: repoRoot,
        repositoryIdentity: null,
        scripts: [],
        createdAt: DateTime.makeUnsafe(CHILD_DONE_ISO),
        updatedAt: DateTime.makeUnsafe(CHILD_DONE_ISO),
        deletedAt: null,
      } as never),
    get: (id) =>
      Effect.succeedSome({
        id,
        title: "Delegated Parking Repo",
        workspaceRoot: repoRoot,
        repositoryIdentity: null,
        scripts: [],
      } as never),
  });
  const layerPlatform = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.succeed(ServerConfig.ServerConfig, config),
    layerDatabase,
    layerSettings,
    layerProject,
    layerProjectStore,
    Layer.succeed(ServerActivation, Deferred.await(activation)),
    MemoryAdmission.layerTest(),
    ManagedPolicy.layerTest(),
  );
  const layerVcsProcess = VcsProcess.layer.pipe(Layer.provideMerge(layerPlatform));
  const layerGitDriver = GitVcsDriver.layer.pipe(Layer.provideMerge(layerVcsProcess));
  const layerCore = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProjectConfig.layer),
    Layer.provideMerge(layerGitDriver),
  );

  const layerProjection = ProjectionStore.layer.pipe(Layer.provide(layerCore));
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerCore));
  const layerOwnership = WorktreeOwnershipStore.layer.pipe(Layer.provide(layerCore));
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "delegated-child-parking" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false, inMemoryCheckpoints: true },
  ).pipe(Layer.provide(Layer.mergeAll(layerCore, layerProjection)));

  const layerGitManager = GitManager.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCore,
        layerProjection,
        Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
          resolveLink: () => undefined,
          resolve: ({ cwd }) =>
            Effect.fail(
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("unknown"),
                operation: "resolve",
                cwd,
                detail: "No source control provider in tests",
              }),
            ),
        }),
        Layer.mock(TextGeneration.TextGeneration)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" }),
        }),
        Layer.mock(PullRequestService.PullRequestService)({}),
      ),
    ),
  );
  const layerGitWorkflow = GitWorkflowService.layer.pipe(
    Layer.provide(Layer.mergeAll(layerCore, layerProjection, layerGitManager)),
  );
  const layerWorkspaceGuard = WorkspaceGuard.layer.pipe(
    Layer.provide(Layer.mergeAll(layerCore, layerGitWorkflow, layerOwnership, layerNoTaskFolders)),
  );
  const layerParkedWork = ParkedWork.layer.pipe(Layer.provide(layerCore));
  const layerThreadManagement = ThreadManagementService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCore,
        layerOrchestrator,
        layerProjection,
        layerReceipts,
        layerWorkspaceGuard,
      ),
    ),
  );
  const layerSettlement = Layer.effect(
    ThreadSettlementService.ThreadSettlementServiceV2,
    ThreadSettlementService.make,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCore,
        layerOrchestrator,
        layerProjection,
        layerGitManager,
        layerGitWorkflow,
        layerOwnership,
        layerParkedWork,
        PendingSettleScripts.layer,
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: () => Effect.succeed(null),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.mock(PullRequestService.PullRequestService)({
          subscribeMerges: Effect.succeed(Stream.empty),
          subscribeRefreshes: Stream.empty,
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          subscribeChanges: Effect.succeed(Stream.empty),
        }),
        Layer.mock(TerminalManager.TerminalManager)({
          hasActiveSubprocess: () => Effect.succeed(false),
          closeOnSettle: () => Effect.void,
        }),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" as const }),
        }),
      ),
    ),
  );
  const layerMcp = OrchestratorMcpService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCore,
        layerThreadManagement,
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(PeerLinks.PeerLinks)({}),
      ),
    ),
  );

  const layer = Layer.mergeAll(
    layerProjection,
    layerOwnership,
    layerOrchestrator,
    layerWorkspaceGuard,
    layerThreadManagement,
    layerSettlement,
    layerMcp,
  ).pipe(Layer.provideMerge(layerCore));

  return { repoRoot, childWorktree, baseSha, childHeadSha, git, activation, layer };
});

const baseTestLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-delegate-park-cfg-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect(
  "parks a delegated child idle 13h once a remote holds its unmerged commits, reports its ref in task_status, and reattaches on resume",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(CHILD_DONE_ISO));
        const fixture = yield* makeFixture;
        const { repoRoot, childWorktree, baseSha, childHeadSha, git, activation } = fixture;

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const ownership = yield* WorktreeOwnershipStore.WorktreeOwnershipStore;
          const settlement = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          const doneAt = DateTime.makeUnsafe(CHILD_DONE_ISO);
          const parentId = ThreadId.make("thread:e2e-park:parent");
          const childId = ThreadId.make("thread:e2e-park:child");
          const taskId = NodeId.make("node:e2e-park:task");
          const parentRunId = RunId.make("run:e2e-park:parent:1");
          const childRunId = RunId.make("run:e2e-park:child:1");

          const parentThread: OrchestrationV2AppThread = {
            id: parentId,
            projectId: PROJECT_ID,
            title: "Parent coordinator",
            modelSelection,
            providerInstanceId: instanceId,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              rootThreadId: parentId,
              parentThreadId: null,
              relationshipToParent: null,
            },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            createdAt: doneAt,
            updatedAt: doneAt,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          };
          const childThread: OrchestrationV2AppThread = {
            ...parentThread,
            id: childId,
            title: "Delegated implementation child",
            branch: "feat/child-work",
            worktreePath: childWorktree,
            createdBy: "agent",
            creationSource: "mcp",
            lineage: {
              rootThreadId: parentId,
              parentThreadId: parentId,
              relationshipToParent: "subagent",
            },
            forkedFrom: { type: "node", nodeId: taskId },
          };
          const completedRun = (threadId: ThreadId, id: RunId): OrchestrationV2Run => ({
            id,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`msg:${id}`),
            rootNodeId: NodeId.make(`root:${id}`),
            activeAttemptId: null,
            status: "completed",
            requestedAt: doneAt,
            startedAt: doneAt,
            completedAt: doneAt,
            checkpointId: null,
            contextHandoffId: null,
          });
          const subagent: OrchestrationV2Subagent = {
            id: taskId,
            threadId: parentId,
            runId: parentRunId,
            parentNodeId: NodeId.make(`root:${parentRunId}`),
            origin: "app_owned",
            createdBy: "agent",
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            providerThreadId: null,
            childThreadId: childId,
            nativeTaskRef: null,
            prompt: "Implement feature in a separate worktree",
            title: "Delegated implementation child",
            model: modelSelection.model,
            status: "completed",
            result: "Committed feat/child-work.",
            startedAt: doneAt,
            completedAt: doneAt,
            updatedAt: doneAt,
          };

          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e2e-park:parent-created"),
                type: "thread.created",
                threadId: parentId,
                occurredAt: doneAt,
                payload: parentThread,
              },
              {
                id: EventId.make("e2e-park:parent-run"),
                type: "run.created",
                threadId: parentId,
                runId: parentRunId,
                occurredAt: doneAt,
                payload: completedRun(parentId, parentRunId),
              },
              {
                id: EventId.make("e2e-park:child-created"),
                type: "thread.created",
                threadId: childId,
                occurredAt: doneAt,
                payload: childThread,
              },
              {
                id: EventId.make("e2e-park:child-run"),
                type: "run.created",
                threadId: childId,
                runId: childRunId,
                occurredAt: doneAt,
                payload: completedRun(childId, childRunId),
              },
              {
                id: EventId.make("e2e-park:subagent"),
                type: "subagent.updated",
                threadId: parentId,
                nodeId: taskId,
                occurredAt: doneAt,
                payload: subagent,
              },
            ],
          });

          // Simulate an older head recorded at turn start, before the child's unmerged commit.
          yield* ownership.upsertWorkspace({
            worktreePath: childWorktree,
            projectId: PROJECT_ID,
            branch: "feat/child-work",
            headState: "branch",
            lastKnownHeadSha: baseSha,
          });

          // Before parking: child holds a capacity worktree entry.
          assert.isTrue(
            (yield* projections.getRepoCapacityWorktrees()).some(
              (entry) => entry.threadId === childId,
            ),
          );

          // Advance 13 hours and run ThreadSettlementService with real ParkedWork. The commit exists
          // only here, and its parent learns of a park only by asking, so the child stays in view.
          yield* TestClock.setTime(Date.parse(NOW_ISO));
          yield* settlement.start();
          yield* Deferred.succeed(activation, undefined);
          yield* settlement.drain;
          assert.isNull((yield* projections.getThread(childId)).settledOverride);
          assert.deepEqual(
            (yield* settlement.recentDecisions)
              .filter((decision) => decision.threadId === childId)
              .map((decision) => decision.reason),
            ["park-held-local-only"],
          );

          // Someone pushes the branch; the hourly look finds it and parks the child.
          const remote = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-delegate-park-remote-",
          });
          yield* git(remote, ["init", "--bare"]);
          yield* git(repoRoot, ["remote", "add", "origin", remote]);
          yield* git(childWorktree, ["push", "origin", "feat/child-work"]);
          yield* TestClock.adjust("1 hour");
          // The sweep this wakes may still read the minute it slept until, so later ones follow.
          yield* settlement.drain.pipe(
            Effect.andThen(projections.getThread(childId)),
            Effect.tap((child) =>
              child.settledOverride === null ? TestClock.adjust("1 minute") : Effect.void,
            ),
            Effect.repeat({ while: (child) => child.settledOverride === null, times: 10 }),
          );

          const parkedChild = yield* projections.getThread(childId);
          assert.equal(parkedChild.settledOverride, "settled");
          assert.equal(parkedChild.settledReason, "parked");
          assert.isNotNull(parkedChild.parkedWork);
          assert.equal(parkedChild.parkedWork?.sha, childHeadSha);
          assert.match(parkedChild.parkedWork?.ref ?? "", /^refs\/t3\/parked\//);

          // Verified ref exists in Git, points to childHeadSha, and leaves worktree/draft untouched.
          assert.equal(
            yield* git(repoRoot, [
              "rev-parse",
              "--verify",
              `${parkedChild.parkedWork!.ref}^{commit}`,
            ]),
            childHeadSha,
          );
          assert.equal(
            yield* fileSystem.readFileString(path.join(childWorktree, "draft.txt")),
            "uncommitted note\n",
          );
          // Ownership store recorded the parked tip for unsettle-then-send recovery.
          assert.equal(
            (yield* ownership.getWorkspace(childWorktree))?.lastKnownHeadSha,
            childHeadSha,
          );
          // Capacity worktree slot is freed once settled as parked.
          assert.isFalse(
            (yield* projections.getRepoCapacityWorktrees()).some(
              (entry) => entry.threadId === childId,
            ),
          );

          // Parent's task_status and t3_thread_read both report the verified parked ref and SHA.
          const parentScope: McpThreadInvocationScope = {
            environmentId: ENV_ID,
            requestNamespace: "test:parent",
            thread: {
              threadId: parentId,
              providerSessionId: "session:parent",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: Date.parse(NOW_ISO),
          };
          const statusWhileParked = yield* mcp.taskStatus(parentScope, taskId);
          assert.deepEqual(statusWhileParked.parkedWork, {
            ref: parkedChild.parkedWork!.ref,
            sha: childHeadSha,
          });
          const readWhileParked = yield* mcp.readThread(parentScope, { threadId: childId });
          assert.equal(readWhileParked.thread.settled, true);
          assert.equal(readWhileParked.thread.settledReason, "parked");
          assert.deepEqual(readWhileParked.thread.parkedWork, {
            ref: parkedChild.parkedWork!.ref,
            sha: childHeadSha,
          });

          // Parent wakes for a new turn, reads task_status, and resumes the parked child via t3_thread_send.
          const parentWakeRunId = RunId.make("run:e2e-park:parent:2");
          const wakeAt = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e2e-park:parent-wake-run"),
                type: "run.created",
                threadId: parentId,
                runId: parentWakeRunId,
                occurredAt: wakeAt,
                payload: {
                  ...completedRun(parentId, parentWakeRunId),
                  ordinal: 2,
                  status: "running",
                  requestedAt: wakeAt,
                  startedAt: wakeAt,
                  completedAt: null,
                },
              },
            ],
          });
          yield* mcp.sendToThread(parentScope, {
            threadId: childId,
            message: "Continue work on feat/child-work",
            clientRequestId: "resume-parked-child-1",
          });
          const workspaceGuard = yield* WorkspaceGuard.WorkspaceGuard;
          const ensuredIntact = yield* workspaceGuard.ensure(
            yield* projections.getThread(childId),
            {
              entryPoint: "turn-start",
              readOnly: false,
              explicitRetry: false,
            },
          );
          assert.equal(ensuredIntact._tag, "live");
          const resumedChild = yield* projections.getThread(childId);
          assert.isNull(resumedChild.settledOverride);
          assert.isNull(resumedChild.settledReason);
          assert.isNull(resumedChild.parkedWork);
          assert.equal(resumedChild.worktreePath, childWorktree);
          assert.equal(yield* git(childWorktree, ["rev-parse", "HEAD"]), childHeadSha);
          assert.equal(
            yield* fileSystem.readFileString(path.join(childWorktree, "draft.txt")),
            "uncommitted note\n",
          );
          assert.equal(
            yield* git(repoRoot, [
              "rev-parse",
              "--verify",
              `${parkedChild.parkedWork!.ref}^{commit}`,
            ]),
            childHeadSha,
          );
          const statusAfterResume = yield* mcp.taskStatus(parentScope, taskId);
          assert.isUndefined(statusAfterResume.parkedWork);

          // Bonus check (critique objection 1): complete the child's resumed run, its follow-up task,
          // and the parent turn; re-park, externally delete worktree + branch, unsettle, then send.
          const childRuns = (yield* projections.getThreadRecords(childId, ["runs"])).runs;
          const resumedRun = childRuns.find((run) => run.id !== childRunId)!;
          const parentSubagents = (yield* projections.getThreadRecords(parentId, ["subagents"]))
            .subagents;
          const followUpSubagents = parentSubagents.filter(
            (entry) => entry.childThreadId === childId && entry.status !== "completed",
          );
          const reparkParentResultAt = followUpSubagents.length > 0 ? wakeAt : doneAt;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e2e-park:child-resumed-completed"),
                type: "run.updated",
                threadId: childId,
                runId: resumedRun.id,
                occurredAt: wakeAt,
                payload: {
                  ...resumedRun,
                  status: "completed",
                  startedAt: wakeAt,
                  completedAt: wakeAt,
                },
              },
              ...followUpSubagents.map((followUp, index) => ({
                id: EventId.make(`e2e-park:follow-up-completed:${index}`),
                type: "subagent.updated" as const,
                threadId: parentId,
                nodeId: followUp.id,
                occurredAt: wakeAt,
                payload: {
                  ...followUp,
                  status: "completed" as const,
                  completedAt: wakeAt,
                  updatedAt: wakeAt,
                  result: "Follow-up work committed.",
                  completionDelivery: {
                    state: "acknowledged" as const,
                    observedByRunId: parentWakeRunId,
                    observedAt: NOW_ISO,
                    resultFingerprint: "follow-up-fp",
                  },
                },
              })),
              {
                id: EventId.make("e2e-park:parent-wake-completed"),
                type: "run.updated",
                threadId: parentId,
                runId: parentWakeRunId,
                occurredAt: wakeAt,
                payload: {
                  ...completedRun(parentId, parentWakeRunId),
                  ordinal: 2,
                  status: "completed",
                  requestedAt: wakeAt,
                  startedAt: wakeAt,
                  completedAt: wakeAt,
                },
              },
            ],
          });
          yield* orchestrator.dispatch({
            type: "thread.auto-settle",
            commandId: CommandId.make("e2e-park:repark"),
            threadId: childId,
            snapshotAt: (yield* projections.getThread(childId)).updatedAt,
            settledReason: "parked",
            parkedWork: parkedChild.parkedWork!,
            parentResultAt: reparkParentResultAt,
          });
          yield* fileSystem.remove(childWorktree, { recursive: true, force: true });
          yield* git(repoRoot, ["worktree", "prune"]);
          yield* git(repoRoot, ["branch", "-D", "feat/child-work"]);

          // Unsettle first (clearing thread.parkedWork), then wake parent and resume with t3_thread_send.
          yield* orchestrator.dispatch({
            type: "thread.unsettle",
            commandId: CommandId.make("e2e-park:unsettle-before-send"),
            threadId: childId,
            reason: "user",
          });
          assert.isNull((yield* projections.getThread(childId)).parkedWork);

          const parentRecoverRunId = RunId.make("run:e2e-park:parent:3");
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e2e-park:parent-recover-run"),
                type: "run.created",
                threadId: parentId,
                runId: parentRecoverRunId,
                occurredAt: wakeAt,
                payload: {
                  ...completedRun(parentId, parentRecoverRunId),
                  ordinal: 3,
                  status: "running",
                  requestedAt: wakeAt,
                  startedAt: wakeAt,
                  completedAt: null,
                },
              },
            ],
          });
          yield* mcp.sendToThread(parentScope, {
            threadId: childId,
            message: "Recover after unsettle",
            clientRequestId: "resume-after-unsettle-2",
          });
          // Turn start runs WorkspaceGuard.ensure against the unsettled thread (parkedWork is
          // already null) and still recreates the checkout at the exact verified parked tip.
          const ensured = yield* workspaceGuard.ensure(yield* projections.getThread(childId), {
            entryPoint: "turn-start",
            readOnly: false,
            explicitRetry: false,
          });
          assert.equal(ensured._tag, "recovered");
          assert.equal(yield* git(childWorktree, ["rev-parse", "HEAD"]), childHeadSha);
          assert.equal(yield* git(childWorktree, ["branch", "--show-current"]), "feat/child-work");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ).pipe(Effect.provide(baseTestLayer)),
);
