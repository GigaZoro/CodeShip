import { resultFingerprint } from "../orchestration-v2/taskResultReadEvidence.ts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  PlanId,
  ScheduledTaskId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { GitCommandError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadShell,
  OrchestrationV2AppThread,
  OrchestrationV2ServerCommand,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpFailure,
  OrchestratorMcpProviderCapability,
  OrchestratorMcpModelOption,
  OrchestratorMcpTarget,
} from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ScheduledTaskError,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import { originalDemandId } from "../orchestration-v2/demandId.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { linkedQuotaProof } from "../orchestration-v2/AutoQuotaRouting.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import {
  OrchestratorProjectionError,
  OrchestratorThreadAboveModeLimitError,
} from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { buildUnavailableProviderSnapshot } from "../provider/unavailableProviderSnapshot.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as CommandRunner from "../commandRunner/CommandRunner.ts";
import * as MachinePlacement from "../peer/MachinePlacement.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as AccountRouting from "../orchestration-v2/AccountRouting.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RepoConcurrencyAdmission from "../peer/RepoConcurrencyAdmission.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as ReviewAssignmentRegistry from "./ReviewAssignmentRegistry.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { resolveRuntimeMode } from "./delegatedTaskModes.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const encodeCapabilities = Schema.encodeEffect(OrchestratorMcpCapabilitiesResult);
// main before usageLimited: the same fields, with only an optional string reset.
const { usageLimited: _usageLimited, ...shippedFields } = OrchestratorMcpProviderCapability.fields;
const shippedResult = Schema.Struct({
  ...OrchestratorMcpCapabilitiesResult.fields,
  providers: Schema.Array(
    Schema.Struct({
      ...shippedFields,
      limitedUntil: Schema.optional(Schema.String),
      models: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          label: Schema.optional(Schema.String),
          options: Schema.optional(Schema.Array(OrchestratorMcpModelOption)),
        }),
      ),
    }),
  ),
});
const decodeShippedCapabilities = Schema.decodeEffect(shippedResult);

const decodeTarget = Schema.decodeUnknownEffect(OrchestratorMcpTarget);

const layerOrchestratorServiceWithGit = (
  git: Partial<GitVcsDriver.GitVcsDriver["Service"]>,
  memory = MemoryAdmission.layerTest(),
  links: ReadonlyArray<PeerLinkSummary> = [],
) =>
  OrchestratorMcpService.layer.pipe(
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        // Unless a test says otherwise, a project is no repository and a checkout is its folder.
        listWorktreePaths: (cwd) =>
          Effect.fail(
            new GitCommandError({
              operation: "GitVcsDriver.test",
              command: "git worktree list",
              cwd,
              detail: "Not a git repository.",
            }),
          ),
        ...git,
      }),
    ),
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({ list: Effect.succeed(links) })),
    Layer.provide(memory),
  );
const layerOrchestratorService = layerOrchestratorServiceWithGit({});

describe("OrchestratorMcpService", () => {
  it.effect.each([
    { prior: null, matchingProvider: true, recordsObservation: true },
    { prior: "failed", matchingProvider: true, recordsObservation: true },
    { prior: "completed", matchingProvider: true, recordsObservation: false },
    { prior: "failed", matchingProvider: false, recordsObservation: false },
  ] as const)(
    "command task status records a later observation after $prior with matching provider $matchingProvider",
    ({ prior, matchingProvider, recordsObservation }) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:mcp-command-observer");
        const taskId = NodeId.make("node:mcp-command-observer");
        const previous = RunId.make("run:mcp-command-first-observer");
        const current = RunId.make("run:mcp-command-next-observer");
        const providerInstanceId = ProviderInstanceId.make("codex");
        const at = DateTime.subtract(yield* DateTime.now, { minutes: 3 });
        const observations = yield* Ref.make<ReadonlyArray<RunId | null>>([]);
        const parent = {
          thread: { id: threadId },
          runs: [
            ...(prior === null
              ? []
              : [
                  {
                    id: previous,
                    status: prior,
                    ordinal: 1,
                    threadId,
                    // The same run read this result before its provider restarted on a new attempt.
                    requestedAt: DateTime.subtract(at, { minutes: 1 }),
                    activeAttemptId: RunAttemptId.make("attempt:mcp-command-restart"),
                    startedAt: DateTime.add(at, { minutes: 1 }),
                    completedAt: DateTime.add(at, { minutes: 2 }),
                  },
                ]),
            {
              id: current,
              status: "running",
              ordinal: 2,
              providerInstanceId,
              threadId,
              activeAttemptId: null,
            },
          ],
          subagents: [
            {
              id: taskId,
              threadId,
              childThreadId: null,
              origin: "app_owned",
              command: { command: "printf result", cwd: "/workspace", logPath: "/log" },
              providerInstanceId,
              status: "completed",
              result: "command result",
              completedAt: at,
              updatedAt: at,
              completionDelivery: {
                state: "acknowledged",
                observedByRunId: prior === null ? null : previous,
                ...(prior !== null && {
                  observedAt: DateTime.formatIso(at),
                  resultFingerprint: resultFingerprint("command result"),
                }),
              },
            },
          ],
        } as unknown as OrchestrationV2ThreadProjection;
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(parent),
            dispatch: (command) =>
              Effect.gen(function* () {
                assert.equal(command.type, "delegated_task.completion-delivery.observe");
                if (command.type === "delegated_task.completion-delivery.observe") {
                  assert.equal(command.source, "explicit");
                  assert.equal(command.threadId, threadId);
                  assert.equal(command.taskId, taskId);
                  yield* Ref.update(observations, (ids) => [...ids, command.observedByRunId]);
                }
                return {} as never;
              }),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-command-observer"),
          requestNamespace: "provider-session:mcp-command-observer",
          thread: {
            threadId,
            providerSessionId: "provider-session:mcp-command-observer",
            providerInstanceId: matchingProvider
              ? providerInstanceId
              : ProviderInstanceId.make("claude"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.taskStatus(scope, taskId);
          assert.equal(result.summary, "command result");
          assert.deepEqual(yield* Ref.get(observations), recordsObservation ? [current] : []);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect("retries terminal acknowledgement with a fresh command id", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-ack-parent");
      const childThreadId = ThreadId.make("thread:mcp-ack-child");
      const childRunId = RunId.make("run:mcp-ack-child");
      const taskId = NodeId.make("node:mcp-ack-task");
      const acknowledgementCommandIds = yield* Ref.make<ReadonlyArray<string>>([]);
      const acknowledgementAttempts = yield* Ref.make(0);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [
          {
            id: RunId.make("run:mcp-ack-parent"),
            status: "running",
            ordinal: 1,
            threadId: parentThreadId,
            providerInstanceId: ProviderInstanceId.make("codex"),
            activeAttemptId: null,
          },
        ],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: "terminal result",
            status: "completed",
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [
          {
            id: childRunId,
            ordinal: 1,
            status: "completed",
            startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
          {
            id: RunId.make("run:mcp-ack-continuation"),
            ordinal: 2,
            status: "failed",
            startedAt: DateTime.makeUnsafe("2026-10-03T10:02:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
          },
        ],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      let hasNestedWork = true;
      let parentActive = true;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? hasNestedWork
                  ? {
                      ...parentProjection,
                      subagents: parentProjection.subagents.map((task) => ({
                        ...task,
                        result: null,
                        status: "running" as const,
                      })),
                    }
                  : {
                      ...parentProjection,
                      runs: parentActive ? parentProjection.runs : [],
                    }
                : hasNestedWork
                  ? {
                      ...childProjection,
                      subagents: [
                        { ...parentProjection.subagents[0]!, status: "running" as const },
                      ],
                    }
                  : childProjection,
            ),
          dispatch: (command) =>
            Ref.update(acknowledgementCommandIds, (commandIds) => [
              ...commandIds,
              String(command.commandId),
            ]).pipe(
              Effect.andThen(Ref.updateAndGet(acknowledgementAttempts, (count) => count + 1)),
              Effect.flatMap((attempt) =>
                attempt === 1
                  ? Effect.fail(new Error("simulated acknowledgement failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-ack"),
        requestNamespace: "provider-session:mcp-ack",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-ack",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const pending = yield* service.taskStatus(scope, taskId);
        assert.equal(pending.status, "running");
        assert.equal(pending.workState, "waiting_for_children");
        assert.isNull(pending.summary);
        assert.equal(yield* Ref.get(acknowledgementAttempts), 0);
        hasNestedWork = false;
        const error = yield* service.taskStatus(scope, taskId).pipe(Effect.flip);
        assert.equal(error.code, "orchestration_error");

        const result = yield* service.taskStatus(scope, taskId);
        assert.equal(result.status, "completed");
        assert.equal(result.summary, "terminal result");
        assert.equal(result.latestTerminalRunId, childRunId);
        assert.equal(result.latestTerminalStatus, "completed");
        const commandIds = yield* Ref.get(acknowledgementCommandIds);
        assert.equal(commandIds.length, 2);
        assert.notEqual(commandIds[0], commandIds[1]);
        parentActive = false;
        assert.equal((yield* service.taskStatus(scope, taskId)).summary, "terminal result");
        assert.deepEqual(yield* Ref.get(acknowledgementCommandIds), commandIds);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("reports a restart-cut child as working until its continuation settles", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-restart-parent");
      const childThreadId = ThreadId.make("thread:mcp-restart-child");
      const taskId = NodeId.make("node:mcp-restart-task");
      const dispatched = yield* Ref.make(0);
      let publishedResult: string | null = null;
      let awaitsRestart = true;
      let readFails = true;
      const parentProjection = () =>
        ({
          thread: { id: parentThreadId },
          runs: [
            {
              id: RunId.make("run:mcp-restart-parent"),
              activeAttemptId: null,
              providerInstanceId: ProviderInstanceId.make("codex"),
              threadId: parentThreadId,
              ordinal: 1,
              status: "running",
            },
          ],
          contextTransfers: [],
          subagents: [
            {
              id: taskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId,
              driver: "codex",
              model: "gpt-5.6-terra",
              status: publishedResult === null ? "running" : "cancelled",
              result: publishedResult,
              completionDelivery: { state: "pending" },
            },
          ],
        }) as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [
          {
            id: RunId.make("run:mcp-restart-child"),
            ordinal: 1,
            status: "cancelled",
            delegatedTaskId: taskId,
          },
          { id: RunId.make("run:mcp-restart-later"), ordinal: 2, status: "running" },
        ],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        runtimeRequests: [],
        turnItems: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection() : childProjection),
          delegatedTaskResultPending: () =>
            readFails
              ? Effect.fail(new OrchestratorProjectionError({ threadId: childThreadId }))
              : Effect.succeed(awaitsRestart),
          dispatch: () => Ref.update(dispatched, (count) => count + 1).pipe(Effect.as({} as never)),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-restart"),
        requestNamespace: "provider-session:mcp-restart",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-restart",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const failed = yield* service.taskStatus(scope, taskId).pipe(Effect.flip);
        assert.equal(failed.code, "orchestration_error");
        assert.equal(yield* Ref.get(dispatched), 0);
        readFails = false;
        const held = yield* service.taskStatus(scope, taskId);
        assert.equal(held.status, "running");
        assert.equal(held.workState, "working");
        assert.isNull(held.summary);
        assert.equal(yield* Ref.get(dispatched), 0);
        awaitsRestart = false;
        const settled = yield* service.taskStatus(scope, taskId);
        assert.equal(settled.status, "cancelled");
        assert.equal(yield* Ref.get(dispatched), 0);
        publishedResult = "The child was cancelled.";
        const published = yield* service.taskStatus(scope, taskId);
        assert.equal(published.summary, publishedResult);
        assert.equal(yield* Ref.get(dispatched), 1);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("tells the parent to end its turn only while its task still runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-next-parent");
      const childThreadId = ThreadId.make("thread:mcp-next-child");
      const taskId = NodeId.make("node:mcp-next-task");
      let finished = false;
      let pendingRequest = false;
      const parentProjection = () =>
        ({
          thread: { id: parentThreadId },
          runs: [],
          contextTransfers: [],
          subagents: [
            {
              id: taskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId,
              driver: "codex",
              model: "gpt-5.6-terra",
              status: finished ? "completed" : "running",
              result: finished ? "done" : null,
              completionDelivery: { state: "pending" },
            },
          ],
        }) as unknown as OrchestrationV2ThreadProjection;
      const childRun = () => ({
        id: RunId.make("run:mcp-next-child"),
        ordinal: 1,
        status: finished ? ("completed" as const) : ("running" as const),
        delegatedTaskId: taskId,
      });
      const childProjection = () =>
        ({
          thread: { id: childThreadId, title: "Child task" },
          runs: [childRun()],
          contextTransfers: [],
          messages: [],
          subagents: [],
          providerThreads: [],
          runtimeRequests: pendingRequest ? [{ status: "pending" }] : [],
          nodes: [],
          turnItems: [],
        }) as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection() : childProjection()),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          getProjectThreadRecords: () => Effect.succeed(childProjection()),
          waitForThread: () =>
            Effect.succeed({
              threadId: childThreadId,
              run: childRun() as unknown as OrchestrationV2ThreadProjection["runs"][number],
              timedOut: !finished,
            }),
          dispatch: () => Effect.succeed({} as never),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-next"),
        requestNamespace: "provider-session:mcp-next",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-next",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const running = yield* service.taskStatus(scope, taskId);
        assert.equal(running.status, "running");
        assert.equal(running.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        const waiting = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(waiting.timedOut);
        assert.equal(waiting.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // A child waiting on a question or approval needs an answer, not a wake.
        pendingRequest = true;
        const asking = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(asking.timedOut);
        assert.notProperty(asking, "next");
        pendingRequest = false;

        finished = true;
        const completed = yield* service.taskStatus(scope, taskId);
        assert.equal(completed.status, "completed");
        assert.notProperty(completed, "next");
        const waited = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(waited.status, "completed");
        assert.notProperty(waited, "next");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("reports a command that waits for memory as queued, saying why", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-queued-command");
      const taskId = NodeId.make("node:mcp-queued-command");
      const waiting = "Queued until this machine has memory for it: 1 GiB of 8 GiB is available.";
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: parentThreadId },
              runs: [],
              contextTransfers: [],
              subagents: [
                {
                  id: taskId,
                  threadId: parentThreadId,
                  origin: "app_owned",
                  childThreadId: null,
                  command: {
                    command: "vp run typecheck",
                    cwd: "/repo",
                    logPath: "/logs/output.log",
                    timeoutMinutes: 60,
                  },
                  driver: "command",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  model: null,
                  status: "pending",
                  progress: waiting,
                  result: null,
                  completionDelivery: { state: "pending" },
                },
              ],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-queued-command"),
        requestNamespace: "provider-session:mcp-queued-command",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-queued-command",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      const status = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.flatMap((service) => service.taskStatus(scope, taskId)),
        Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))),
      );
      assert.equal(status.status, "queued");
      assert.equal(status.workState, "working");
      assert.equal(status.summary, waiting);
    }),
  );

  it.effect("does not dispose delivery when a nonterminal task has no active child run", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-child");
      const taskId = NodeId.make("node:mcp-cancel-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.as({} as never),
            ),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel"),
        requestNamespace: "provider-session:mcp-cancel",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-unstarted-task" })
          .pipe(Effect.flip);
        assert.equal(error.code, "task_not_cancellable");
        assert.deepEqual(yield* Ref.get(dispatched), []);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect.each(["no runs", "a finished run"] as const)(
    "cancels an orphaned follow-up through its parent when the child has %s",
    (childState) =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-orphan-parent");
        const childThreadId = ThreadId.make("thread:mcp-orphan-child");
        const taskId = NodeId.make("node:mcp-orphan-task");
        const parentRunId = RunId.make("run:mcp-orphan-parent");
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const status = yield* Ref.make("running");
        const parentProjection = (taskStatus: string) =>
          ({
            thread: { id: parentThreadId },
            runs: [],
            contextTransfers: [],
            subagents: [
              {
                id: taskId,
                threadId: parentThreadId,
                runId: parentRunId,
                origin: "app_owned",
                childThreadId,
                driver: "codex",
                model: "gpt-5.6-terra",
                status: taskStatus,
                result: null,
                completionDelivery: { state: "pending" },
              },
            ],
          }) as unknown as OrchestrationV2ThreadProjection;
        // A finished run whose binding to the follow-up was lost.
        const childProjection = {
          thread: { id: childThreadId, title: "Child" },
          runs:
            childState === "no runs"
              ? []
              : [{ id: RunId.make("run:mcp-orphan-child"), ordinal: 1, status: "completed" }],
          contextTransfers: [],
          messages: [],
          subagents: [],
          providerThreads: [],
          runtimeRequests: [],
          turnItems: [],
        } as unknown as OrchestrationV2ThreadProjection;
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: (threadId) =>
              threadId === parentThreadId
                ? Effect.map(Ref.get(status), parentProjection)
                : Effect.succeed(childProjection),
            getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
            delegatedTaskResultPending: () => Effect.succeed(false),
            stopDelegatedTasks: () => Effect.void,
            // The orchestrator's subagent.stop repair is covered in ThreadStop.test.ts.
            dispatch: (command) =>
              Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                Effect.andThen(
                  command.type === "subagent.stop" ? Ref.set(status, "cancelled") : Effect.void,
                ),
                Effect.as({} as never),
              ),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-orphan"),
          requestNamespace: "provider-session:mcp-orphan",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-orphan",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.cancelTask(scope, {
            taskId,
            clientRequestId: "cancel-orphan-task",
          });
          assert.deepEqual(result, { taskId, status: "cancelled" });
          const commands = yield* Ref.get(dispatched);
          // A child whose run finished can still run another turn's work, so it is stopped too.
          assert.deepEqual(
            commands.flatMap((command) =>
              command.type === "thread.stop" ? [command.threadId] : [],
            ),
            childState === "a finished run" ? [childThreadId] : [],
          );
          const stop = commands.find((command) => command.type === "subagent.stop");
          if (stop?.type !== "subagent.stop") return;
          assert.deepEqual(
            { threadId: stop.threadId, runId: stop.runId, subagentId: stop.subagentId },
            { threadId: parentThreadId, runId: parentRunId, subagentId: taskId },
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect("does not dispose delivery when the child stop fails", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [{ id: childRunId, status: "running" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(Effect.fail(new Error("simulated stop failure") as never)),
            ),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-failed"),
        requestNamespace: "provider-session:mcp-cancel-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-failed-task" })
          .pipe(Effect.flip);
        assert.equal(error.code, "task_not_cancellable");
        assert.deepEqual(
          (yield* Ref.get(dispatched)).map((command) => (command as { type: string }).type),
          ["thread.stop"],
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("disposes the wakes of follow-ups the cancel stops with their child", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-follow-up-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-follow-up-child");
      const taskId = NodeId.make("node:mcp-cancel-follow-up-task");
      const followUpId = NodeId.make("node:mcp-cancel-follow-up");
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const task = (id: NodeId, child: ThreadId, state: string, status: string) => ({
        id,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId: child,
        driver: "codex",
        model: "gpt-5.6-terra",
        status,
        result: null,
        completionDelivery: { state },
      });
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          task(taskId, childThreadId, "acknowledged", "completed"),
          task(followUpId, childThreadId, "pending", "running"),
          task(
            NodeId.make("node:mcp-cancel-follow-up-other"),
            ThreadId.make("thread:mcp-cancel-follow-up-other-child"),
            "pending",
            "running",
          ),
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [{ id: RunId.make("run:mcp-cancel-follow-up"), status: "running" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.as({} as never),
            ),
          stopDelegatedTasks: () => Effect.void,
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-follow-up"),
        requestNamespace: "provider-session:mcp-cancel-follow-up",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-follow-up",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* service.cancelTask(scope, { taskId, clientRequestId: "cancel-follow-up" });
        assert.deepEqual(
          (yield* Ref.get(dispatched)).flatMap((command) =>
            command.type === "delegated_task.completion-delivery.dispose" ? [command.taskId] : [],
          ),
          [taskId, followUpId],
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("returns cancel requested when post-stop disposal fails", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [{ id: childRunId, status: "running" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                command.type === "delegated_task.completion-delivery.dispose"
                  ? Effect.fail(new Error("simulated disposal failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
          stopDelegatedTasks: () => Effect.void,
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.cancelTask(scope, {
          taskId,
          clientRequestId: "cancel-dispose-failed-task",
        });
        assert.equal(result.status, "cancel_requested");
        assert.deepEqual(
          (yield* Ref.get(dispatched)).map((command) => (command as { type: string }).type),
          ["thread.stop", "delegated_task.completion-delivery.dispose"],
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("refuses to cancel a task whose child now runs above the parent's modes", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId, runtimeMode: "approval-required", interactionMode: "plan" },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [{ id: childRunId, status: "running" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                command.type === "delegated_task.completion-delivery.dispose"
                  ? Effect.fail(new Error("simulated disposal failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
          stopDelegatedTasks: () => Effect.void,
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-above-modes" })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.deepEqual(yield* Ref.get(dispatched), []);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  const cancelOverRaisedGrandchild = (child: {
    readonly deleted: boolean;
    readonly raisedDuringStop?: boolean;
  }) =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-grandchild-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-grandchild-child");
      const grandchildThreadId = ThreadId.make("thread:mcp-cancel-grandchild-grandchild");
      const taskId = NodeId.make("node:mcp-cancel-grandchild-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const stoppedBelow = yield* Ref.make(false);
      const appOwnedTask = (id: string, threadId: ThreadId, childId: ThreadId) => ({
        id: NodeId.make(id),
        threadId,
        origin: "app_owned",
        childThreadId: childId,
        driver: "codex",
        model: "gpt-5.6-terra",
        result: null,
        completionDelivery: { state: "pending" },
      });
      const projections = new Map([
        [
          parentThreadId,
          {
            thread: {
              id: parentThreadId,
              runtimeMode: "approval-required",
              interactionMode: "default",
            },
            runs: [],
            contextTransfers: [],
            subagents: [appOwnedTask(taskId, parentThreadId, childThreadId)],
          },
        ],
        [
          childThreadId,
          {
            thread: { id: childThreadId, title: "Child" },
            runs: [{ id: RunId.make("run:mcp-cancel-grandchild-child"), status: "running" }],
            contextTransfers: [],
            messages: [],
            subagents: [
              appOwnedTask("node:mcp-cancel-grandchild-below", childThreadId, grandchildThreadId),
            ],
            providerThreads: [],
            runtimeRequests: [],
          },
        ],
        [
          grandchildThreadId,
          {
            thread: { id: grandchildThreadId },
            runs: [],
            contextTransfers: [],
            messages: [],
            subagents: [],
            providerThreads: [],
            runtimeRequests: [],
          },
        ],
      ]) as unknown as ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection>;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) => Effect.succeed(projections.get(threadId)!),
          getThreadShell: (threadId) =>
            Effect.succeed(
              threadId === grandchildThreadId && child.raisedDuringStop !== true
                ? liveThreadShell(threadId)
                : threadId === childThreadId && child.deleted
                  ? null
                  : liveThreadShell(threadId, { runtimeMode: "approval-required" }),
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.as({} as never),
            ),
          stopDelegatedTasks: () =>
            Effect.gen(function* () {
              const limit = yield* DispatchModeLimit;
              if (child.raisedDuringStop === true && limit?.refused !== undefined) {
                const refusal: DispatchModeRefusal = {
                  threadId: grandchildThreadId,
                  mode: "runtime",
                  runtimeMode: "full-access",
                  interactionMode: "default",
                };
                yield* Ref.set(limit.refused, refusal);
                return yield* new OrchestratorThreadAboveModeLimitError({
                  commandId: CommandId.make("stop-grandchild"),
                  threadId: grandchildThreadId,
                  mode: "runtime",
                  runtimeMode: "full-access",
                  interactionMode: "default",
                });
              }
              yield* Ref.set(stoppedBelow, true);
            }),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-grandchild"),
        requestNamespace: "provider-session:mcp-cancel-grandchild",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-grandchild",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      return yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-grandchild-above-modes" })
          .pipe(Effect.flip);
        return {
          code: error.code,
          dispatched: yield* Ref.get(dispatched),
          stoppedBelow: yield* Ref.get(stoppedBelow),
        };
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    });

  it.effect("refuses to cancel a task when a task under it now runs above the parent's modes", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* cancelOverRaisedGrandchild({ deleted: false }), {
        code: "runtime_mode_escalation_denied",
        dispatched: [],
        stoppedBelow: false,
      });
    }),
  );

  it.effect("reports a task under the child that its user raises while it is being stopped", () =>
    Effect.gen(function* () {
      const outcome = yield* cancelOverRaisedGrandchild({ deleted: false, raisedDuringStop: true });
      assert.equal(outcome.code, "runtime_mode_escalation_denied");
      assert.isFalse(outcome.stoppedBelow);
    }),
  );

  it.effect("checks the tasks under a deleted child before cancelling it", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* cancelOverRaisedGrandchild({ deleted: true }), {
        code: "runtime_mode_escalation_denied",
        dispatched: [],
        stoppedBelow: false,
      });
    }),
  );
});

describe("OrchestratorMcpService.pageIncludesTerminalTaskResult", () => {
  const parentThreadId = ThreadId.make("thread:ack-parent");
  const childThreadId = ThreadId.make("thread:ack-child");
  const runId = RunId.make("run:ack-child");
  const delivered = {
    id: TurnItemId.make("turn-item:ack-delivered"),
    runId,
    ordinal: 0,
    type: "assistant_message" as const,
    messageId: MessageId.make("message:ack-delivered"),
    text: "The answer the parent received.",
  };
  const laterPlan = {
    id: TurnItemId.make("turn-item:ack-later-plan"),
    runId,
    ordinal: 1,
    type: "proposed_plan" as const,
    planId: PlanId.make("plan:ack-later"),
    markdown: "1. A plan the result would pick now.",
  };

  it.each([
    ["the item the transfer delivered", delivered, true],
    ["a later item the run's result would pick now", laterPlan, false],
  ] as const)("acknowledges a page that holds %s", (_, item, acknowledged) => {
    assert.equal(
      OrchestratorMcpService.pageIncludesTerminalTaskResult({
        parent: {
          thread: { id: parentThreadId },
          contextTransfers: [
            {
              type: "subagent_result",
              sourceThreadId: childThreadId,
              targetThreadId: parentThreadId,
              sourcePoint: { threadId: childThreadId, runId, turnItemId: delivered.id },
            },
          ],
        } as never,
        page: [{ sourceThreadId: childThreadId, sourceItemId: item.id, item } as never],
        task: {
          id: NodeId.make("node:ack-task"),
          threadId: parentThreadId,
          childThreadId,
          origin: "app_owned",
          result: delivered.text,
        } as never,
        target: {
          thread: { id: childThreadId },
          runs: [{ id: runId, ordinal: 1, status: "completed" }],
          contextTransfers: [],
          messages: [],
          turnItems: [delivered, laterPlan],
        } as never,
        maxChars: 20_000,
      }),
      acknowledged,
    );
  });
});

describe("OrchestratorMcpService provider resolution", () => {
  const parentThreadId = ThreadId.make("thread:mcp-providers-parent");
  const childThreadId = ThreadId.make("thread:mcp-providers-child");
  const parentRunId = RunId.make("run:mcp-providers-parent");
  const parentNodeId = NodeId.make("node:mcp-providers-root");
  const taskId = NodeId.make("node:mcp-providers-task");
  const projectId = ProjectId.make("project:mcp-providers");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const antigravityInstanceId = ProviderInstanceId.make("antigravity");

  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-providers"),
    requestNamespace: "provider-session:mcp-providers",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "provider-session:mcp-providers",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  const providerSnapshot = (input: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly model?: string;
    readonly modelCapabilities?: ServerProvider["models"][number]["capabilities"];
    readonly enabled?: boolean;
  }): ServerProvider => ({
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: input.enabled ?? true,
    installed: input.enabled !== false,
    version: input.enabled === false ? null : "test",
    status: input.enabled === false ? "disabled" : "ready",
    auth: { status: input.enabled === false ? "unknown" : "authenticated" },
    ...(input.enabled === false
      ? { message: "Provider is disabled in T3.CodeShip settings." }
      : {}),
    checkedAt: "2026-09-13T00:00:00.000Z",
    models:
      input.model === undefined
        ? []
        : [
            {
              slug: input.model,
              name: input.model,
              isCustom: false,
              capabilities: input.modelCapabilities ?? null,
            },
          ],
    slashCommands: [],
    skills: [],
  });

  const delegationCodexCapabilities = {
    optionDescriptors: [
      {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select",
        options: [
          { id: "high", label: "High" },
          { id: "max", label: "Max" },
        ],
      },
      {
        id: "serviceTier",
        label: "Service tier",
        type: "select",
        options: [{ id: "priority", label: "Priority" }],
      },
    ],
  } as const;

  const providerRegistryLayer = (providers: ReadonlyArray<ServerProvider>) =>
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(providers),
      refreshInstance: () => Effect.succeed(providers),
      refreshUsageIfStale: () => Effect.succeed(providers),
    });

  const adapterRegistryLayer = (instanceIds: ReadonlyArray<ProviderInstanceId>) =>
    Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        list: () => Effect.succeed(instanceIds),
        get: (instanceId) =>
          instanceIds.includes(instanceId)
            ? Effect.succeed({
                instanceId,
              } as unknown as ProviderAdapter.ProviderAdapterV2["Service"])
            : Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
              ),
      }),
    );

  const parentProjection = (
    subagents: ReadonlyArray<unknown>,
    modelSelection: {
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
      readonly autoAccount?: boolean;
    } = { instanceId: codexInstanceId, model: "gpt-5.4" },
  ): OrchestrationV2ThreadProjection =>
    ({
      thread: {
        id: parentThreadId,
        projectId,
        title: "MCP parent",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        worktreePath: null,
      },
      runs: [
        {
          id: parentRunId,
          threadId: parentThreadId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: codexInstanceId,
          modelSelection,
          activeAttemptId: null,
        },
      ],
      contextTransfers: [],
      subagents,
    }) as unknown as OrchestrationV2ThreadProjection;

  const childProjection = {
    thread: { id: childThreadId, title: "Child" },
    runs: [],
    contextTransfers: [],
    messages: [],
    subagents: [],
    providerThreads: [],
    runtimeRequests: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;

  it.effect.each([
    "parent completion",
    "parent completion after its caller settles",
    "parent completion after its caller is replaced",
    "nested child completion",
    "child run completion",
    "child question",
    "child approval",
  ] as const)("a task wait still returns on %s", (wake) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const subscribed = yield* Deferred.make<void>();
      const observedBy = yield* Ref.make<ReadonlyArray<RunId | null>>([]);
      const nestedId = NodeId.make("node:mcp-wait-nested");
      const childRunId = RunId.make("run:mcp-wait-child");
      const childRootId = NodeId.make("node:mcp-wait-child-root");
      const parentCompletion = wake.startsWith("parent completion");
      const callerSettled = wake === "parent completion after its caller settles";
      const callerReplaced = wake === "parent completion after its caller is replaced";
      const eventThreadId = parentCompletion ? parentThreadId : childThreadId;
      const eventType =
        wake === "child run completion"
          ? "run.updated"
          : wake === "child question" || wake === "child approval"
            ? "runtime-request.updated"
            : "subagent.updated";
      const terminal = parentCompletion || wake.endsWith("completion");
      let ready = false;
      const task = () => ({
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        providerInstanceId: codexInstanceId,
        driver: "codex",
        childThreadId,
        model: "gpt-5.4",
        status: ready && terminal ? "completed" : "running",
        result: ready && parentCompletion ? "done" : null,
      });
      const parent = () => {
        const projection = parentProjection([task()]);
        if (!ready || !(callerSettled || callerReplaced)) return projection;
        const run = projection.runs[0]!;
        return {
          ...projection,
          runs: [
            { ...run, status: "completed" as const },
            ...(callerReplaced
              ? [{ ...run, id: RunId.make("run:mcp-wait-successor"), ordinal: 2 }]
              : []),
          ],
        };
      };
      const child = () =>
        ({
          ...childProjection,
          runs: [
            {
              id: childRunId,
              ordinal: 1,
              status:
                wake === "nested child completion" || (ready && terminal) ? "completed" : "running",
              startedAt: DateTime.makeUnsafe(0),
              completedAt: ready && terminal ? DateTime.makeUnsafe(1) : null,
            },
          ],
          subagents:
            wake === "nested child completion"
              ? [{ id: nestedId, status: ready ? "completed" : "running" }]
              : [],
          nodes: [{ id: childRootId, runId: childRunId }],
          runtimeRequests:
            ready && !terminal
              ? [
                  {
                    id: "request:mcp-wait-answer",
                    nodeId: childRootId,
                    kind: wake === "child question" ? "user_input" : "command",
                    status: "pending",
                    responseCapability: { type: "live" },
                    createdAt: DateTime.makeUnsafe(0),
                  },
                ]
              : [],
        }) as unknown as OrchestrationV2ThreadProjection;
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId) =>
            Effect.sync(() => (threadId === parentThreadId ? parent() : child())),
          getThreadEventSequence: () => Effect.succeed(0),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.threadId === eventThreadId && input.eventType === eventType
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          dispatch: (command) =>
            ("observedByRunId" in command
              ? Ref.update(observedBy, (ids) => [...ids, command.observedByRunId])
              : Effect.void
            ).pipe(
              Effect.as({
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task() } }],
              } as never),
            ),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait" })
          .pipe(Effect.forkChild);
        yield* Deferred.await(subscribed);
        ready = true;
        if (parentCompletion) {
          yield* Queue.offer(events, {
            sequence: 2,
            event: {
              type: "subagent.updated",
              threadId: parentThreadId,
              payload: { ...task(), id: nestedId },
            },
          } as unknown as OrchestrationV2StoredEvent);
        }
        yield* Queue.offer(events, {
          sequence: 3,
          event: {
            type: eventType,
            threadId: eventThreadId,
            payload: { id: parentCompletion ? taskId : nestedId },
          },
        } as unknown as OrchestrationV2StoredEvent);
        const result = yield* Fiber.join(waiting);
        assert.isFalse(result.waitTimedOut);
        if (terminal) {
          assert.equal(result.status, "completed");
          if (parentCompletion) {
            assert.equal(result.summary, "done");
            assert.deepEqual(
              yield* Ref.get(observedBy),
              callerSettled || callerReplaced ? [] : [parentRunId],
            );
          }
        } else {
          assert.equal(result.status, "running");
          if (wake === "child question") assert.isTrue(result.hasPendingQuestion);
          else {
            assert.deepEqual(result.pendingApproval, {
              requestId: "request:mcp-wait-answer",
              kind: "command",
              runId: childRunId,
            });
          }
        }
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect.each([
    { name: "project-disabled", disabled: true },
    { name: "account window", window: "5h" },
    { name: "unknown-reset refusal", refusal: true },
    { name: "known reset", window: "5h", reset: "2099-01-01T00:00:00.000Z" },
    { name: "model window", window: "seven_day_opus" },
    { name: "API key", apiKey: true, window: "5h" },
  ])("capabilities expose $name eligibility", (row) =>
    Effect.gen(function* () {
      const provider: ServerProvider = {
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("claudeAgent"),
          model: "claude-opus-5-5",
        }),
        models: ["claude-opus-5-5", "claude-sonnet-5-5"].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: null,
        })),
        ...("apiKey" in row ? { auth: { status: "authenticated" as const, type: "apiKey" } } : {}),
        ...("window" in row
          ? {
              usageLimits: {
                checkedAt: "2026-11-08T00:00:00Z",
                windows: [
                  {
                    id: row.window!,
                    kind: "weekly" as const,
                    label: "Usage",
                    usedPercent: 100,
                    ...("reset" in row ? { resetsAt: row.reset! } : {}),
                  },
                ],
              },
            }
          : {}),
      };
      const shared = Layer.mergeAll(
        providerRegistryLayer([provider]),
        ServerSettings.layerTest({
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [codexInstanceId]: { enabled: !("disabled" in row) } },
            },
          },
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getUsageLimitedProviderInstances: () =>
            Effect.succeed(
              new Map(
                "refusal" in row
                  ? [[codexInstanceId, [{ resetAt: null, refusedAt: "2026-11-08T00:00:00Z" }]]]
                  : [],
              ),
            ),
        }),
      );
      const dependencies = Layer.mergeAll(
        shared,
        AccountRouting.layer.pipe(
          Layer.provide(Layer.mergeAll(shared, Layer.mock(ProviderMcp.ProviderMcp)({}))),
        ),
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const result = yield* (yield* OrchestratorMcpService.OrchestratorMcpService).capabilities(
          scope,
        );
        const account = result.providers[0]!;
        const accountLimited =
          "refusal" in row || ("window" in row && row.window === "5h" && !("apiKey" in row));
        const canRun = !("disabled" in row);
        const constraints = "disabled" in row ? ["Disabled for this project."] : [];
        const until =
          "reset" in row ? row.reset : accountLimited ? "2026-11-08T05:00:00.000Z" : undefined;
        assert.equal(account.canRunChildTask, canRun);
        assert.equal(account.canRunCrossProviderChildTask, canRun);
        assert.deepEqual(account.constraints, constraints);
        assert.equal(account.usageLimited, accountLimited ? true : undefined);
        assert.equal(account.limitedUntil, until);
        assert.deepEqual(
          account.models.map((model) => ({
            id: model.id,
            limited: "usageLimited" in model ? model.usageLimited : undefined,
          })),
          [
            {
              id: "claude-opus-5-5",
              limited: "window" in row && row.window === "seven_day_opus" ? true : undefined,
            },
            { id: "claude-sonnet-5-5", limited: undefined },
          ],
        );
        const encoded = yield* encodeCapabilities(result);
        const older = yield* decodeShippedCapabilities(encoded);
        assert.equal(older.providers[0]!.canRunChildTask, canRun);
        assert.equal(older.providers[0]!.canRunCrossProviderChildTask, canRun);
        assert.deepEqual(older.providers[0]!.constraints, constraints);
        assert.equal(older.providers[0]!.limitedUntil, until);
        assert.notProperty(older.providers[0]!, "usageLimited");
        for (const model of older.providers[0]!.models) assert.notProperty(model, "usageLimited");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect(
    "advertises orchestration capability from registered adapters rather than a driver allowlist",
    () =>
      Effect.gen(function* () {
        const disabledAntigravityInstanceId = ProviderInstanceId.make("antigravity-alt");
        const disabledWithoutAdapterInstanceId = ProviderInstanceId.make("codex-without-adapter");
        const forkOnlyInstanceId = ProviderInstanceId.make("forkOnly");
        const forkShadow = yield* buildUnavailableProviderSnapshot({
          driverKind: "forkOnly",
          instanceId: forkOnlyInstanceId,
          reason: "Driver 'forkOnly' is not registered in this build.",
          checkedAt: "2026-09-13T00:00:00.000Z",
        });
        let providers: ReadonlyArray<ServerProvider> = [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("pi"),
            driver: ProviderDriverKind.make("pi"),
            model: "pi-model",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("acpRegistry"),
            driver: ProviderDriverKind.make("acpRegistry"),
            model: "acp-model",
          }),
          providerSnapshot({
            instanceId: antigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
          }),
          providerSnapshot({
            instanceId: disabledAntigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
            enabled: false,
          }),
          providerSnapshot({
            instanceId: disabledWithoutAdapterInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
            enabled: false,
          }),
          forkShadow,
        ];
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          ServerSettings.layerTest({
            providerInstances: Object.fromEntries(
              providers.map((provider) => [
                provider.instanceId,
                { driver: provider.driver, enabled: provider.enabled },
              ]),
            ),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => providers),
          }),
          adapterRegistryLayer([
            codexInstanceId,
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("pi"),
            ProviderInstanceId.make("acpRegistry"),
            antigravityInstanceId,
            disabledAntigravityInstanceId,
          ]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          AccountRouting.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ProviderMcp.ProviderMcp)({}),
                ServerSettings.layerTest({
                  providerInstances: Object.fromEntries(
                    providers.map((provider) => [
                      provider.instanceId,
                      { driver: provider.driver, enabled: provider.enabled },
                    ]),
                  ),
                }),
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
                }),
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: Effect.succeed(
                    providers.map((provider) =>
                      provider.instanceId === codexInstanceId
                        ? {
                            ...provider,
                            usageLimits: {
                              checkedAt: "2026-11-08T00:00:00Z",
                              windows: [
                                {
                                  id: "5h",
                                  kind: "session" as const,
                                  label: "Session",
                                  usedPercent: 100,
                                },
                              ],
                            },
                          }
                        : provider,
                    ),
                  ),
                }),
              ),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const capabilities = yield* service.capabilities(scope);
          const byId = new Map(
            capabilities.providers.map((provider) => [provider.providerInstanceId, provider]),
          );
          assert.deepEqual(
            capabilities.providers.flatMap((provider) =>
              provider.usageLimited === true
                ? [[provider.providerInstanceId, provider.limitedUntil]]
                : [],
            ),
            [[codexInstanceId, "2026-11-08T05:00:00.000Z"]],
          );
          const encoded = yield* encodeCapabilities(capabilities);
          assert.isTrue(
            encoded.providers.find((provider) => provider.providerInstanceId === codexInstanceId)
              ?.usageLimited,
          );
          assert.equal(
            encoded.providers.find((provider) => provider.providerInstanceId === codexInstanceId)
              ?.limitedUntil,
            "2026-11-08T05:00:00.000Z",
          );
          const decodedByOlderMachine = yield* decodeShippedCapabilities(encoded);
          assert.notProperty(
            decodedByOlderMachine.providers.find(
              (provider) => provider.providerInstanceId === codexInstanceId,
            ),
            "usageLimited",
          );
          for (const provider of providers) {
            assert.deepEqual(
              byId.get(provider.instanceId)?.models.map((model) => model.id),
              provider.models.map((model) => model.slug),
            );
          }

          providers = providers.map((provider) => ({
            ...provider,
            models: [
              ...provider.models,
              {
                slug: `${provider.driver}/custom-model-after-refresh`,
                name: "Custom model",
                isCustom: true,
                capabilities: null,
              },
            ],
          }));
          const refreshed = yield* service.capabilities(scope);
          for (const provider of providers) {
            assert.deepEqual(
              refreshed.providers
                .find((entry) => entry.providerInstanceId === provider.instanceId)
                ?.models.map((model) => model.id),
              provider.models.map((model) => model.slug),
            );
          }

          for (const instanceId of [
            codexInstanceId,
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("pi"),
            ProviderInstanceId.make("acpRegistry"),
            antigravityInstanceId,
          ]) {
            const entry = byId.get(instanceId);
            assert.isDefined(entry);
            assert.isTrue(entry!.canRunChildTask);
            assert.isTrue(entry!.canRunCrossProviderChildTask);
            assert.deepEqual(entry!.constraints, []);
          }

          const disabled = byId.get(disabledAntigravityInstanceId);
          assert.isDefined(disabled);
          assert.isFalse(disabled!.canRunChildTask);
          assert.isFalse(disabled!.canRunCrossProviderChildTask);
          assert.deepEqual(disabled!.constraints, ["Provider instance is disabled."]);

          const disabledWithoutAdapter = byId.get(disabledWithoutAdapterInstanceId);
          assert.isDefined(disabledWithoutAdapter);
          assert.isFalse(disabledWithoutAdapter!.canRunChildTask);
          assert.isFalse(disabledWithoutAdapter!.canRunCrossProviderChildTask);
          assert.deepEqual(disabledWithoutAdapter!.constraints, [
            "No V2 provider adapter is registered.",
            "Provider instance is disabled.",
          ]);

          const fork = byId.get(forkOnlyInstanceId);
          assert.isDefined(fork);
          assert.isFalse(fork!.canRunChildTask);
          assert.isFalse(fork!.canRunCrossProviderChildTask);
          assert.deepEqual(fork!.constraints, [
            "No V2 provider adapter is registered.",
            "Driver 'forkOnly' is not registered in this build.",
            "Provider instance is disabled.",
          ]);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  describe("listed models", () => {
    const opencodeInstanceId = ProviderInstanceId.make("opencode");
    const model = (slug: string, extra: Partial<ServerProvider["models"][number]> = {}) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
      ...extra,
    });
    const opencodeSlugs = Array.from(
      { length: 12 },
      (_, index) => `oc/m${String(index + 1).padStart(2, "0")}`,
    );
    const catalog: ReadonlyArray<ServerProvider> = [
      {
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
        }),
        displayName: "Codex",
        models: [
          model("gpt-6", {
            name: "Sol",
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Reasoning",
                  description: "How hard the model thinks.",
                  type: "select",
                  options: [
                    { id: "low", label: "Low", description: "Fast." },
                    { id: "high", label: "High", isDefault: true },
                  ],
                  promptInjectedValues: ["high"],
                },
                { id: "fastMode", label: "Fast", type: "boolean" },
                {
                  id: "agent",
                  label: "Agent",
                  type: "select",
                  options: [{ id: "build", label: "Build" }],
                  currentValue: "build",
                },
              ],
            },
          }),
          model("gpt-5", { name: "Code Legacy", isLegacy: true }),
          model("gpt-4", { isLegacy: true }),
          model("gpt-3", { name: "GPT-3", isLegacy: true }),
          model("my-alpha", { isCustom: true }),
        ],
      },
      {
        ...providerSnapshot({
          instanceId: opencodeInstanceId,
          driver: ProviderDriverKind.make("opencode"),
        }),
        models: [
          ...opencodeSlugs.map((slug) => model(slug, { isLegacy: slug === "oc/m03" })),
          model("oc-custom", { isCustom: true }),
        ],
      },
    ];

    const capabilitiesWith = (search?: string) =>
      Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.capabilities(scope, search === undefined ? {} : { search });
      }).pipe(
        Effect.provide(
          layerOrchestratorService.pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  getThreadRecords: () =>
                    Effect.succeed(
                      parentProjection([], { instanceId: codexInstanceId, model: "gpt-3" }),
                    ),
                }),
                ServerSettings.layerTest({
                  favorites: [
                    { provider: codexInstanceId, model: "gpt-4" },
                    { provider: opencodeInstanceId, model: "oc/m10" },
                  ],
                  providerModelPreferences: {
                    [opencodeInstanceId]: { hiddenModels: ["oc/m02"], modelOrder: ["oc/m12"] },
                  },
                }),
                providerRegistryLayer(catalog),
                adapterRegistryLayer([codexInstanceId, opencodeInstanceId]),
                Layer.mock(ProjectService.ProjectService)({}),
                Layer.mock(SecretRequests.SecretRequests)({}),
                Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                Layer.mock(CommandRunner.CommandRunner)({}),
                Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
              ),
            ),
          ),
        ),
      );

    const listing = (capabilities: OrchestratorMcpCapabilitiesResult) =>
      capabilities.providers.map((provider) => ({
        id: provider.providerInstanceId,
        models: provider.models.map((entry) => entry.id),
        omitted: provider.omittedModels ?? 0,
      }));

    it.effect(
      "skips legacy models, lists the first 8 of large catalogs, and keeps pinned models",
      () =>
        Effect.gen(function* () {
          assert.deepEqual(listing(yield* capabilitiesWith()), [
            // gpt-4 is a favorite and gpt-3 is the caller's model; legacy gpt-5 is left out.
            { id: codexInstanceId, models: ["gpt-6", "gpt-4", "gpt-3", "my-alpha"], omitted: 1 },
            {
              id: opencodeInstanceId,
              models: [
                "oc/m12",
                "oc/m01",
                "oc/m04",
                "oc/m05",
                "oc/m06",
                "oc/m07",
                "oc/m08",
                "oc/m09",
                "oc/m10",
                "oc-custom",
              ],
              omitted: 2,
            },
          ]);
        }),
    );

    it.effect("search matches every word and caps each provider's matches", () =>
      Effect.gen(function* () {
        assert.deepEqual(listing(yield* capabilitiesWith("GPT 5")), [
          { id: codexInstanceId, models: ["gpt-5"], omitted: 0 },
          { id: opencodeInstanceId, models: [], omitted: 0 },
        ]);
        const opencode = listing(yield* capabilitiesWith("oc/m"))[1];
        assert.deepEqual(opencode, {
          id: opencodeInstanceId,
          models: ["oc/m12", "oc/m01", "oc/m03", "oc/m04", "oc/m05", "oc/m06", "oc/m07", "oc/m08"],
          omitted: 3,
        });
        // A word naming the provider matches all its models, so legacy ones stay out.
        assert.deepEqual(listing(yield* capabilitiesWith("Codex")), [
          { id: codexInstanceId, models: ["gpt-6", "gpt-4", "gpt-3", "my-alpha"], omitted: 1 },
          { id: opencodeInstanceId, models: [], omitted: 0 },
        ]);
        assert.deepEqual(listing(yield* capabilitiesWith(" ")), listing(yield* capabilitiesWith()));
        for (const search of ["code", "codex code", "  CODE  "]) {
          assert.deepEqual(listing(yield* capabilitiesWith(search))[0], {
            id: codexInstanceId,
            models: ["gpt-5"],
            omitted: 0,
          });
        }
        assert.deepEqual(
          listing(yield* capabilitiesWith("open"))[1],
          listing(yield* capabilitiesWith())[1],
        );
        assert.deepEqual(listing(yield* capabilitiesWith("codex gpt 5"))[0], {
          id: codexInstanceId,
          models: ["gpt-5"],
          omitted: 0,
        });
      }),
    );

    it.effect("describes models by id, distinct label, and option values", () =>
      Effect.gen(function* () {
        const codex = (yield* capabilitiesWith()).providers[0];
        assert.deepEqual(codex?.models.slice(0, 4), [
          {
            id: "gpt-6",
            label: "Sol",
            options: [
              { id: "effort", values: ["low", "high"], default: "high" },
              { id: "fastMode", values: [false, true] },
              { id: "agent", values: ["build"], default: "build" },
            ],
          },
          { id: "gpt-4" },
          { id: "gpt-3" },
          { id: "my-alpha" },
        ]);
      }),
    );

    it.effect("lists the full current catalog for Antigravity without capping at 8", () =>
      Effect.gen(function* () {
        const antigravityInstanceId = ProviderInstanceId.make("antigravity_main");
        const currentSlugs = [
          "gemini-4-neon",
          "gemini-4-hydrogen",
          "gemini-4-carbon",
          "gemini-4-argon",
          "gemini-3.8-flash",
          "claude-opus-5-5",
          "claude-sonnet-5-5",
          "gpt-oss-120b-medium",
          "gemini-3.5-pro",
        ];
        const antigravityProvider: ServerProvider = {
          ...providerSnapshot({
            instanceId: antigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
          }),
          models: [
            ...currentSlugs.map((slug) => model(slug)),
            model("gemini-2.5-legacy", { isLegacy: true }),
          ],
        };
        const result = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.capabilities(scope, {});
        }).pipe(
          Effect.provide(
            layerOrchestratorService.pipe(
              Layer.provide(
                Layer.mergeAll(
                  NodeServices.layer,
                  Layer.mock(ThreadManagementService.ThreadManagementService)({
                    getThreadRecords: () =>
                      Effect.succeed(
                        parentProjection([], { instanceId: codexInstanceId, model: "gpt-3" }),
                      ),
                  }),
                  ServerSettings.layerTest({}),
                  providerRegistryLayer([antigravityProvider]),
                  adapterRegistryLayer([antigravityInstanceId]),
                  Layer.mock(ProjectService.ProjectService)({}),
                  Layer.mock(SecretRequests.SecretRequests)({}),
                  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                  Layer.mock(CommandRunner.CommandRunner)({}),
                  Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
                ),
              ),
            ),
          ),
        );
        assert.deepEqual(listing(result), [
          {
            id: antigravityInstanceId,
            models: currentSlugs,
            omitted: 1,
          },
        ]);
      }),
    );
  });

  it.effect("capabilities refresh only stale runnable meters through the usage reader", () =>
    Effect.gen(function* () {
      const now = "2026-11-13T00:20:00.000Z";
      const before = "2026-11-13T00:00:00.000Z";
      yield* TestClock.setTime(Date.parse(now));
      const instance = (id: string, checkedAt = before): ServerProvider => ({
        ...providerSnapshot({
          instanceId: ProviderInstanceId.make(id),
          driver: ProviderDriverKind.make("custom"),
          model: "standard",
        }),
        checkedAt,
        usageLimits: {
          checkedAt,
          windows: [{ id: "quota", kind: "weekly", label: "Weekly", usedPercent: 20 }],
        },
      });
      const stale = instance("stale");
      const blocked = instance("project-disabled");
      const noAdapter = instance("no-adapter");
      const fresh = instance("fresh", now);
      const unsupported: ServerProvider = {
        ...instance("unsupported"),
        usageLimits: { checkedAt: before, windows: [], unavailable: { reason: "unsupported" } },
      };
      let providers = [stale, blocked, noAdapter, fresh, unsupported];
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest({
          providerInstances: Object.fromEntries(
            providers.map(({ instanceId, driver }) => [instanceId, { driver, enabled: true }]),
          ),
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [blocked.instanceId]: { enabled: false } } },
          },
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.sync(() => providers),
          refreshUsageIfStale: ({ instanceIds, staleObservations }) =>
            Effect.sync(() => {
              assert.deepEqual(instanceIds, [stale.instanceId]);
              assert.deepEqual(staleObservations(instance("stale", now)), []);
              assert.deepEqual(staleObservations(stale), ["account", "window:quota"]);
              providers = [instance("stale", now), blocked, noAdapter, fresh, unsupported];
              return providers;
            }),
        }),
        adapterRegistryLayer([
          stale.instanceId,
          blocked.instanceId,
          fresh.instanceId,
          unsupported.instanceId,
        ]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const result = yield* Effect.flatMap(
        OrchestratorMcpService.OrchestratorMcpService,
        (service) => service.capabilities(scope, { usage: true }),
      ).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      assert.equal(
        result.providers.find((provider) => provider.providerInstanceId === stale.instanceId)?.usage
          ?.measuredAt,
        now,
      );
    }),
  );

  it.effect.each([
    {
      name: "outside the re-check window",
      checkedAt: "2026-11-13T00:00:00.000Z",
      checkedMeanwhile: false,
      expected: { usable: true, refreshes: 1 },
    },
    {
      name: "inside the re-check window",
      checkedAt: "2026-11-13T00:00:50.000Z",
      checkedMeanwhile: false,
      expected: { usable: false, refreshes: 0 },
    },
    {
      name: "once when a concurrent caller checked it first",
      checkedAt: "2026-11-13T00:00:00.000Z",
      checkedMeanwhile: true,
      expected: { usable: true, refreshes: 0 },
    },
  ])("capabilities re-check a provider last seen not installed $name", (row) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-13T00:01:00.000Z"));
      let installed = false;
      let reads = 0;
      let refreshes = 0;
      const snapshot = (): ServerProvider => ({
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          model: "gpt-5.4",
        }),
        ...(installed ? {} : { installed: false, status: "error" as const }),
        checkedAt: installed ? "2026-11-13T00:01:00.000Z" : row.checkedAt,
      });
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.sync(() => {
            reads += 1;
            // Another caller's check finishes between this caller's first read and its own check.
            if (row.checkedMeanwhile && reads > 1) installed = true;
            return [snapshot()];
          }),
          refreshInstance: () =>
            Effect.sync(() => {
              refreshes += 1;
              installed = true;
              return [snapshot()];
            }),
        }),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      const result = yield* Effect.flatMap(
        OrchestratorMcpService.OrchestratorMcpService,
        (service) => service.capabilities(scope),
      ).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      assert.deepEqual({ usable: result.providers[0]!.canRunChildTask, refreshes }, row.expected);
    }),
  );

  it.effect(
    "a re-check that outlasts one wait piece finishes on its own while the request is answered",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-13T00:01:00.000Z"));
        let installed = false;
        let refreshes = 0;
        const snapshot = (): ServerProvider => ({
          ...providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          ...(installed ? {} : { installed: false, status: "error" as const }),
          checkedAt: installed ? "2026-11-13T00:02:20.000Z" : "2026-11-13T00:00:00.000Z",
        });
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => [snapshot()]),
            // A probe slower than a linked machine's request may stay silent.
            refreshInstance: () =>
              Effect.sleep("80 seconds").pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    refreshes += 1;
                    installed = true;
                    return [snapshot()];
                  }),
                ),
              ),
          }),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const answered = <A, E>(fiber: Fiber.Fiber<A, E>) =>
            TestClock.withLive(Fiber.join(fiber).pipe(Effect.timeout("10 seconds")));

          const reading = yield* service.capabilities(scope).pipe(Effect.forkChild);
          const delegating = yield* service
            .delegateTask(scope, {
              task: "Summarize the diff.",
              target: { providerInstanceId: codexInstanceId },
              mode: "async",
              clientRequestId: "delegate-while-checking",
            })
            .pipe(Effect.flip, Effect.forkChild);
          yield* TestClock.adjust("50 seconds");
          const read = yield* answered(reading);
          assert.isFalse(read.providers[0]!.canRunChildTask);
          assert.include(
            read.providers[0]!.constraints,
            "A new check of this provider is still running; ask again for its result.",
          );
          const refused = yield* answered(delegating);
          assert.equal(refused.code, "provider_unavailable");
          assert.isTrue(refused.message.endsWith("ask again for its result."), refused.message);

          yield* TestClock.adjust("30 seconds");
          const again = yield* service.capabilities(scope);
          assert.deepEqual(
            { usable: again.providers[0]!.canRunChildTask, refreshes },
            { usable: true, refreshes: 1 },
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect(
    "a role's provider and the parent's, both still being checked, hold a delegation for one wait",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-13T00:01:00.000Z"));
        const roleInstanceId = ProviderInstanceId.make("codex-alt");
        const installed = new Set<ProviderInstanceId>();
        const snapshot = (instanceId: ProviderInstanceId): ServerProvider => ({
          ...providerSnapshot({
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          ...(installed.has(instanceId) ? {} : { installed: false, status: "error" as const }),
          checkedAt: installed.has(instanceId)
            ? "2026-11-13T00:02:20.000Z"
            : "2026-11-13T00:00:00.000Z",
        });
        const snapshots = () => [snapshot(codexInstanceId), snapshot(roleInstanceId)];
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          ServerSettings.layerTest({
            delegatedTaskModelSelections: {
              general: { instanceId: roleInstanceId, model: "gpt-5.4" },
            },
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(snapshots),
            // Each provider's probe outlasts one wait piece.
            refreshInstance: (instanceId) =>
              Effect.sleep("80 seconds").pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    installed.add(instanceId);
                    return snapshots();
                  }),
                ),
              ),
          }),
          adapterRegistryLayer([codexInstanceId, roleInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          // The role's provider is checked first, then the parent's as its fallback.
          const delegating = yield* service
            .delegateTask(scope, {
              task: "Summarize the diff.",
              mode: "async",
              clientRequestId: "delegate-role-while-checking",
            })
            .pipe(Effect.flip, Effect.forkChild);
          yield* TestClock.adjust("50 seconds");
          const refused = yield* TestClock.withLive(
            Fiber.join(delegating).pipe(Effect.timeout("10 seconds")),
          );
          assert.equal(refused.code, "provider_unavailable");
          assert.isTrue(refused.message.endsWith("ask again for its result."), refused.message);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect(
    "requests that come while a provider's check runs wait for it, not for checks of their own",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-13T00:01:00.000Z"));
        let refreshes = 0;
        // A check can end without a new reading, as for an instance the registry no longer knows.
        const snapshot = (): ServerProvider => ({
          ...providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          installed: false,
          status: "error" as const,
          checkedAt: "2026-11-13T00:00:00.000Z",
        });
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => [snapshot()]),
            refreshInstance: () =>
              Effect.sync(() => {
                refreshes += 1;
              }).pipe(Effect.andThen(Effect.sleep("80 seconds")), Effect.as([snapshot()])),
          }),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const readings = yield* Effect.forEach([1, 2, 3], () =>
            service.capabilities(scope).pipe(Effect.forkChild),
          );
          yield* TestClock.adjust("50 seconds");
          for (const reading of readings) {
            const read = yield* TestClock.withLive(
              Fiber.join(reading).pipe(Effect.timeout("10 seconds")),
            );
            assert.include(
              read.providers[0]!.constraints,
              "A new check of this provider is still running; ask again for its result.",
            );
          }
          // Long after that check ended, none of the requests has started another.
          yield* TestClock.adjust("200 seconds");
          assert.equal(refreshes, 1);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect("rejects delegation to a provider without a registered adapter", () =>
    Effect.gen(function* () {
      const forkOnlyInstanceId = ProviderInstanceId.make("forkOnly");
      const forkShadow = yield* buildUnavailableProviderSnapshot({
        driverKind: "forkOnly",
        instanceId: forkOnlyInstanceId,
        reason: "Driver 'forkOnly' is not registered in this build.",
        checkedAt: "2026-09-13T00:00:00.000Z",
      });
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          forkShadow,
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const byInstance = yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            target: { providerInstanceId: forkOnlyInstanceId },
            mode: "async",
            clientRequestId: "delegate-fork-1",
          })
          .pipe(Effect.flip);
        assert.equal(byInstance.code, "provider_unavailable");
        assert.isTrue(byInstance.message.includes("No V2 provider adapter is registered."));

        const byDriver = yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            target: { driverKind: ProviderDriverKind.make("forkOnly") },
            mode: "async",
            clientRequestId: "delegate-fork-2",
          })
          .pipe(Effect.flip);
        assert.equal(byDriver.code, "provider_unavailable");
        assert.isTrue(
          byDriver.message.includes("No V2 provider adapter is registered for driver forkOnly."),
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  const peer = (status: PeerLinkSummary["status"], access: PeerLinkSummary["access"]) =>
    ({
      environmentId: EnvironmentId.make("env-vps"),
      label: "Zoro-VPS",
      status,
      access,
    }) as PeerLinkSummary;

  it.effect.each([
    {
      name: "names a reachable full-access linked machine",
      links: [peer("reachable", "full-access")],
      includes: ["Zoro-VPS, environmentId env-vps", "target.environmentId"],
      excludes: ["Do the work inline"],
    },
    {
      name: "advises inline work when no linked machine can take it",
      links: [peer("unreachable", "full-access"), peer("reachable", "read-only")],
      includes: ["Do the work inline in this thread instead"],
      excludes: ["env-vps"],
    },
  ])("refuses a delegated task while memory is short and $name", ({ links, includes, excludes }) =>
    Effect.gen(function* () {
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const shortage = {
        kind: "available",
        totalBytes: 8 * 1024 ** 3,
        availableBytes: 1024 ** 3,
        reserveBytes: 2 * 1024 ** 3,
      } as const;

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        // Nothing that creates a thread is mocked, so a start past the check would die.
        const refused = yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            target: { providerInstanceId: codexInstanceId },
            mode: "async",
            clientRequestId: "delegate-memory-1",
          })
          .pipe(Effect.flip);
        assert.equal(refused.code, "memory_short");
        assert.include(refused.message, "1 GiB of 8 GiB is available, under the 2 GiB reserve");
        for (const text of includes) assert.include(refused.message, text);
        for (const text of excludes) assert.notInclude(refused.message, text);
      }).pipe(
        Effect.provide(
          layerOrchestratorServiceWithGit({}, MemoryAdmission.layerTest(shortage), links).pipe(
            Layer.provide(layerDependencies),
          ),
        ),
      );
    }),
  );

  it.effect.each([
    { name: "project-disabled", disabled: true },
    { name: "account exhausted", window: "5h" },
    { name: "requested model exhausted", window: "seven_day_opus", explicit: true },
    { name: "inherited model exhausted", window: "seven_day_opus" },
    { name: "all accounts exhausted", window: "5h", allLimited: true },
    { name: "unknown-reset refusals", unknownReset: true, allLimited: true },
    {
      name: "inherited unknown-reset refusal",
      unknownReset: true,
      allLimited: true,
      inherited: true,
    },
    {
      name: "role default unknown-reset refusal",
      unknownReset: true,
      allLimited: true,
      roleDefault: true,
    },
    {
      name: "explicit account refuses recent unknown reset",
      unknownReset: true,
      namedAccount: true,
      allLimited: true,
    },
    { name: "subscription before API key", window: "5h", apiKey: true },
    { name: "saved failover order", window: "5h", ordered: true },
  ])("delegation checks $name", (row) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-08T00:03:00Z"));
      const altInstanceId = ProviderInstanceId.make("codex-alt");
      const driver = ProviderDriverKind.make("claudeAgent");
      const model = "claude-opus-5-5";
      const paidId = ProviderInstanceId.make("paid");
      const accounts = [
        codexInstanceId,
        ...("apiKey" in row || "ordered" in row ? [paidId] : []),
        altInstanceId,
      ].map((instanceId): ServerProvider => ({
        ...providerSnapshot({ instanceId, driver, model }),
        models: ["claude-sonnet-5-5", model].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: null,
        })),
        ...(instanceId === paidId && "apiKey" in row
          ? { auth: { status: "authenticated" as const, type: "apiKey" } }
          : {}),
        ...(("window" in row || "unknownReset" in row) &&
        (instanceId === codexInstanceId || "allLimited" in row)
          ? {
              usageLimits: {
                checkedAt: "2026-11-08T00:00:00Z",
                windows: [
                  {
                    id: "window" in row ? row.window! : "5h",
                    kind: "weekly" as const,
                    label: "Usage",
                    usedPercent: "unknownReset" in row ? 10 : 100,
                  },
                ],
              },
            }
          : {}),
      }));
      const shared = Layer.mergeAll(
        providerRegistryLayer(accounts),
        ServerSettings.layerTest({
          providerInstances: Object.fromEntries(
            accounts.map((account) => [account.instanceId, { driver, enabled: true }]),
          ),
          ...("roleDefault" in row
            ? { delegatedTaskModelSelections: { general: { instanceId: altInstanceId, model } } }
            : {}),
          providerInstanceFailoverOrder:
            "ordered" in row
              ? [codexInstanceId, altInstanceId, paidId]
              : [codexInstanceId, paidId, altInstanceId],
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [codexInstanceId]: { enabled: !("disabled" in row) } },
            },
          },
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getUsageLimitedProviderInstances: () =>
            Effect.succeed(
              new Map(
                "unknownReset" in row
                  ? accounts.map((account) => [
                      account.instanceId,
                      [{ resetAt: null, refusedAt: "2026-11-08T00:01:00Z" }],
                    ])
                  : [],
              ),
            ),
        }),
      );
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const task = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver,
        providerInstanceId: altInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Summarize the diff.",
        title: null,
        model,
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
      };
      let delegated = false;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(delegated ? [task] : [], { instanceId: codexInstanceId, model })
                : childProjection,
            ),
          isProviderInstanceEnabledForProject: ({ instanceId }) =>
            Effect.succeed(instanceId !== codexInstanceId || !("disabled" in row)),
          assertProviderInstanceEnabled: ({ projectId, instanceId }) =>
            instanceId === codexInstanceId && "disabled" in row
              ? Effect.fail(
                  new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                    projectId,
                    instanceId,
                  }),
                )
              : Effect.void,
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  delegated = true;
                }),
              ),
              Effect.as({
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                ],
              } as never),
            ),
        }),
        shared,
        AccountRouting.layer.pipe(
          Layer.provide(Layer.mergeAll(shared, Layer.mock(ProviderMcp.ProviderMcp)({}))),
        ),
        adapterRegistryLayer(accounts.map((account) => account.instanceId)),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const request = service.delegateTask(scope, {
          task: "Summarize the diff.",
          ...("inherited" in row || "roleDefault" in row
            ? {}
            : {
                target:
                  "namedAccount" in row
                    ? { providerInstanceId: codexInstanceId }
                    : { driverKind: driver, ...("explicit" in row ? { model } : {}) },
              }),
          mode: "async",
          clientRequestId: "delegate-driver-skip-disabled-1",
        });
        if ("allLimited" in row) {
          const error = yield* Effect.flip(request);
          assert.equal(error.code, "provider_unavailable");
          assert.include(error.message, "usage-limited");
          assert.equal((yield* Ref.get(dispatched)).length, 0);
          return;
        }
        const result = yield* request;
        assert.equal(result.status, "running");
        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 1);
        const command = commands[0] as {
          modelSelection: { instanceId: string; model: string };
        };
        assert.equal(
          command.modelSelection.instanceId,
          "namedAccount" in row ? codexInstanceId : altInstanceId,
        );
        assert.equal(command.modelSelection.model, "disabled" in row ? "claude-sonnet-5-5" : model);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect.each([
    { name: "inherited account", alternateModel: false },
    { name: "only account advertising the model", alternateModel: true },
  ])(
    "retrying an accepted driver-only delegation preserves the $name after candidates are disabled or limited",
    ({ alternateModel }) =>
      Effect.gen(function* () {
        const altInstanceId = ProviderInstanceId.make("codex-alt");
        const selection = {
          instanceId: alternateModel ? altInstanceId : codexInstanceId,
          model: alternateModel ? "gpt-5.5" : "gpt-5.4",
        };
        const target = { driverKind: ProviderDriverKind.make("codex"), model: selection.model };
        const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const accepted = yield* Ref.make(false);
        const everyCandidateDisabled = yield* Ref.make(false);
        const limit = yield* Ref.make<AccountRouting.LaunchLimit | null>(null);
        const task = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: selection.instanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: selection.model,
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: (threadId) =>
              Ref.get(accepted).pipe(
                Effect.map((isAccepted) =>
                  threadId === parentThreadId
                    ? parentProjection(isAccepted ? [task] : [])
                    : childProjection,
                ),
              ),
            getThreadShell: (id) =>
              Effect.gen(function* () {
                const command = (yield* Ref.get(dispatched))[0] as { commandId: CommandId };
                assert.equal(id, derive.delegatedTaskThread({ commandId: command.commandId }));
                return { ...liveThreadShell(id), modelSelection: selection };
              }),
            hasReceipt: () => Ref.get(accepted),
            isProviderInstanceEnabledForProject: () =>
              Ref.get(everyCandidateDisabled).pipe(Effect.map((disabled) => !disabled)),
            assertProviderInstanceEnabled: ({ projectId, instanceId }) =>
              Effect.all([Ref.get(accepted), Ref.get(everyCandidateDisabled)]).pipe(
                Effect.flatMap(([isAccepted, disabled]) =>
                  isAccepted || !disabled
                    ? Effect.void
                    : Effect.fail(
                        new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                          projectId,
                          instanceId,
                        }),
                      ),
                ),
              ),
            dispatch: (command) =>
              Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                Effect.andThen(Ref.set(accepted, true)),
                Effect.as({
                  sequence: 1,
                  storedEvents: [
                    {
                      sequence: 1,
                      commandId: null,
                      event: { type: "subagent.updated", payload: task },
                    },
                  ],
                } as never),
              ),
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            providerSnapshot({
              instanceId: altInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: selection.model,
            }),
          ]),
          adapterRegistryLayer([codexInstanceId, altInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          Layer.mock(AccountRouting.AccountRouting)({
            launchLimit: () => Ref.get(limit),
            failoverLaunch: (input) =>
              Effect.succeed({ selection: input.selection, failover: null }),
            accountsWithRoom: () =>
              Ref.get(limit).pipe(
                Effect.map((limited) =>
                  limited === null
                    ? [{ ...selection, mcpSignInsNeeded: [], onCredits: false }]
                    : [],
                ),
              ),
          }),
          ServerSettings.layerTest(),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const first = yield* service.delegateTask(scope, {
            task: "Summarize the diff.",
            target,
            mode: "async",
            clientRequestId: "delegate-driver-retry-after-disable-1",
          });
          assert.equal(first.status, "running");
          assert.equal(first.providerInstanceId, selection.instanceId);
          assert.equal(first.model, selection.model);
          assert.equal(first.childThreadId, childThreadId);
          const firstCommand = (yield* Ref.get(dispatched))[0] as {
            modelSelection: ModelSelection;
          };
          assert.deepEqual(firstCommand.modelSelection, selection);

          assert.deepEqual(
            yield* service.delegateTask(scope, {
              task: "Summarize the diff.",
              target,
              mode: "async",
              clientRequestId: "delegate-driver-retry-after-disable-1",
            }),
            first,
          );

          yield* Ref.set(everyCandidateDisabled, true);
          yield* Ref.set(limit, {
            instanceId: selection.instanceId,
            limitedUntil: "2026-11-04T06:33:00.000Z",
          });

          const retry = yield* service.delegateTask(scope, {
            task: "Summarize the diff.",
            target,
            mode: "async",
            clientRequestId: "delegate-driver-retry-after-disable-1",
          });
          assert.deepEqual(retry, first);

          const commands = yield* Ref.get(dispatched);
          assert.equal(commands.length, 3);
          const retryCommand = commands[2] as {
            modelSelection: { instanceId: string; model: string };
          };
          assert.deepEqual(retryCommand.modelSelection, selection);

          // New work onto the limited account fails before a thread exists.
          yield* Ref.set(everyCandidateDisabled, false);
          yield* Ref.set(accepted, false);
          const limited = yield* service
            .delegateTask(scope, {
              task: "Summarize the diff.",
              target: { ...target, providerInstanceId: selection.instanceId },
              mode: "async",
              clientRequestId: "delegate-driver-retry-after-disable-2",
            })
            .pipe(Effect.flip);
          assert.equal(limited.code, "provider_unavailable");
          assert.include(limited.message, "2026-11-04T06:33:00.000Z");
          assert.equal((yield* Ref.get(dispatched)).length, 3);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  const spawnDependencies = (input: {
    readonly tasks: Ref.Ref<ReadonlyArray<Record<string, unknown>>>;
    readonly dispatched: Ref.Ref<ReadonlyArray<OrchestrationV2ServerCommand>>;
    readonly parentWorktreePath?: string;
    /** Holds each dispatch open this long on the test clock, so concurrent calls overlap. */
    readonly dispatchDelay?: Duration.Input;
  }) =>
    Layer.mergeAll(
      NodeServices.layer,
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: (threadId) =>
          threadId === parentThreadId
            ? Ref.get(input.tasks).pipe(
                Effect.map((tasks) => {
                  const parent = parentProjection(tasks);
                  return {
                    ...parent,
                    thread: { ...parent.thread, worktreePath: input.parentWorktreePath ?? null },
                  } as OrchestrationV2ThreadProjection;
                }),
              )
            : Effect.succeed(childProjection),
        getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
        hasReceipt: () => Effect.succeed(false),
        isProviderInstanceEnabledForProject: () => Effect.succeed(true),
        assertProviderInstanceEnabled: () => Effect.void,
        dispatch: (command) =>
          Effect.gen(function* () {
            yield* Ref.update(input.dispatched, (commands) => [...commands, command]);
            if (input.dispatchDelay !== undefined) yield* Effect.sleep(input.dispatchDelay);
            const tasks = yield* Ref.get(input.tasks);
            const task = {
              id: NodeId.make(`node:mcp-scope-task-${tasks.length}`),
              threadId: parentThreadId,
              runId: parentRunId,
              parentNodeId,
              origin: "app_owned",
              createdBy: "agent",
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: codexInstanceId,
              providerThreadId: null,
              childThreadId,
              nativeTaskRef: null,
              prompt: "Fix it.",
              title: null,
              model: "gpt-5.4",
              status: "running",
              result: null,
              startedAt: null,
              completedAt: null,
              ...(command.type === "delegated_task.request" && command.scopeKey !== undefined
                ? { scopeKey: command.scopeKey }
                : {}),
            };
            yield* Ref.set(input.tasks, [...tasks, task]);
            return {
              sequence: 1,
              storedEvents: [
                {
                  sequence: 1,
                  commandId: null,
                  event: { type: "subagent.updated", payload: task },
                },
              ],
            } as never;
          }),
      }),
      providerRegistryLayer([
        providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          model: "gpt-5.4",
        }),
      ]),
      adapterRegistryLayer([codexInstanceId]),
      Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          Effect.succeedSome({ id, title: "Repo", workspaceRoot: "/repos/app" } as never),
      }),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(RemoteDelegation.RemoteDelegation)({}),
      Layer.mock(CommandRunner.CommandRunner)({}),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      ServerSettings.layerTest(),
    );

  it.effect("a delegation naming the work of a running task returns that task", () =>
    Effect.gen(function* () {
      const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const delegate = (scopeKey: string) =>
          service.delegateTask(scope, { task: "Fix it.", mode: "async", scopeKey });

        const first = yield* delegate("AB#8019");
        const again = yield* delegate("AB#8019");
        assert.equal(again.taskId, first.taskId);
        assert.isTrue(again.existingForScopeKey);
        assert.isUndefined(first.existingForScopeKey);
        assert.equal((yield* Ref.get(dispatched)).length, 1);

        yield* delegate("AB#8020");
        assert.equal((yield* Ref.get(dispatched)).length, 2);

        // A review must not be handed an implementation task as if it were its own.
        const review = yield* service
          .delegateTask(scope, {
            task: "Review it.",
            mode: "async",
            scopeKey: "AB#8019",
            role: "review",
          })
          .pipe(Effect.flip);
        assert.equal(review.code, "invalid_request");
        assert.equal((yield* Ref.get(dispatched)).length, 2);

        // Finished work no longer holds its key.
        yield* Ref.update(tasks, (all) => all.map((task) => ({ ...task, status: "completed" })));
        const fresh = yield* delegate("AB#8019");
        assert.notEqual(fresh.taskId, first.taskId);
        assert.equal((yield* Ref.get(dispatched)).length, 3);
      }).pipe(
        Effect.provide(
          layerOrchestratorService.pipe(Layer.provide(spawnDependencies({ tasks, dispatched }))),
        ),
      );
    }),
  );

  it.effect("two delegations naming the same work at once start one task", () =>
    Effect.gen(function* () {
      const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const delegate = service.delegateTask(scope, {
          task: "Fix it.",
          mode: "async",
          scopeKey: "AB#8019",
        });
        const both = yield* Effect.all([delegate, delegate], { concurrency: 2 }).pipe(
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 second");
        const [first, second] = yield* Fiber.join(both);
        assert.equal(second.taskId, first.taskId);
        assert.equal((yield* Ref.get(dispatched)).length, 1);
      }).pipe(
        Effect.provide(
          layerOrchestratorService.pipe(
            Layer.provide(spawnDependencies({ tasks, dispatched, dispatchDelay: "1 second" })),
          ),
        ),
      );
    }),
  );

  it.effect("create_threads from a thread whose worktree was removed starts nothing", () =>
    Effect.gen(function* () {
      const worktreePath = "/repos/app-worktrees/shipped";
      const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const failed = yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.createThreads(scope, { threads: [{}, {}] }).pipe(Effect.flip);
      }).pipe(
        Effect.provide(
          layerOrchestratorServiceWithGit({
            listWorktreePaths: () => Effect.succeed(["/repos/app"]),
          }).pipe(
            Layer.provide(
              spawnDependencies({ tasks, dispatched, parentWorktreePath: worktreePath }),
            ),
          ),
        ),
      );
      assert.equal(failed.code, "invalid_request");
      assert.include(failed.message, worktreePath);
      assert.equal((yield* Ref.get(dispatched)).length, 0);
    }),
  );

  it.effect.each([
    { isolation: "shared", listed: false },
    { isolation: "worktree", listed: false },
    { isolation: "shared", listed: true },
  ] as const)(
    "a delegation from a $isolation parent whose worktree is listed=$listed",
    ({ isolation, listed }) =>
      Effect.gen(function* () {
        const worktreePath = "/repos/app-worktrees/shipped";
        const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const result = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service
            .delegateTask(scope, { task: "Fix it.", mode: "async", isolation })
            .pipe(Effect.result);
        }).pipe(
          Effect.provide(
            layerOrchestratorServiceWithGit({
              listWorktreePaths: () =>
                Effect.succeed(listed ? ["/repos/app", worktreePath] : ["/repos/app"]),
            }).pipe(
              Layer.provide(
                spawnDependencies({ tasks, dispatched, parentWorktreePath: worktreePath }),
              ),
            ),
          ),
        );
        if (listed) {
          assert.isTrue(Result.isSuccess(result));
          assert.equal((yield* Ref.get(dispatched)).length, 1);
          return;
        }
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.equal(result.failure.code, "invalid_request");
          assert.include(result.failure.message, worktreePath);
        }
        assert.equal((yield* Ref.get(dispatched)).length, 0);
      }),
  );

  it.live.each([
    { name: "parent instance", parentEnabled: true, model: "gpt-5.4" },
    { name: "alternate instance", parentEnabled: false, model: "gpt-5.5" },
  ])(
    "replays accepted creation on the $name without authorizing new disabled work",
    ({ parentEnabled, model }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const altInstanceId = ProviderInstanceId.make("codex-alt");
          const driver = ProviderDriverKind.make("codex");
          const cwd = yield* checkpointWorkspace("mcp-create-retry");
          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(
            [codexInstanceId, altInstanceId].map((instanceId) => ({
              instanceId,
              driver,
              getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
              planSelectionTransition: () =>
                Effect.succeed({ type: "apply_on_next_turn" as const }),
              openSession: () =>
                Effect.die("These tests exercise committed commands before provider execution."),
            })),
          );
          const registered = yield* Ref.make<ReadonlyArray<ServerProvider>>([
            providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" }),
            providerSnapshot({ instanceId: altInstanceId, driver, model: "gpt-5.5" }),
          ]);
          const limit = yield* Ref.make<AccountRouting.LaunchLimit | null>(null);
          const failover = yield* Ref.make(false);
          const layerDatabase = SqlitePersistence.layerMemory;
          const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
            { name: "mcp-create-retry", runtimePolicyOverride: { cwd } },
            layerRegistry,
            { databaseLayer: layerDatabase, runEffectWorker: false },
          );
          const layerSettings = ServerSettings.layerTest({
            providerInstances: {
              [codexInstanceId]: { driver: "codex", enabled: true },
              [altInstanceId]: { driver: "codex", enabled: true },
            },
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [codexInstanceId]: { enabled: parentEnabled } } },
            },
          });
          const layerThreads = ThreadManagementService.layer.pipe(
            Layer.provideMerge(layerOrchestrator),
            Layer.provide(
              LegacyV1ThreadImporter.layer.pipe(
                Layer.provide(layerOrchestrator),
                Layer.provide(layerDatabase),
              ),
            ),
            Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
            Layer.provideMerge(layerSettings),
          );
          const layerTest = layerOrchestratorService.pipe(
            Layer.provideMerge(layerThreads),
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                layerRegistry,
                layerSettings,
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: Ref.get(registered),
                  refreshInstance: () => Ref.get(registered),
                }),
                Layer.mock(ProjectService.ProjectService)({
                  getById: (id) =>
                    Effect.succeedSome({ id, title: "Repo", workspaceRoot: cwd } as never),
                }),
                Layer.mock(SecretRequests.SecretRequests)({}),
                Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                Layer.mock(CommandRunner.CommandRunner)({}),
                Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
                Layer.mock(AccountRouting.AccountRouting)({
                  launchLimit: () => Ref.get(limit),
                  route: ({ selection }) => Effect.succeed({ selection, move: null }),
                  failoverLaunch: (input) =>
                    Ref.get(failover).pipe(
                      Effect.map((moved) =>
                        moved
                          ? {
                              selection: { instanceId: altInstanceId, model: "gpt-5.5" },
                              failover: {
                                reason: "usageLimit" as const,
                                crossProviderFrom: input.selection.instanceId,
                              },
                            }
                          : { selection: input.selection, failover: null },
                      ),
                    ),
                  accountsWithRoom: () => Effect.succeed([]),
                }),
              ),
            ),
          );
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const settings = yield* ServerSettings.ServerSettingsService;
            yield* orchestrator.dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("parent:create"),
              threadId: parentThreadId,
              projectId,
              title: "MCP parent",
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: cwd,
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("parent:start"),
              threadId: parentThreadId,
              messageId: MessageId.make("parent:message"),
              text: "Create a thread.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            const request = {
              threads: [{ target: { driverKind: driver, model } }],
              clientRequestId: "create-retry",
            };
            const first = yield* service.createThreads(scope, request);
            const child = first.threads[0]!;
            const selection = parentEnabled
              ? { instanceId: codexInstanceId, model: "gpt-5.4" }
              : { instanceId: altInstanceId, model: "gpt-5.5" };
            assert.equal(first.threads.length, 1);
            assert.equal(child.providerInstanceId, selection.instanceId);
            assert.equal(child.model, selection.model);
            assert.deepEqual(yield* service.createThreads(scope, request), first);

            // A usage limit refuses new threads but not the replay of an accepted one.
            yield* Ref.set(limit, {
              instanceId: selection.instanceId,
              limitedUntil: "2026-11-04T06:33:00.000Z",
            });
            assert.deepEqual(yield* service.createThreads(scope, request), first);
            const limited = yield* service
              .createThreads(scope, { ...request, clientRequestId: "limited" })
              .pipe(Effect.flip);
            assert.equal(limited.code, "provider_unavailable");
            assert.match(limited.message, /^Thread 1: .*2026-11-04T06:33:00.000Z/);
            yield* Ref.set(limit, null);

            // The creation receipt exists, but this prompt has not been accepted yet.
            const withPrompt = {
              ...request,
              threads: [{ ...request.threads[0]!, prompt: "Start work." }],
            };
            const started = yield* service.createThreads(scope, withPrompt);
            assert.equal(started.threads[0]?.threadId, child.threadId);
            const before = yield* orchestrator.getThreadProjection(child.threadId);
            assert.deepEqual(before.runs[0]?.modelSelection, selection);
            assert.equal(before.messages.length, 1);
            // The created chat names the chat whose agent created it.
            assert.deepEqual(before.thread.launchedFrom, { threadId: parentThreadId });

            // Routing moves a fresh run off a limited account; the call reports the one it runs on.
            yield* Ref.set(failover, true);
            const moved = yield* service.createThreads(scope, {
              ...withPrompt,
              clientRequestId: "failover",
            });
            yield* Ref.set(failover, false);
            assert.equal(moved.threads[0]?.providerInstanceId, altInstanceId);
            assert.equal(moved.threads[0]?.model, "gpt-5.5");
            // A replay still reports that run after the user starts another on a different model.
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("moved:later"),
              threadId: moved.threads[0]!.threadId,
              messageId: MessageId.make("moved:later"),
              text: "Then this.",
              attachments: [],
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
              dispatchMode: { type: "queue_after_active" },
            });
            assert.deepEqual(
              yield* service.createThreads(scope, { ...withPrompt, clientRequestId: "failover" }),
              moved,
            );
            const empty = yield* service.createThreads(scope, {
              ...request,
              clientRequestId: "empty",
            });

            // The user raised this thread above the caller after its creation.
            const raised = yield* service.createThreads(scope, {
              ...request,
              clientRequestId: "raised",
            });
            const raisedThreadId = raised.threads[0]!.threadId;
            yield* orchestrator.dispatch({
              type: "thread.runtime-mode.set",
              commandId: CommandId.make("user-raise"),
              threadId: raisedThreadId,
              runtimeMode: "full-access",
            });
            const raisedError = yield* service
              .createThreads(scope, { ...withPrompt, clientRequestId: "raised" })
              .pipe(Effect.flip);
            assert.equal(raisedError.code, "runtime_mode_escalation_denied");
            const unprompted = yield* orchestrator.getThreadProjection(raisedThreadId);
            assert.equal(unprompted.messages.length, 0);
            assert.equal(unprompted.runs.length, 0);

            yield* settings.updateSettings({
              projectSettingsOverrides: {
                [projectId]: {
                  providerInstances: {
                    [codexInstanceId]: { enabled: false },
                    [altInstanceId]: { enabled: false },
                  },
                },
              },
            });
            assert.deepEqual(yield* service.createThreads(scope, withPrompt), started);
            const after = yield* orchestrator.getThreadProjection(child.threadId);
            assert.deepEqual(after.thread.modelSelection, selection);
            assert.deepEqual(after.runs, before.runs);
            assert.deepEqual(after.messages, before.messages);

            // A retry of an accepted entry does not depend on the provider still being registered.
            yield* Ref.set(registered, []);
            assert.deepEqual(yield* service.createThreads(scope, withPrompt), started);

            const freshError = yield* service
              .createThreads(scope, {
                ...request,
                clientRequestId: "fresh",
              })
              .pipe(Effect.flip);
            assert.equal(freshError.code, "provider_unavailable");
            const promptError = yield* service
              .createThreads(scope, {
                ...withPrompt,
                clientRequestId: "empty",
              })
              .pipe(Effect.flip);
            assert.equal(promptError.code, "invalid_request");
            assert.include(promptError.message, "disabled");
            const untouched = yield* orchestrator.getThreadProjection(empty.threads[0]!.threadId);
            assert.equal(untouched.messages.length, 0);
            assert.equal(untouched.runs.length, 0);
          }).pipe(Effect.provide(layerTest));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "inherits an available parent instance for driver-only targets and otherwise selects a healthy peer",
    () =>
      Effect.gen(function* () {
        const codexAltInstanceId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const parentModelSelection = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        } as const;
        const task = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver,
          providerInstanceId: codexInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: "gpt-5.4",
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        const cases = [
          {
            name: "healthy-inherited",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "unavailable-inherited-falls-back-to-healthy-peer",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
          {
            name: "no-available-peer",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "cross-driver-no-available-candidate",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: claudeDriver,
          },
          {
            name: "explicit-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "inherited-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-disabled-without-adapter",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-healthy",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
          {
            name: "untargeted-healthy",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            target: undefined,
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "explicit-model",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: true,
            target: { model: parentModelSelection.model },
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "explicit-options",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: true,
            target: { options: parentModelSelection.options },
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "driver-only-rechecks-not-installed",
            inheritedEnabled: true,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "inherited-needs-mcp-sign-in",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
          {
            name: "inherited-on-prepaid-credits",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
        ] as const;

        for (const testCase of cases) {
          const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
          let delegated = false;
          // The last check ran while an update had the CLI moved aside.
          let installed = testCase.name !== "driver-only-rechecks-not-installed";
          const snapshots = (): ReadonlyArray<ServerProvider> => [
            {
              ...providerSnapshot({
                instanceId: codexInstanceId,
                driver,
                model: "gpt-5.4",
                modelCapabilities: delegationCodexCapabilities,
                enabled: testCase.inheritedEnabled,
              }),
              ...(installed ? {} : { installed: false, status: "error" as const }),
            },
            providerSnapshot({
              instanceId: codexAltInstanceId,
              driver: testCase.candidateDriver,
              model: "codex-alt-model",
              enabled: testCase.peerEnabled,
            }),
          ];
          const layerDependencies = Layer.mergeAll(
            NodeServices.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parentProjection(delegated ? [task] : [], parentModelSelection)
                    : childProjection,
                ),
              dispatch: (command) =>
                Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      delegated = true;
                    }),
                  ),
                  Effect.as({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: null,
                        event: { type: "subagent.updated", payload: task },
                      },
                    ],
                  } as never),
                ),
            }),
            Layer.mock(AccountRouting.AccountRouting)({
              launchLimit: () => Effect.succeed(null),
              failoverLaunch: (input) =>
                Effect.sync(() => {
                  assert.equal(testCase.name, "untargeted-healthy");
                  assert.isFalse(input.discoverMcpSignIns);
                  return { selection: input.selection, failover: null };
                }),
              accountsWithRoom: () =>
                Effect.succeed([
                  ...(testCase.peerEnabled
                    ? [
                        {
                          instanceId: codexAltInstanceId,
                          model: "codex-alt-model",
                          mcpSignInsNeeded: [],
                          onCredits: false,
                        },
                      ]
                    : []),
                  ...(testCase.inheritedEnabled
                    ? [
                        {
                          instanceId: codexInstanceId,
                          model: "gpt-5.4",
                          mcpSignInsNeeded:
                            testCase.name === "inherited-needs-mcp-sign-in" ? ["threadpage"] : [],
                          onCredits: testCase.name === "inherited-on-prepaid-credits",
                        },
                      ]
                    : []),
                ]),
            }),
            ServerSettings.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.sync(snapshots),
              refreshInstance: () =>
                Effect.sync(() => {
                  installed = true;
                  return snapshots();
                }),
            }),
            adapterRegistryLayer(
              testCase.name === "explicit-disabled-without-adapter"
                ? [codexAltInstanceId]
                : [codexInstanceId, codexAltInstanceId],
            ),
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) =>
                Effect.succeedSome({
                  id,
                  title: "Agent config",
                  workspaceRoot: "/repos/agent-config",
                } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(CommandRunner.CommandRunner)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const target =
              "target" in testCase
                ? testCase.target
                : testCase.name === "inherited-unavailable"
                  ? undefined
                  : testCase.explicit
                    ? ({
                        providerInstanceId:
                          testCase.selectedInstanceId === null
                            ? codexInstanceId
                            : testCase.selectedInstanceId,
                      } as const)
                    : ({ driverKind: testCase.candidateDriver } as const);
            if (testCase.selectedInstanceId === null) {
              const error = yield* service
                .delegateTask(scope, {
                  task: "Summarize the diff.",
                  target,
                  mode: "async",
                  clientRequestId: `delegate-select-${testCase.name}`,
                })
                .pipe(Effect.flip);
              assert.equal(error.code, "provider_unavailable", testCase.name);
              if (
                testCase.name === "explicit-unavailable" ||
                testCase.name === "inherited-unavailable" ||
                testCase.name === "explicit-disabled-without-adapter"
              ) {
                const expectedMessage =
                  `Provider ${codexInstanceId} cannot run a child task: ` +
                  (testCase.name === "explicit-disabled-without-adapter"
                    ? "No V2 provider adapter is registered. "
                    : "") +
                  "Provider instance is disabled.";
                assert.equal(error.message, expectedMessage);
                const threadError = yield* service
                  .createThreads(scope, {
                    threads: [{ prompt: "Summarize the diff.", target }],
                    clientRequestId: `disabled-threads-${testCase.name}`,
                  })
                  .pipe(Effect.flip);
                assert.equal(threadError.code, "provider_unavailable");
                assert.equal(threadError.message, expectedMessage);
              }
              if (testCase.name === "cross-driver-no-available-candidate") {
                assert.isTrue(error.message.includes("driver claudeAgent"), testCase.name);
                const threadError = yield* service
                  .createThreads(scope, {
                    threads: [{ prompt: "Summarize the diff.", target }],
                    clientRequestId: `delegate-threads-${testCase.name}`,
                  })
                  .pipe(Effect.flip);
                assert.equal(
                  threadError.code,
                  "provider_unavailable",
                  `${testCase.name}-createThreads`,
                );
                assert.isTrue(
                  threadError.message.includes("driver claudeAgent"),
                  `${testCase.name}-createThreads`,
                );
              }
              assert.deepEqual(yield* Ref.get(dispatched), [], testCase.name);
              return;
            }
            const result = yield* service.delegateTask(scope, {
              task: "Summarize the diff.",
              target,
              mode: "async",
              clientRequestId: `delegate-select-${testCase.name}`,
            });
            assert.equal(result.status, "running", testCase.name);
            const commands = yield* Ref.get(dispatched);
            assert.equal(commands.length, 1, testCase.name);
            const request = commands[0] as {
              type: string;
              modelSelection: {
                instanceId: string;
                model: string;
                options?: ReadonlyArray<{ id: string; value: unknown }>;
              };
            };
            assert.equal(request.type, "delegated_task.request", testCase.name);
            assert.equal(
              request.modelSelection.instanceId,
              testCase.selectedInstanceId,
              testCase.name,
            );
            if (testCase.name === "healthy-inherited") {
              assert.deepEqual(request.modelSelection, parentModelSelection, testCase.name);
              const elsewhere = ProjectId.make("project:elsewhere");
              const shared = yield* service
                .delegateTask(scope, {
                  task: "Change the other repository.",
                  target: { projectId: elsewhere },
                  clientRequestId: "delegate-foreign-shared",
                })
                .pipe(Effect.flip);
              assert.equal(shared.code, "invalid_request");
              assert.include(shared.message, 'isolation "worktree"');
              assert.equal((yield* Ref.get(dispatched)).length, 1);
              yield* service.delegateTask(scope, {
                task: "Change the other repository.",
                target: { projectId: elsewhere },
                isolation: "worktree",
                clientRequestId: "delegate-foreign-worktree",
              });
              const foreign = (yield* Ref.get(dispatched))[1] as {
                projectId?: string;
                workspaceStrategy?: unknown;
              };
              assert.equal(foreign.projectId, elsewhere);
              assert.deepEqual(foreign.workspaceStrategy, {
                type: "worktree",
                baseRef: "main",
                startFromOrigin: true,
              });
            } else if (testCase.selectedInstanceId === codexInstanceId) {
              assert.deepEqual(request.modelSelection, parentModelSelection, testCase.name);
            } else {
              assert.equal(request.modelSelection.model, "codex-alt-model", testCase.name);
            }
          }).pipe(
            Effect.provide(
              layerOrchestratorServiceWithGit({
                resolvePrimaryRemoteName: () =>
                  Effect.fail(
                    new GitCommandError({
                      operation: "GitVcsDriver.test",
                      command: "git",
                      cwd: "/repos/agent-config",
                      detail: "No git remote is configured.",
                    }),
                  ),
                resolveCommit: ({ revision }) =>
                  revision === "refs/heads/main"
                    ? Effect.succeed({ commitSha: "abc123" })
                    : Effect.fail(
                        new GitCommandError({
                          operation: "GitVcsDriver.test",
                          command: "git",
                          cwd: "/repos/agent-config",
                          detail: "Needed a single revision",
                        }),
                      ),
              }).pipe(Layer.provide(layerDependencies)),
            ),
          );
        }
      }),
  );

  describe("scheduled tasks at modes above the caller's", () => {
    const projectId = ProjectId.make("project:scheduled");
    const boundThreadId = ThreadId.make("thread:scheduled-bound");
    const task = (overrides: Partial<ScheduledTask>): ScheduledTask => ({
      id: ScheduledTaskId.make("scheduled-task:webhook"),
      title: "On push",
      prompt: "Do {{body.instruction}}",
      enabled: true,
      schedule: { type: "webhook", signature: null },
      projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
      webhook: {
        path: "/hooks/scheduled-task/secret",
        url: "https://t3.example/hooks/secret",
        hasSecret: false,
      },
      ...overrides,
    });
    const supervisedClient: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:scheduled"),
      requestNamespace: "client:scheduled",
      thread: undefined,
      client: {
        sessionId: "scheduled",
        label: "Claude Code",
        access: "approval-required",
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const service = (
      tasks: ReadonlyArray<ScheduledTask>,
      boundThread: OrchestrationV2ThreadShell | null,
      upserted: Ref.Ref<number>,
    ) =>
      layerOrchestratorService.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (threadId) =>
                Effect.succeed(threadId === boundThreadId ? boundThread : null),
            }),
            ServerSettings.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([]),
            }),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(CommandRunner.CommandRunner)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({
              liveRuns: () => Effect.succeed(null),
              recentRunCounts: () => Effect.succeed(new Map()),
              list: () => Effect.succeed({ tasks }),
              upsert: () =>
                Ref.update(upserted, (count) => count + 1).pipe(Effect.as({ task: tasks[0]! })),
            }),
          ),
        ),
      );

    it.effect("hides a webhook URL from a caller below the task's modes", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const listed = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) => mcp.listScheduledTasks(supervisedClient, { projectId })),
          Effect.provide(
            service(
              [
                task({ runtimeMode: "full-access" }),
                task({ id: ScheduledTaskId.make("scheduled-task:supervised") }),
              ],
              null,
              upserted,
            ),
          ),
        );
        assert.deepEqual(
          listed.tasks.map((summary) => summary.webhookUrl),
          [undefined, "https://t3.example/hooks/secret"],
        );
      }),
    );

    it.effect("hides a webhook URL from a thread whose turn has ended", () =>
      Effect.gen(function* () {
        const callerId = ThreadId.make("thread:scheduled-ended");
        const shell = liveThreadShell(callerId, { activeRunId: null });
        const listed = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.listScheduledTasks(
              {
                ...supervisedClient,
                requestNamespace: "provider:scheduled-ended",
                thread: {
                  threadId: callerId,
                  providerSessionId: "provider:scheduled-ended",
                  providerInstanceId: shell.providerInstanceId,
                },
                client: undefined,
              },
              { projectId },
            ),
          ),
          Effect.provide(
            layerOrchestratorService.pipe(
              Layer.provide(
                Layer.mergeAll(
                  NodeServices.layer,
                  Layer.mock(ThreadManagementService.ThreadManagementService)({
                    getThreadShell: () => Effect.succeed(null),
                    getThreadRecords: () => Effect.succeed(idleThreadProjection(shell)),
                  }),
                  ServerSettings.layerTest(),
                  Layer.mock(ProviderRegistry.ProviderRegistry)({
                    getProviders: Effect.succeed([]),
                  }),
                  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                    list: () => Effect.succeed([]),
                  }),
                  Layer.mock(ProjectService.ProjectService)({}),
                  Layer.mock(SecretRequests.SecretRequests)({}),
                  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                  Layer.mock(CommandRunner.CommandRunner)({}),
                  Layer.mock(ScheduledTaskService.ScheduledTaskService)({
                    liveRuns: () => Effect.succeed(null),
                    recentRunCounts: () => Effect.succeed(new Map()),
                    list: () => Effect.succeed({ tasks: [task({})] }),
                  }),
                ),
              ),
            ),
          ),
        );
        assert.equal(listed.tasks[0]?.webhookUrl, undefined);
      }),
    );

    it.effect("never shows a read-only client a webhook URL", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const listed = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.listScheduledTasks(
              {
                ...supervisedClient,
                client: { sessionId: "scheduled", label: "Claude Code", access: "read-only" },
              },
              { projectId },
            ),
          ),
          Effect.provide(service([task({})], null, upserted)),
        );
        assert.equal(listed.tasks[0]?.webhookUrl, undefined);
      }),
    );

    it.effect("checks a bound task against its thread's current modes", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const bound = task({ threadId: boundThreadId, description: "Checks the latest build." });
        const layer = service(
          [bound],
          liveThreadShell(boundThreadId, { runtimeMode: "full-access" }),
          upserted,
        );
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
        );
        const listed = yield* mcp.listScheduledTasks(supervisedClient, { projectId });
        assert.equal(listed.tasks[0]?.webhookUrl, undefined);
        assert.equal(listed.tasks[0]?.prompt, undefined);
        assert.equal(listed.tasks[0]?.description, bound.description);
        assert.equal(listed.tasks[0]?.promptHash?.length, 12);
        const withPrompt = yield* mcp.listScheduledTasks(supervisedClient, {
          projectId,
          includePrompt: true,
        });
        assert.equal(typeof withPrompt.tasks[0]?.prompt, "string");
        const one = yield* mcp.listScheduledTasks(supervisedClient, {
          scheduledTaskId: bound.id,
        });
        assert.deepStrictEqual(
          one.tasks.map((task) => [task.scheduledTaskId, task.prompt]),
          [[bound.id, bound.prompt]],
        );
        const error = yield* mcp
          .updateScheduledTask(supervisedClient, {
            scheduledTaskId: bound.id,
            prompt: "Something else",
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.equal(yield* Ref.get(upserted), 0);
      }),
    );

    it.effect("refuses a replayed create over a task the user raised", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask>>([]);
        const upserted = yield* Ref.make(0);
        const project = {
          id: projectId,
          title: "Scheduled",
          workspaceRoot: "/tmp/scheduled",
          defaultModelSelection: task({}).modelSelection,
          scripts: [],
          createdAt: "2026-10-05T00:00:00.000Z",
          updatedAt: "2026-10-05T00:00:00.000Z",
          deletedAt: null,
        } as Project;
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            OrchestratorMcpService.layer.pipe(
              Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
              Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
              Layer.provide(MemoryAdmission.layerTest()),
              // An unbound task starts in a worktree from the project's default branch.
              Layer.provide(
                Layer.mock(GitVcsDriver.GitVcsDriver)({
                  resolvePrimaryRemoteName: () => Effect.succeed("origin"),
                  resolveDefaultBranchName: () => Effect.succeed("main"),
                  resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
                }),
              ),
              Layer.provide(
                Layer.mergeAll(
                  NodeServices.layer,
                  Layer.mock(ThreadManagementService.ThreadManagementService)({
                    getThreadShell: () => Effect.succeed(null),
                  }),
                  ServerSettings.layerTest(),
                  Layer.mock(ProviderRegistry.ProviderRegistry)({
                    getProviders: Effect.succeed([]),
                  }),
                  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                    list: () => Effect.succeed([]),
                  }),
                  Layer.mock(ProjectService.ProjectService)({
                    getById: () => Effect.succeedSome(project),
                  }),
                  Layer.mock(SecretRequests.SecretRequests)({}),
                  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                  Layer.mock(CommandRunner.CommandRunner)({}),
                  Layer.mock(ScheduledTaskService.ScheduledTaskService)({
                    liveRuns: () => Effect.succeed(null),
                    recentRunCounts: () => Effect.succeed(new Map()),
                    list: () => Effect.map(Ref.get(saved), (tasks) => ({ tasks })),
                    upsert: (input) =>
                      Effect.gen(function* () {
                        yield* Ref.update(upserted, (count) => count + 1);
                        const saving = task({
                          ...(input.id === undefined ? {} : { id: input.id }),
                          ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
                          runtimeMode: input.runtimeMode,
                          interactionMode: input.interactionMode,
                          ...(input.placement === undefined ? {} : { placement: input.placement }),
                        });
                        yield* Ref.set(saved, [saving]);
                        return { task: saving };
                      }),
                  }),
                ),
              ),
            ),
          ),
        );
        const request = {
          projectId,
          prompt: "Check in",
          schedule: { type: "interval", everyMs: 3_600_000 },
          clientRequestId: "schedule-retry",
          placement: "pinned",
        } as const;
        assert.equal((yield* mcp.scheduleTask(supervisedClient, request)).placement, "pinned");
        yield* Ref.update(saved, (tasks) =>
          tasks.map((task) => ({ ...task, runtimeMode: "full-access" as const })),
        );
        const error = yield* mcp.scheduleTask(supervisedClient, request).pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.equal(yield* Ref.get(upserted), 1);
      }),
    );

    it.effect("reports a saved task even when its bound thread cannot be read", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const bound = task({ threadId: boundThreadId });
        const lookups = yield* Ref.make(0);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            layerOrchestratorService.pipe(
              Layer.provide(
                Layer.mergeAll(
                  NodeServices.layer,
                  Layer.mock(ThreadManagementService.ThreadManagementService)({
                    getThreadShell: (threadId) =>
                      Ref.getAndUpdate(lookups, (count) => count + 1).pipe(
                        Effect.flatMap((count) =>
                          count === 0
                            ? Effect.succeed(
                                liveThreadShell(threadId, { runtimeMode: "approval-required" }),
                              )
                            : Effect.fail(new OrchestratorProjectionError({ threadId })),
                        ),
                      ),
                  }),
                  ServerSettings.layerTest(),
                  Layer.mock(ProviderRegistry.ProviderRegistry)({
                    getProviders: Effect.succeed([]),
                  }),
                  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                    list: () => Effect.succeed([]),
                  }),
                  Layer.mock(ProjectService.ProjectService)({}),
                  Layer.mock(SecretRequests.SecretRequests)({}),
                  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                  Layer.mock(CommandRunner.CommandRunner)({}),
                  Layer.mock(ScheduledTaskService.ScheduledTaskService)({
                    liveRuns: () => Effect.succeed(null),
                    recentRunCounts: () => Effect.succeed(new Map()),
                    list: () => Effect.succeed({ tasks: [bound] }),
                    upsert: () =>
                      Ref.update(upserted, (count) => count + 1).pipe(Effect.as({ task: bound })),
                  }),
                ),
              ),
            ),
          ),
        );
        const updated = yield* mcp.updateScheduledTask(supervisedClient, {
          scheduledTaskId: bound.id,
          prompt: "Something else",
        });
        assert.equal(yield* Ref.get(upserted), 1);
        assert.equal(updated.scheduledTaskId, bound.id);
        assert.equal(updated.webhookUrl, undefined);
      }),
    );
  });

  describe("the base branch of an unbound scheduled task", () => {
    const projectId = ProjectId.make("project:scheduled-base");
    const workspaceRoot = "/repo/scheduled-base";
    /** An instant as the wall-clock time here, with no offset, as a fixed time names occurrences. */
    const localTime = (instant: string) => {
      const at = DateTime.toParts(
        DateTime.makeZonedUnsafe(instant, { timeZone: DateTime.zoneMakeLocal() }),
      );
      const two = (value: number) => String(value).padStart(2, "0");
      return `${at.year}-${two(at.month)}-${two(at.day)}T${two(at.hour)}:${two(at.minute)}`;
    };
    const existing: ScheduledTask = {
      id: ScheduledTaskId.make("scheduled-task:base"),
      title: "Nightly",
      prompt: "Check the build",
      enabled: true,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    };
    const client: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:scheduled-base"),
      requestNamespace: "client:scheduled-base",
      thread: undefined,
      client: {
        sessionId: "scheduled-base",
        label: "Claude Code",
        access: "approval-required",
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const service = (
      git: Partial<GitVcsDriver.GitVcsDriver["Service"]>,
      saved: Ref.Ref<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>,
      listed: ReadonlyArray<ScheduledTask> = [existing],
      threads: Partial<ThreadManagementService.ThreadManagementService["Service"]> = {},
      tasks: Partial<ScheduledTaskService.ScheduledTaskService["Service"]> = {},
      providers: ReadonlyArray<ServerProvider> = [],
      linked: ReadonlyArray<EnvironmentId> = [],
    ) =>
      OrchestratorMcpService.layer.pipe(
        Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
        Layer.provide(
          Layer.mock(PeerLinks.PeerLinks)({
            listStored: Effect.succeed(linked.map((environmentId) => ({ environmentId }) as never)),
          }),
        ),
        Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)(git)),
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)(threads),
            ServerSettings.layerTest(),
            MemoryAdmission.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(providers),
            }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([]),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: projectId,
                  workspaceRoot,
                  defaultModelSelection: existing.modelSelection,
                } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(CommandRunner.CommandRunner)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({
              liveRuns: () => Effect.succeed(null),
              recentRunCounts: () => Effect.succeed(new Map()),
              list: () => Effect.succeed({ tasks: listed }),
              upsert: (input) =>
                Ref.update(saved, (strategies) => [...strategies, input.workspaceStrategy]).pipe(
                  Effect.as({ task: existing }),
                ),
              ...tasks,
            }),
          ),
        ),
      );
    const masterRepository: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: (cwd, remoteName) =>
        Effect.succeed(cwd === workspaceRoot && remoteName === "origin" ? "master" : null),
      resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
    };
    const schedule = { type: "interval", everyMs: 3_600_000 } as const;

    it.effect(
      "updates a scheduled task's own model and restores the default without overwriting it",
      () =>
        Effect.gen(function* () {
          const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
          const own = existing.modelSelection;
          const defaultModel = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-default",
          };
          const selected = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-explicit",
            options: [{ id: "reasoningEffort", value: "high" }],
            autoAccount: true,
          };
          const stored = yield* Ref.make<ScheduledTask>({ ...existing, followsDefaultModel: true });
          const effective = (task: ScheduledTask) =>
            task.followsDefaultModel ? { ...task, modelSelection: defaultModel } : task;
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                masterRepository,
                saved,
                [],
                {},
                {
                  list: (options) =>
                    Ref.get(stored).pipe(
                      Effect.map((task) => ({
                        tasks: [options?.resolveModels === false ? task : effective(task)],
                      })),
                    ),
                  upsert: (input) =>
                    Ref.updateAndGet(stored, (task) => ({
                      ...task,
                      title: input.title,
                      modelSelection: input.modelSelection,
                      followsDefaultModel: input.followsDefaultModel ?? task.followsDefaultModel,
                    })).pipe(Effect.map((task) => ({ task: effective(task) }))),
                },
                [
                  {
                    instanceId: selected.instanceId,
                    driver: ProviderDriverKind.make("codex"),
                    enabled: true,
                    installed: true,
                    status: "ready",
                    version: null,
                    auth: { status: "authenticated" },
                    checkedAt: "2026-11-08T00:00:00Z",
                    models: [selected.model, own.model].map((slug) => ({
                      slug,
                      name: slug,
                      isCustom: false,
                      capabilities: null,
                    })),
                    slashCommands: [],
                    skills: [],
                  },
                ],
              ),
            ),
          );
          yield* mcp.updateScheduledTask(client, {
            scheduledTaskId: existing.id,
            title: "Renamed",
          });
          assert.deepEqual((yield* Ref.get(stored)).modelSelection, own);
          assert.equal((yield* Ref.get(stored)).followsDefaultModel, true);
          const changed = yield* mcp.updateScheduledTask(client, {
            scheduledTaskId: existing.id,
            modelSelection: selected,
          });
          assert.deepEqual(changed.modelSelection, selected);
          assert.equal(changed.followsDefaultModel, false);
          const restored = yield* mcp.updateScheduledTask(client, {
            scheduledTaskId: existing.id,
            followsDefaultModel: true,
          });
          assert.deepEqual(restored.modelSelection, defaultModel);
          assert.equal(restored.followsDefaultModel, true);
          assert.deepEqual((yield* Ref.get(stored)).modelSelection, selected);
          const listed = yield* mcp.listScheduledTasks(client, {});
          assert.deepEqual(listed.tasks[0]?.modelSelection, defaultModel);
          const retained = yield* mcp
            .updateScheduledTask(client, {
              scheduledTaskId: existing.id,
              modelSelection: own,
              followsDefaultModel: true,
            })
            .pipe(Effect.flip);
          const conflictingCreate = yield* mcp
            .scheduleTask(client, {
              projectId,
              prompt: "Run checks",
              schedule,
              modelSelection: own,
              followsDefaultModel: true,
            })
            .pipe(Effect.flip);
          assert.equal(conflictingCreate.code, "invalid_request");
          assert.include(conflictingCreate.message, "followsDefaultModel");
          assert.equal(retained.code, "invalid_request");
          assert.include(retained.message, "followsDefaultModel");
          assert.deepEqual((yield* Ref.get(stored)).modelSelection, selected);
        }),
    );

    it.effect("a change names the chat that made it, or the client outside a chat", () =>
      Effect.gen(function* () {
        const at = "2026-11-13T19:41:29.000Z";
        const callerId = ThreadId.make("thread:scheduled-author");
        const caller = idleThreadProjection({ ...liveThreadShell(callerId), projectId });
        const stored = yield* Ref.make<ScheduledTask>(existing);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              [],
              { getThreadRecords: () => Effect.succeed(caller) },
              {
                list: () => Ref.get(stored).pipe(Effect.map((task) => ({ tasks: [task] }))),
                upsert: (input, by) =>
                  Ref.updateAndGet(stored, (task) => ({
                    ...task,
                    enabled: input.enabled,
                    changedBy: { ...by, at },
                  })).pipe(Effect.map((task) => ({ task }))),
              },
            ),
          ),
        );
        const author = Effect.map(
          mcp.listScheduledTasks(client, {}),
          (listed) => listed.tasks[0]?.changedBy,
        );
        assert.equal(yield* author, undefined);

        yield* mcp.updateScheduledTask(client, { scheduledTaskId: existing.id, enabled: false });
        assert.deepEqual(yield* author, {
          kind: "mcp",
          threadId: null,
          client: "Claude Code",
          at,
        });

        const fromChat: McpInvocationScope = {
          ...client,
          thread: {
            threadId: callerId,
            providerSessionId: "provider:scheduled-author",
            providerInstanceId: caller.thread.providerInstanceId,
          },
          client: undefined,
        };
        yield* mcp.updateScheduledTask(fromChat, { scheduledTaskId: existing.id, enabled: true });
        assert.deepEqual(yield* author, { kind: "mcp", threadId: callerId, at });
      }),
    );

    it.effect.each(
      [
        { model: "gpt-5", options: [], code: "model_unavailable", catalog: "missing" },
        { model: "gpt-5", options: [], code: "model_unavailable", catalog: "empty" },
        { model: "typo", options: [], code: "model_unavailable" },
        { model: "gpt-5", options: [{ id: "effort", value: "invalid" }], code: "invalid_request" },
        { model: "gpt-5", options: [{ id: "bogus", value: "high" }], code: "invalid_request" },
        {
          model: "gpt-5",
          options: [
            { id: "effort", value: "high" },
            { id: "effort", value: "high" },
          ],
          code: "invalid_request",
        },
      ].flatMap((row) =>
        ["create", "update"].flatMap((operation) =>
          ["model", "fallback"].flatMap((field) =>
            // A fallback on an account this machine lacks is the machine's that has it to check.
            field === "fallback" && row.catalog !== undefined ? [] : [{ ...row, operation, field }],
          ),
        ),
      ),
    )(
      "refuses $operation of an unverifiable scheduled $field: $catalog $model $options",
      ({ model, options, code, catalog, operation, field }) =>
        Effect.gen(function* () {
          const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
          const provider: ServerProvider = {
            instanceId: existing.modelSelection.instanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-11-08T00:00:00.000Z",
            models: [
              {
                slug: "gpt-5",
                name: "GPT",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "effort",
                      label: "Effort",
                      type: "select",
                      options: [{ id: "high", label: "High" }],
                    },
                  ],
                },
              },
            ],
            slashCommands: [],
            skills: [],
          };
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                masterRepository,
                saved,
                [existing],
                {},
                {},
                catalog === "missing"
                  ? []
                  : [{ ...provider, models: catalog === "empty" ? [] : provider.models }],
              ),
            ),
          );
          const modelSelection = {
            instanceId: provider.instanceId,
            model,
            options,
            autoAccount: true,
          };
          const selection =
            field === "fallback"
              ? { fallbackModelSelections: [modelSelection] }
              : { modelSelection };
          const result =
            operation === "update"
              ? mcp.updateScheduledTask(client, { scheduledTaskId: existing.id, ...selection })
              : mcp.scheduleTask(client, {
                  projectId,
                  prompt: "Run checks",
                  schedule,
                  ...selection,
                });
          assert.equal((yield* result.pipe(Effect.flip)).code, code);
          assert.deepEqual(
            (yield* mcp.listScheduledTasks(client, {})).tasks[0]?.modelSelection,
            existing.modelSelection,
          );
          assert.deepEqual(yield* Ref.get(saved), []);
        }),
    );

    it.effect.each(
      ["create", "update"].flatMap((operation) =>
        ["missing", "not installed"].map((account) => ({ operation, account })),
      ),
    )(
      "saves on $operation a scheduled fallback for an account $account here",
      ({ operation, account }) =>
        Effect.gen(function* () {
          // Another machine's account, with a custom model and an option this one does not list.
          const fallback = {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-custom",
            options: [{ id: "serviceTier", value: "fast" }],
            autoAccount: true,
          };
          const savedFallbacks: Array<ReadonlyArray<ModelSelection> | undefined> = [];
          const withoutCli: ServerProvider = {
            instanceId: fallback.instanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            installed: false,
            version: null,
            status: "error",
            auth: { status: "unknown" },
            checkedAt: "2026-11-08T00:00:00.000Z",
            models: [
              {
                slug: "claude-opus",
                name: "Claude Opus",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "effort",
                      label: "Effort",
                      type: "select",
                      options: [{ id: "high", label: "High" }],
                    },
                  ],
                },
              },
            ],
            slashCommands: [],
            skills: [],
          };
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                masterRepository,
                yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
                [existing],
                {},
                {
                  upsert: (input) =>
                    Effect.sync(() => {
                      savedFallbacks.push(input.fallbackModelSelections);
                      return { task: existing };
                    }),
                },
                account === "missing" ? [] : [withoutCli],
              ),
            ),
          );
          const fallbackModelSelections = [fallback];
          yield* operation === "update"
            ? mcp.updateScheduledTask(client, {
                scheduledTaskId: existing.id,
                fallbackModelSelections,
              })
            : mcp.scheduleTask(client, {
                projectId,
                prompt: "Run checks",
                schedule,
                fallbackModelSelections,
              });
          assert.deepEqual(savedFallbacks, [fallbackModelSelections]);
        }),
    );

    it.effect("refuses a model override for a task bound to a thread", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const boundId = ThreadId.make("thread:bound-model");
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(masterRepository, saved, [{ ...existing, threadId: boundId }], {
              getThreadShell: () =>
                Effect.succeed(liveThreadShell(boundId, { runtimeMode: "approval-required" })),
            }),
          ),
        );
        const error = yield* mcp
          .updateScheduledTask(client, {
            scheduledTaskId: existing.id,
            modelSelection: existing.modelSelection,
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "invalid_request");
        assert.include(error.message, "bound to a thread");
        assert.deepEqual(yield* Ref.get(saved), []);
      }),
    );

    it.effect("starts from the project's default branch", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service(masterRepository, saved)),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef: "origin/master", startFromOrigin: true },
        ]);
      }),
    );

    it.effect("saves a group, keeps it when an update leaves it out, and clears it on null", () =>
      Effect.gen(function* () {
        const stored = yield* Ref.make(existing);
        const groups = yield* Ref.make<ReadonlyArray<string | null | undefined>>([]);
        const tasks: Partial<ScheduledTaskService.ScheduledTaskService["Service"]> = {
          list: () => Ref.get(stored).pipe(Effect.map((task) => ({ tasks: [task] }))),
          upsert: (input) =>
            Ref.update(groups, (saved) => [...saved, input.group]).pipe(
              Effect.andThen(
                Ref.updateAndGet(stored, (task) =>
                  input.group === undefined ? task : { ...task, group: input.group },
                ),
              ),
              Effect.map((task) => ({ task })),
            ),
        };
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service(masterRepository, saved, [], {}, tasks)),
        );
        const created = yield* mcp.scheduleTask(client, {
          projectId,
          prompt: "Check the build",
          schedule,
          group: "Machine care",
        });
        const id = created.scheduledTaskId;
        const renamed = yield* mcp.updateScheduledTask(client, { scheduledTaskId: id, title: "R" });
        const cleared = yield* mcp.updateScheduledTask(client, {
          scheduledTaskId: id,
          group: null,
        });
        assert.deepEqual(
          [created.group, renamed.group, "group" in cleared],
          ["Machine care", "Machine care", false],
        );
        assert.deepEqual(yield* Ref.get(groups), ["Machine care", undefined, null]);
      }),
    );

    it.effect.each([
      { name: "never run", task: {}, runStatus: undefined, outcome: null },
      {
        name: "still running",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "running" },
        runStatus: undefined,
        outcome: "working",
      },
      {
        name: "failed to start",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "failed" },
        runStatus: undefined,
        outcome: "failed",
      },
      {
        name: "started, thread still going",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: "waiting",
        outcome: "working",
      },
      {
        name: "started, thread completed",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: "completed",
        outcome: "completed",
      },
      {
        name: "started, thread failed",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: "failed",
        outcome: "failed",
      },
      {
        name: "started, thread stopped by a user or agent",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: "interrupted",
        stopRequested: true,
        outcome: "failed",
      },
      {
        name: "started, thread cut off by a restart that will continue it",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: "interrupted",
        continues: true,
        outcome: "working",
      },
      {
        name: "started, thread quiet for longer than its provider's turns go",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: "running",
        quietHours: 6,
        outcome: "failed",
      },
      {
        name: "started, thread still going behind a queued run someone cancelled",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: "running",
        cancelledQueuedRun: true,
        outcome: "working",
      },
      {
        name: "started, thread completed before a queued run someone cancelled",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: "completed",
        cancelledQueuedRun: true,
        outcome: "completed",
      },
      {
        name: "started, thread gone",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: undefined,
        outcome: "completed",
      },
      {
        name: "started, thread's turn over while a task it delegated runs",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: "completed",
        delegating: true,
        outcome: "working",
      },
      {
        name: "started for its 01:00 occurrence, thread completed",
        task: {
          lastRunAt: "2026-10-05T01:00:00.000Z",
          lastRunStatus: "succeeded",
          lastRunScheduledFor: "2026-10-05T01:00:00.000Z",
        },
        runStatus: "completed",
        outcome: "completed",
        occurrence: "2026-10-05T01:00:00.000Z",
      },
      {
        // Each machine reads a fixed time's occurrence in its own zone, so it carries no offset.
        name: "started for its fixed time, thread completed",
        task: {
          schedule: { type: "fixed_time", timeOfDay: "09:00" },
          lastRunAt: "2026-10-05T01:00:00.000Z",
          lastRunStatus: "succeeded",
          lastRunScheduledFor: "2026-10-05T01:00:00.000Z",
        },
        runStatus: "completed",
        outcome: "completed",
        occurrence: localTime("2026-10-05T01:00:00.000Z"),
      },
      {
        name: "started now by hand, thread completed",
        task: {
          lastRunAt: "2026-10-05T01:00:00.000Z",
          lastRunStatus: "succeeded",
          lastRunScheduledFor: null,
        },
        runStatus: "completed",
        outcome: "completed",
        occurrence: null,
      },
      {
        name: "completed, then its run condition is checking the next one",
        task: {
          lastRunAt: "2026-10-05T01:00:00.000Z",
          lastRunStatus: "succeeded",
          runCheckStartedAt: "2026-10-06T01:00:00.000Z",
          runCheckScheduledFor: "2026-10-06T01:00:00.000Z",
        },
        runStatus: "completed",
        checkingSince: "2026-10-06T01:00:00.000Z",
        checkingFor: "2026-10-06T01:00:00.000Z",
        outcome: "completed",
      },
      {
        name: "completed, then its run condition found no work and was cleared",
        task: {
          lastRunAt: "2026-10-05T01:00:00.000Z",
          lastRunStatus: "succeeded",
          runCondition: null,
          lastNoWorkSkip: {
            at: "2026-10-06T01:00:00.000Z",
            scheduledFor: "2026-10-06T01:00:00.000Z",
            reason: "No open pull requests",
          },
        },
        runStatus: "completed",
        outcome: "completed",
      },
      {
        name: "never run, its run condition checking",
        task: { runCheckStartedAt: "2026-10-05T01:00:00.000Z" },
        runStatus: undefined,
        checkingSince: "2026-10-05T01:00:00.000Z",
        outcome: null,
      },
      {
        name: "routed to another provider",
        task: {
          threadId: null,
          lastRunAt: "2026-10-05T01:00:00.000Z",
          lastRunStatus: "succeeded",
        },
        runStatus: "completed",
        outcome: "completed",
        routedModel: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" },
      },
      {
        name: "started after an earlier skip",
        task: {
          lastRunAt: "2026-10-05T01:00:00.000Z",
          lastRunStatus: "succeeded",
          lastNoWorkSkip: { at: "2026-10-04T01:00:00.000Z", scheduledFor: null, reason: null },
        },
        runStatus: "failed",
        outcome: "failed",
      },
    ])(
      "reports the last run as $outcome when it was $name",
      ({ task, runStatus, outcome, checkingSince, checkingFor, ...row }) =>
        Effect.gen(function* () {
          const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
          const listed: ScheduledTask = {
            ...existing,
            ...task,
            lastRunThreadId: ThreadId.make("thread:last-run"),
          } as ScheduledTask;
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(masterRepository, saved, [listed], {
                getThreadRecords: (_threadId, records) =>
                  runStatus === undefined
                    ? Effect.fail("thread is gone" as never)
                    : (records as ReadonlyArray<string>).includes("turnItems")
                      ? Effect.succeed({
                          turnItems:
                            "stopRequested" in row ? [{ type: "run_interrupt_request" }] : [],
                        } as never)
                      : DateTime.now.pipe(
                          Effect.map(
                            (now) =>
                              ({
                                thread: {
                                  id: "thread:last-run",
                                  updatedAt: DateTime.subtract(now, {
                                    hours: "quietHours" in row ? row.quietHours : 0,
                                  }),
                                },
                                runs: [
                                  {
                                    ordinal: 1,
                                    status: runStatus,
                                    threadId: "thread:last-run",
                                    startedAt: "2026-10-05T01:00:00.000Z",
                                    ...("routedModel" in row
                                      ? {
                                          modelSelection: row.routedModel,
                                          crossProviderFailoverFrom: "claudeAgent",
                                        }
                                      : {}),
                                  },
                                  ...("cancelledQueuedRun" in row
                                    ? [
                                        {
                                          ordinal: 2,
                                          status: "cancelled",
                                          threadId: "thread:last-run",
                                          startedAt: null,
                                        },
                                      ]
                                    : []),
                                ],
                                subagents:
                                  "delegating" in row
                                    ? [
                                        {
                                          status: "running",
                                          completionDelivery: null,
                                          childThreadId: null,
                                        },
                                      ]
                                    : [],
                                providerThreads: [],
                              }) as never,
                          ),
                        ),
                restartContinuationPending: () =>
                  Effect.succeed("continues" in row && row.continues === true),
              }),
            ),
          );
          const { tasks } = yield* mcp.listScheduledTasks(client, { projectId });
          assert.deepEqual<unknown>(
            tasks[0]?.lastRun,
            outcome === null
              ? null
              : {
                  at: "2026-10-05T01:00:00.000Z",
                  outcome,
                  ...("stopRequested" in row ? { stopped: true } : {}),
                  ...("occurrence" in row ? { occurrence: row.occurrence } : {}),
                  ...("routedModel" in row
                    ? { modelSelection: row.routedModel, crossProviderFailover: "usageLimit" }
                    : {}),
                },
          );
          assert.equal(tasks[0]?.checkingSince, checkingSince);
          assert.equal(tasks[0]?.checkingFor, checkingFor);
          assert.deepEqual(
            tasks[0]?.lastSkipped,
            "lastNoWorkSkip" in task
              ? { ...task.lastNoWorkSkip, occurrence: task.lastNoWorkSkip.scheduledFor }
              : undefined,
          );
        }),
    );

    it.effect(
      "lists a new-thread task's live runs against its limit and each task's recent run counts, and none for others",
      () =>
        Effect.gen(function* () {
          const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
          // The service counts no live runs for a task its limit does not apply to.
          const unlimited = { ...existing, id: ScheduledTaskId.make("task:unlimited") };
          const counts = {
            last7Days: { outcomes: { skipped: 3 }, skipReasons: { no_work: 3 } },
            last30Days: {
              outcomes: { succeeded: 1, skipped: 9 },
              skipReasons: { no_work: 8, usage_limited: 1 },
            },
          };
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                masterRepository,
                saved,
                [{ ...existing, maxLiveRuns: 2 }, unlimited],
                {},
                {
                  liveRuns: (task) => Effect.succeed(task.id === unlimited.id ? null : 1),
                  recentRunCounts: () => Effect.succeed(new Map([[existing.id, counts]])),
                },
              ),
            ),
          );
          const { tasks } = yield* mcp.listScheduledTasks(client, { projectId });
          assert.deepEqual(
            tasks.map((task) => [task.maxLiveRuns, task.liveRuns, task.runCounts]),
            [
              [2, 1, counts],
              [
                undefined,
                undefined,
                {
                  last7Days: { outcomes: {}, skipReasons: {} },
                  last30Days: { outcomes: {}, skipReasons: {} },
                },
              ],
            ],
          );
        }),
    );

    it.effect(
      "sets and clears a run condition for a full-access caller only, and lists what it did",
      () =>
        Effect.gen(function* () {
          const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
          const saves = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
          const here = EnvironmentId.make("environment:here");
          const vps = EnvironmentId.make("environment:vps");
          const runCondition = { command: "node ~/check.mjs", timeoutSeconds: 60 };
          const lastNoWorkSkip = {
            at: "2026-10-05T01:00:00.000Z",
            scheduledFor: "2026-10-05T01:00:00.000Z",
            reason: "No open pull requests",
          };
          const sharing = (runOn: "one" | "every"): NonNullable<ScheduledTask["shared"]> => ({
            revision: { at: "2026-11-10T00:00:00.000Z", environmentId: here },
            project: { type: "repository", canonicalKey: "github.com/acme/app", title: "App" },
            excludedEnvironmentIds: [],
            runOn,
          });
          const listed: ReadonlyArray<ScheduledTask> = [
            { ...existing, runCondition, lastNoWorkSkip, shared: sharing("one") },
            {
              ...existing,
              id: ScheduledTaskId.make("scheduled-task:every"),
              shared: sharing("every"),
            },
            {
              ...existing,
              id: ScheduledTaskId.make("scheduled-task:unordered"),
              shared: {
                ...sharing("one"),
                project: { type: "repository", canonicalKey: "github.com/acme/other", title: "O" },
              },
            },
          ];
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                masterRepository,
                saved,
                listed,
                {},
                {
                  list: () =>
                    Effect.succeed({
                      tasks: listed,
                      projectMachineOrders: [
                        {
                          project: sharing("one").project,
                          order: [vps, here],
                          witnessEnvironmentId: vps,
                          revision: { at: "2026-11-10T00:00:00.000Z", environmentId: here },
                        },
                      ],
                    }),
                  upsert: (input) =>
                    Ref.update(saves, (all) => [...all, input]).pipe(Effect.as({ task: existing })),
                },
              ),
            ),
          );
          const fullAccess: McpInvocationScope = {
            ...client,
            client: { ...client.client!, access: "full-access" },
          };
          const fullAccessPlanning: McpInvocationScope = {
            ...client,
            client: {
              ...client.client!,
              access: "full-access",
              narrowedTo: { runtimeMode: "full-access", interactionMode: "plan" },
            },
          };
          const every = ScheduledTaskId.make("scheduled-task:every");
          yield* mcp.scheduleTask(fullAccess, {
            projectId,
            prompt: "Review PRs",
            schedule,
            runCondition,
          });
          yield* mcp.updateScheduledTask(fullAccess, {
            scheduledTaskId: existing.id,
            title: "Kept",
          });
          yield* mcp.updateScheduledTask(fullAccess, {
            scheduledTaskId: existing.id,
            runCondition: null,
          });
          // A task without a condition stays editable below full access.
          yield* mcp.updateScheduledTask(client, { scheduledTaskId: every, title: "Kept" });
          assert.deepEqual(
            (yield* Ref.get(saves)).map((input) =>
              "runCondition" in input ? input.runCondition : "omitted",
            ),
            [runCondition, "omitted", null, "omitted"],
          );
          // Setting one needs full access in default mode; a task that has one, the same to edit.
          const refusals: ReadonlyArray<Effect.Effect<object, OrchestratorMcpFailure>> = [
            mcp.scheduleTask(client, { projectId, prompt: "Review PRs", schedule, runCondition }),
            mcp.updateScheduledTask(client, { scheduledTaskId: every, runCondition }),
            mcp.scheduleTask(fullAccessPlanning, {
              projectId,
              prompt: "Review PRs",
              schedule,
              runCondition,
            }),
            mcp.updateScheduledTask(fullAccessPlanning, { scheduledTaskId: every, runCondition }),
            mcp.updateScheduledTask(client, { scheduledTaskId: existing.id, title: "Edited" }),
            mcp.deleteScheduledTask(client, { scheduledTaskId: existing.id }),
          ];
          for (const refused of refusals) {
            assert.include(
              ["runtime_mode_escalation_denied", "interaction_mode_escalation_denied"],
              (yield* refused.pipe(Effect.flip)).code,
            );
          }
          assert.lengthOf(yield* Ref.get(saves), 4);

          const { tasks } = yield* mcp.listScheduledTasks(client, { projectId });
          assert.deepEqual(
            tasks.map((task) => [
              task.runCondition,
              task.lastSkipped,
              task.machineOrder,
              task.machineWitness,
              task.definedOn,
              task.definedAt,
            ]),
            [
              [
                runCondition,
                { ...lastNoWorkSkip, occurrence: lastNoWorkSkip.scheduledFor },
                [vps, here],
                vps,
                here,
                "2026-11-10T00:00:00.000Z",
              ],
              [undefined, undefined, undefined, undefined, here, "2026-11-10T00:00:00.000Z"],
              [undefined, undefined, [], undefined, here, "2026-11-10T00:00:00.000Z"],
            ],
          );
        }),
    );

    it.effect("saves a fixed-time task's catch-up choice and reads it back", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const saves = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const weekly: ScheduledTask = {
          ...existing,
          id: ScheduledTaskId.make("scheduled-task:weekly"),
          schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1] },
          catchUpMissedRun: true,
        };
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              saved,
              [weekly, existing],
              {},
              {
                upsert: (input) =>
                  Ref.update(saves, (all) => [...all, input]).pipe(Effect.as({ task: weekly })),
              },
            ),
          ),
        );
        yield* mcp.scheduleTask(client, {
          projectId,
          prompt: "Sync from upstream",
          schedule: weekly.schedule,
          catchUpMissedRun: false,
        });
        yield* mcp.updateScheduledTask(client, { scheduledTaskId: weekly.id, prompt: "Sync" });
        yield* mcp.updateScheduledTask(client, {
          scheduledTaskId: existing.id,
          schedule: weekly.schedule,
          catchUpMissedRun: true,
        });
        assert.deepEqual(
          (yield* Ref.get(saves)).map((input) => input.catchUpMissedRun),
          [false, undefined, true],
        );
        const { tasks } = yield* mcp.listScheduledTasks(client, { projectId });
        assert.deepEqual(
          [weekly.id, existing.id].map(
            (id) => tasks.find((task) => task.scheduledTaskId === id)?.catchUpMissedRun,
          ),
          [true, undefined],
        );
      }),
    );

    it.effect(
      "refuses to bind a shared task to a thread, run one machine of an unshared task, or catch up a schedule without fixed times",
      () =>
        Effect.gen(function* () {
          const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(service(masterRepository, saved)),
          );
          const created = yield* mcp
            .scheduleTask(client, {
              projectId,
              prompt: "Check the build",
              schedule,
              shared: true,
              bindToCurrentThread: true,
            })
            .pipe(Effect.flip);
          const updated = yield* mcp
            .updateScheduledTask(client, {
              scheduledTaskId: existing.id,
              shared: true,
              bindToCurrentThread: true,
            })
            .pipe(Effect.flip);
          assert.deepEqual([created.code, updated.code], ["invalid_request", "invalid_request"]);

          const oneMachineErrors = [
            yield* mcp
              .scheduleTask(client, {
                projectId,
                prompt: "Check the build",
                schedule,
                oneMachine: true,
              })
              .pipe(Effect.flip),
            yield* mcp
              .updateScheduledTask(client, { scheduledTaskId: existing.id, oneMachine: true })
              .pipe(Effect.flip),
          ];
          for (const error of oneMachineErrors) {
            assert.deepEqual(
              { code: error.code, message: error.message },
              {
                code: "invalid_request",
                message: "oneMachine needs a shared task: pass shared: true as well.",
              },
            );
          }

          const catchUpErrors = [
            yield* mcp
              .scheduleTask(client, {
                projectId,
                prompt: "Check the build",
                schedule,
                catchUpMissedRun: true,
              })
              .pipe(Effect.flip),
            yield* mcp
              .updateScheduledTask(client, { scheduledTaskId: existing.id, catchUpMissedRun: true })
              .pipe(Effect.flip),
          ];
          for (const error of catchUpErrors) {
            assert.deepEqual(
              { code: error.code, message: error.message },
              {
                code: "invalid_request",
                message:
                  "catchUpMissedRun applies only to a fixed_time schedule: other schedules never catch up.",
              },
            );
          }
          assert.deepEqual(yield* Ref.get(saved), []);
        }),
    );

    it.effect("schedules a task that reads a prompt file, and keeps the file unless told", () =>
      Effect.gen(function* () {
        const promptFile = {
          path: "automations/daily.md",
          lastRead: { at: "2026-11-10T00:00:00.000Z", ref: "origin/main", commit: "c1" },
        };
        const fileTask: ScheduledTask = { ...existing, prompt: "Run the daily check.", promptFile };
        const saves = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              saved,
              [fileTask],
              {},
              {
                upsert: (input) =>
                  Ref.update(saves, (all) => [...all, input]).pipe(Effect.as({ task: fileTask })),
              },
            ),
          ),
        );

        const created = yield* mcp.scheduleTask(client, {
          projectId,
          promptFile: "automations/daily.md",
          schedule,
        });
        assert.deepEqual(created.promptFile, promptFile);
        yield* mcp.updateScheduledTask(client, {
          scheduledTaskId: existing.id,
          promptFile: null,
          prompt: "Typed instead.",
        });
        assert.deepEqual(
          (yield* Ref.get(saves)).map((input) => [input.title, input.prompt, input.promptFile]),
          [
            ["automations/daily.md", undefined, "automations/daily.md"],
            [existing.title, "Typed instead.", null],
          ],
        );

        const refusals = [
          mcp.scheduleTask(client, {
            projectId,
            prompt: "Run it",
            promptFile: "automations/daily.md",
            schedule,
          }),
          mcp.updateScheduledTask(client, { scheduledTaskId: existing.id, prompt: "Run it" }),
        ];
        const messages = [];
        for (const refused of refusals) messages.push((yield* refused.pipe(Effect.flip)).message);
        assert.deepEqual(messages, [
          "Pass `prompt` or `promptFile`, not both: a task with a prompt file runs what the file says.",
          "This task reads its prompt from automations/daily.md. To give it a prompt instead, pass promptFile: null with prompt.",
        ]);
        assert.deepEqual(
          (yield* mcp.listScheduledTasks(client, { projectId })).tasks[0]?.promptFile,
          promptFile,
        );
      }),
    );

    describe("machines a shared task leaves out", () => {
      const work = EnvironmentId.make("environment:work-machine");
      const vps = EnvironmentId.make("environment:vps");
      const sharing = (
        excludedEnvironmentIds: ReadonlyArray<EnvironmentId>,
        runOn?: "one" | "every",
      ): NonNullable<ScheduledTask["shared"]> => ({
        revision: { at: "2026-11-10T00:00:00.000Z", environmentId: client.environmentId },
        project: { type: "none" },
        excludedEnvironmentIds,
        ...(runOn === undefined ? {} : { runOn }),
      });
      const sharedTask = (shared: ScheduledTask["shared"]): ScheduledTask => ({
        ...existing,
        shared,
      });
      // Stores what the service saves, so a later call reads it back the way the real one does.
      // Reached without a link from here: in the project's machine order, or pulling from here.
      const cpc = EnvironmentId.make("environment:cpc");
      const storeFor = (initial: ReadonlyArray<ScheduledTask>) =>
        Effect.gen(function* () {
          const stored = yield* Ref.make(initial);
          const saves = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
          const tasks: Partial<ScheduledTaskService.ScheduledTaskService["Service"]> = {
            knownMachineIds: () => Effect.succeed([cpc]),
            list: () => Ref.get(stored).pipe(Effect.map((listed) => ({ tasks: listed }))),
            upsert: (input) =>
              Ref.update(saves, (all) => [...all, input]).pipe(
                Effect.andThen(
                  Ref.modify(stored, (listed) => {
                    const before = listed.find((task) => task.id === input.id);
                    const task: ScheduledTask = {
                      ...(before ?? existing),
                      id: input.id ?? existing.id,
                      shared:
                        input.shared === undefined
                          ? before?.shared
                          : input.shared === null
                            ? undefined
                            : sharing(
                                input.shared.excludedEnvironmentIds,
                                input.shared.runOn ?? before?.shared?.runOn,
                              ),
                    };
                    return [
                      task,
                      [...listed.filter((other) => other.id !== task.id), task] as const,
                    ];
                  }),
                ),
                Effect.map((task) => ({ task })),
              ),
          };
          return { saves, tasks };
        });
      const run = <A, E>(
        initial: ReadonlyArray<ScheduledTask>,
        body: (
          mcp: OrchestratorMcpService.OrchestratorMcpService["Service"],
          saves: Ref.Ref<ReadonlyArray<ScheduledTaskUpsertInput>>,
        ) => Effect.Effect<A, E>,
      ) =>
        Effect.gen(function* () {
          const { saves, tasks } = yield* storeFor(initial);
          const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(service(masterRepository, saved, [], {}, tasks, [], [work, vps])),
          );
          return yield* body(mcp, saves);
        });
      const sharedAs = (saves: ReadonlyArray<ScheduledTaskUpsertInput>) =>
        saves.map((input) => input.shared);

      it.effect("creates a shared task that leaves the work machine out, and reads it back", () =>
        run([], (mcp, saves) =>
          Effect.gen(function* () {
            const created = yield* mcp.scheduleTask(client, {
              projectId,
              prompt: "Check the build",
              schedule,
              shared: true,
              oneMachine: true,
              excludedMachines: [work, work],
            });
            assert.deepEqual(sharedAs(yield* Ref.get(saves)), [
              { excludedEnvironmentIds: [work], runOn: "one" },
            ]);
            assert.deepEqual([created.excludedMachines, created.oneMachine], [[work], true]);
            const listed = yield* mcp.listScheduledTasks(client, { projectId });
            assert.deepEqual(listed.tasks[0]?.excludedMachines, [work]);
          }),
        ),
      );

      it.effect("leaves excludedMachines out of the summary of a task that excludes none", () =>
        run([sharedTask(sharing([]))], (mcp) =>
          Effect.gen(function* () {
            const listed = yield* mcp.listScheduledTasks(client, { projectId });
            assert.equal("excludedMachines" in (listed.tasks[0] ?? {}), false);
          }),
        ),
      );

      it.effect("keeps the stored machines and run mode when an update does not mention them", () =>
        run([sharedTask(sharing([work], "one"))], (mcp, saves) =>
          Effect.gen(function* () {
            yield* mcp.updateScheduledTask(client, { scheduledTaskId: existing.id, shared: true });
            yield* mcp.updateScheduledTask(client, {
              scheduledTaskId: existing.id,
              title: "Renamed",
            });
            assert.deepEqual(sharedAs(yield* Ref.get(saves)), [
              { excludedEnvironmentIds: [work], runOn: "one" },
              undefined,
            ]);
            const listed = yield* mcp.listScheduledTasks(client, { projectId });
            assert.deepEqual(
              [listed.tasks[0]?.excludedMachines, listed.tasks[0]?.oneMachine],
              [[work], true],
            );
          }),
        ),
      );

      it.effect("keeps the stored machines when only the run mode changes", () =>
        run([sharedTask(sharing([work], "one"))], (mcp, saves) =>
          Effect.gen(function* () {
            yield* mcp.updateScheduledTask(client, {
              scheduledTaskId: existing.id,
              oneMachine: false,
            });
            assert.deepEqual(sharedAs(yield* Ref.get(saves)), [
              { excludedEnvironmentIds: [work], runOn: "every" },
            ]);
          }),
        ),
      );

      it.effect("replaces the stored machines when an update names others, or none", () =>
        run([sharedTask(sharing([work], "one"))], (mcp, saves) =>
          Effect.gen(function* () {
            yield* mcp.updateScheduledTask(client, {
              scheduledTaskId: existing.id,
              excludedMachines: [vps],
            });
            yield* mcp.updateScheduledTask(client, {
              scheduledTaskId: existing.id,
              excludedMachines: [],
            });
            assert.deepEqual(sharedAs(yield* Ref.get(saves)), [
              { excludedEnvironmentIds: [vps], runOn: "one" },
              { excludedEnvironmentIds: [], runOn: "one" },
            ]);
          }),
        ),
      );

      it.effect("keeps the machines of a task a repeated create saves over", () =>
        run([], (mcp, saves) =>
          Effect.gen(function* () {
            const request = {
              projectId,
              prompt: "Check the build",
              schedule,
              shared: true,
              clientRequestId: "same-request",
            } as const;
            yield* mcp.scheduleTask(client, { ...request, excludedMachines: [work] });
            yield* mcp.scheduleTask(client, request);
            assert.deepEqual(sharedAs(yield* Ref.get(saves)), [
              { excludedEnvironmentIds: [work] },
              { excludedEnvironmentIds: [work] },
            ]);
          }),
        ),
      );

      it.effect.each([
        {
          name: "this machine",
          machines: [client.environmentId],
          message: `excludedMachines includes this machine (${client.environmentId}). A task can't be excluded from the machine it is saved on.`,
        },
        {
          name: "a machine no copy reaches",
          machines: [work, cpc, EnvironmentId.make("environment:stranger")],
          message:
            "excludedMachines names environment:stranger, which no copy of this task reaches: this environment does not link to it, it is not in the project's machine order, and it has not pulled shared tasks from here in the last 30 days. Use environmentId values from t3_environment_links.",
        },
      ])("refuses to exclude $name", ({ machines, message }) =>
        run([sharedTask(sharing([work], "one"))], (mcp, saves) =>
          Effect.gen(function* () {
            const errors = [
              yield* mcp
                .scheduleTask(client, {
                  projectId,
                  prompt: "Check the build",
                  schedule,
                  shared: true,
                  excludedMachines: machines,
                })
                .pipe(Effect.flip),
              yield* mcp
                .updateScheduledTask(client, {
                  scheduledTaskId: existing.id,
                  excludedMachines: machines,
                })
                .pipe(Effect.flip),
            ];
            assert.deepEqual(
              errors.map((error) => ({ code: error.code, message: error.message })),
              errors.map(() => ({ code: "invalid_request", message })),
            );
            assert.deepEqual(yield* Ref.get(saves), []);
          }),
        ),
      );

      it.effect("records only a peer link that pulls for its own environment", () =>
        Effect.gen(function* () {
          const recorded = yield* Ref.make<ReadonlyArray<boolean>>([]);
          const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                masterRepository,
                saved,
                [],
                {},
                {
                  sharedCopies: (_forEnvironmentId, { recordPuller }) =>
                    Ref.update(recorded, (all) => [...all, recordPuller]).pipe(
                      Effect.as({ tasks: [], deletions: [], projectMachineOrders: [] }),
                    ),
                },
              ),
            ),
          );
          const peer = (linkedFrom: EnvironmentId | undefined): McpInvocationScope => ({
            ...client,
            client: {
              ...client.client!,
              linked: true,
              ...(linkedFrom === undefined ? {} : { linkedFrom }),
            },
          });
          for (const scope of [client, peer(undefined), peer(work), peer(cpc)]) {
            yield* mcp.sharedScheduledTasks(scope, { forEnvironmentId: cpc });
          }
          assert.deepEqual(yield* Ref.get(recorded), [false, false, false, true]);
        }),
      );

      it.effect(
        "lets a linked machine claim a shared task run only for itself or from itself",
        () =>
          Effect.gen(function* () {
            const claims = yield* Ref.make<ReadonlyArray<unknown>>([]);
            const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
              Effect.provide(
                service(
                  masterRepository,
                  yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
                  [{ ...existing, lastRunAt: "2026-11-12T07:35:01.000Z", lastRunStatus: "failed" }],
                  {},
                  {
                    claimOccurrence: (input) =>
                      Ref.update(claims, (all) => [...all, input]).pipe(Effect.as(input.holder)),
                  },
                ),
              ),
            );
            const peer = (linkedFrom: EnvironmentId): McpInvocationScope => ({
              ...client,
              client: { ...client.client!, linked: true, linkedFrom },
            });
            const claim = (
              scope: McpInvocationScope,
              holder: EnvironmentId,
              replaces: EnvironmentId | null,
            ) =>
              mcp.claimScheduledTaskOccurrence(scope, {
                scheduledTaskId: existing.id,
                occurrence: "2026-11-12T07:35:00.000Z",
                holder,
                replaces,
              });
            const refused = yield* Effect.all([
              claim(client, work, null).pipe(Effect.flip),
              claim(peer(cpc), work, null).pipe(Effect.flip),
              claim(peer(cpc), work, client.environmentId).pipe(Effect.flip),
            ]);
            assert.deepEqual(
              refused.map((error) => error.code),
              ["capability_denied", "capability_denied", "capability_denied"],
            );
            assert.deepEqual(yield* claim(peer(cpc), cpc, null), { holder: cpc });
            assert.deepEqual(yield* claim(peer(cpc), work, cpc), { holder: work });
            // Taking over from another machine tells the service whether this one's last run failed.
            assert.deepEqual(yield* claim(peer(cpc), cpc, work), { holder: cpc });
            const asked = (holder: EnvironmentId, replaces: EnvironmentId | null) => ({
              taskId: existing.id,
              occurrence: "2026-11-12T07:35:00.000Z",
              holder,
              replaces,
              by: cpc,
            });
            assert.deepEqual(yield* Ref.get(claims), [
              { ...asked(cpc, null), lastRunFailed: false },
              { ...asked(work, cpc), lastRunFailed: false },
              { ...asked(cpc, work), lastRunFailed: true },
            ]);
          }),
      );

      it.effect("excludes a machine this one does not link to but whose copies it serves", () =>
        run([sharedTask(sharing([]))], (mcp, saves) =>
          Effect.gen(function* () {
            yield* mcp.scheduleTask(client, {
              projectId,
              prompt: "Check the build",
              schedule,
              shared: true,
              excludedMachines: [cpc],
            });
            yield* mcp.updateScheduledTask(client, {
              scheduledTaskId: existing.id,
              excludedMachines: [cpc, work],
            });
            assert.deepEqual(sharedAs(yield* Ref.get(saves)), [
              { excludedEnvironmentIds: [cpc] },
              { excludedEnvironmentIds: [cpc, work] },
            ]);
          }),
        ),
      );

      it.effect("sets the project's machine order through a one-machine task", () => {
        const everyMachine = ScheduledTaskId.make("scheduled-task:every-machine");
        return run(
          [sharedTask(sharing([], "one")), { ...existing, id: everyMachine, shared: sharing([]) }],
          (mcp, saves) =>
            Effect.gen(function* () {
              yield* mcp.updateScheduledTask(client, {
                scheduledTaskId: existing.id,
                machineOrder: [vps, client.environmentId, vps],
              });
              yield* mcp.scheduleTask(client, {
                projectId,
                prompt: "Check the build",
                schedule,
                shared: true,
                oneMachine: true,
                machineOrder: [cpc, client.environmentId],
                machineWitness: cpc,
              });
              yield* mcp.updateScheduledTask(client, {
                scheduledTaskId: existing.id,
                machineWitness: null,
              });
              assert.deepEqual(sharedAs(yield* Ref.get(saves)), [
                {
                  excludedEnvironmentIds: [],
                  runOn: "one",
                  machineOrder: [vps, client.environmentId],
                },
                {
                  excludedEnvironmentIds: [],
                  runOn: "one",
                  machineOrder: [cpc, client.environmentId],
                  witnessEnvironmentId: cpc,
                },
                { excludedEnvironmentIds: [], runOn: "one", witnessEnvironmentId: null },
              ]);

              const refusals = [
                mcp.scheduleTask(client, {
                  projectId,
                  prompt: "Check the build",
                  schedule,
                  shared: true,
                  machineOrder: [vps],
                }),
                mcp.updateScheduledTask(client, {
                  scheduledTaskId: everyMachine,
                  machineOrder: [vps],
                }),
                mcp.updateScheduledTask(client, {
                  scheduledTaskId: everyMachine,
                  machineWitness: vps,
                }),
                mcp.updateScheduledTask(client, {
                  scheduledTaskId: existing.id,
                  machineOrder: [EnvironmentId.make("environment:stranger")],
                }),
              ];
              const messages = [];
              for (const refused of refusals)
                messages.push((yield* refused.pipe(Effect.flip)).message);
              assert.deepEqual(messages, [
                "machineOrder and machineWitness set up the machines of one-machine tasks: pass shared: true and oneMachine: true as well.",
                "machineOrder and machineWitness set up the machines of one-machine tasks: pass shared: true and oneMachine: true as well.",
                "machineOrder and machineWitness set up the machines of one-machine tasks: pass shared: true and oneMachine: true as well.",
                `machineOrder names environment:stranger, which is not this machine (${client.environmentId}), not linked from it, not in the project's machine order and has not pulled shared tasks from here in the last 30 days. Use environmentId values from t3_environment_links.`,
              ]);
              assert.lengthOf(yield* Ref.get(saves), 3);
            }),
        );
      });

      it.effect.each([
        { reason: "witness_not_in_order", update: true },
        { reason: "witness_unconfirmed", update: false },
      ] as const)(
        "answers a witness the service refuses ($reason) as an invalid request",
        ({ reason, update }) =>
          Effect.gen(function* () {
            const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
            const message = "Refused for its witness.";
            const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
              Effect.provide(
                service(
                  masterRepository,
                  saved,
                  [],
                  {},
                  {
                    knownMachineIds: () => Effect.succeed([]),
                    list: () => Effect.succeed({ tasks: [sharedTask(sharing([], "one"))] }),
                    upsert: () => Effect.fail(new ScheduledTaskError({ message, reason })),
                  },
                  [],
                  [work, vps],
                ),
              ),
            );
            const refused = yield* (
              update
                ? mcp.updateScheduledTask(client, {
                    scheduledTaskId: existing.id,
                    machineWitness: vps,
                  })
                : mcp.scheduleTask(client, {
                    projectId,
                    prompt: "Check the build",
                    schedule,
                    shared: true,
                    oneMachine: true,
                    machineWitness: vps,
                  })
            ).pipe(Effect.flip);
            assert.deepEqual([refused.code, refused.message], ["invalid_request", message]);
          }),
      );

      it.effect("refuses excludedMachines on a task that is not shared", () =>
        run([existing], (mcp, saves) =>
          Effect.gen(function* () {
            const errors = [
              yield* mcp
                .scheduleTask(client, {
                  projectId,
                  prompt: "Check the build",
                  schedule,
                  excludedMachines: [work],
                })
                .pipe(Effect.flip),
              yield* mcp
                .updateScheduledTask(client, {
                  scheduledTaskId: existing.id,
                  excludedMachines: [work],
                })
                .pipe(Effect.flip),
              yield* mcp
                .updateScheduledTask(client, {
                  scheduledTaskId: existing.id,
                  shared: false,
                  excludedMachines: [work],
                })
                .pipe(Effect.flip),
            ];
            for (const error of errors) {
              assert.deepEqual(
                { code: error.code, message: error.message },
                {
                  code: "invalid_request",
                  message: "excludedMachines needs a shared task: pass shared: true as well.",
                },
              );
            }
            assert.deepEqual(yield* Ref.get(saves), []);
          }),
        ),
      );
    });

    it.effect("follows the default branch when a task is unbound from its thread", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service(masterRepository, saved)),
        );
        yield* mcp.updateScheduledTask(client, {
          scheduledTaskId: existing.id,
          bindToCurrentThread: false,
        });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef: "origin/master", startFromOrigin: true },
        ]);
      }),
    );

    it.effect.each([
      {
        name: "no remote, only master",
        remote: null,
        remoteDefault: null,
        refs: ["refs/heads/master"],
        baseRef: "master",
      },
      {
        name: "no remote, main and master",
        remote: null,
        remoteDefault: null,
        refs: ["refs/heads/master", "refs/heads/main"],
        baseRef: "main",
      },
      {
        name: "no remote, neither main nor master",
        remote: null,
        remoteDefault: null,
        refs: ["refs/heads/develop"],
        baseRef: "develop",
      },
      {
        name: "no remote, neither main nor master, a detached checkout",
        remote: null,
        remoteDefault: null,
        refs: ["refs/heads/trunk", "HEAD"],
        detached: true,
        baseRef: "abc123",
      },
      {
        name: "a single-branch clone of a feature branch, no recorded HEAD",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/heads/topic", "refs/remotes/origin/topic"],
        baseRef: "refs/remotes/origin/HEAD",
      },
      {
        name: "a single-branch clone of a feature branch, a recorded HEAD",
        remote: "origin",
        remoteDefault: "trunk",
        refs: ["refs/heads/topic", "refs/remotes/origin/topic"],
        baseRef: "refs/remotes/origin/HEAD",
      },
      {
        name: "no recorded HEAD, remote main and a stale local master",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/heads/master", "refs/remotes/origin/main"],
        baseRef: "refs/remotes/origin/HEAD",
      },
      {
        name: "no recorded HEAD, master only on the remote",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/remotes/origin/master"],
        baseRef: "refs/remotes/origin/HEAD",
      },
      {
        name: "no recorded HEAD, local main and master only on the remote",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/heads/main", "refs/remotes/origin/master"],
        baseRef: "refs/remotes/origin/HEAD",
      },
      {
        name: "no recorded HEAD, nothing conventional on the remote, local main",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/heads/main", "refs/remotes/origin/develop"],
        baseRef: "refs/remotes/origin/HEAD",
      },
      {
        name: "a recorded HEAD whose branch is gone",
        remote: "origin",
        remoteDefault: "main",
        refs: ["refs/heads/main", "refs/remotes/origin/master"],
        baseRef: "refs/remotes/origin/HEAD",
      },
      {
        name: "a remote not called origin",
        remote: "upstream",
        remoteDefault: "develop",
        refs: ["refs/remotes/upstream/develop"],
        baseRef: "upstream/develop",
      },
      {
        name: "a remote not called origin, no recorded HEAD",
        remote: "upstream",
        remoteDefault: null,
        refs: ["refs/remotes/upstream/main"],
        baseRef: "refs/remotes/upstream/HEAD",
      },
    ])("$name starts from $baseRef", ({ remote, remoteDefault, refs, detached, baseRef }) =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const gitFailure = (cwd: string, detail: string) =>
          new GitCommandError({ operation: "GitVcsDriver.test", command: "git", cwd, detail });
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              {
                resolvePrimaryRemoteName: (cwd) =>
                  remote === null
                    ? Effect.fail(gitFailure(cwd, "No git remote is configured."))
                    : Effect.succeed(remote),
                resolveDefaultBranchName: () => Effect.succeed(remoteDefault),
                resolveCommit: ({ cwd, revision }) =>
                  refs.includes(revision)
                    ? Effect.succeed({ commitSha: "abc123" })
                    : Effect.fail(gitFailure(cwd, "Needed a single revision")),
                // A repository here has its first local branch checked out unless detached.
                resolveBranchName: () =>
                  Effect.succeed(
                    detached === true
                      ? null
                      : (refs
                          .find((ref) => ref.startsWith("refs/heads/"))
                          ?.slice("refs/heads/".length) ?? null),
                  ),
              },
              saved,
            ),
          ),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef, startFromOrigin: true },
        ]);
      }),
    );
  });
  it.effect(
    "reports the child run's selection after a restart and the thread selection before launch",
    () =>
      Effect.gen(function* () {
        const runSelection = {
          instanceId: ProviderInstanceId.make("claudeAgent-personal"),
          model: "claude-opus-4-6",
          options: [
            { id: "effort", value: "max" },
            { id: "fastMode", value: true },
          ],
        } as const;
        const threadSelection = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        } as const;
        let hasRun = true;
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent-work"),
          model: "claude-sonnet-4-6",
          status: "running",
          result: null,
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection([task])
                  : ({
                      ...childProjection,
                      thread: { ...childProjection.thread, modelSelection: threadSelection },
                      runs: hasRun
                        ? [
                            {
                              id: RunId.make("run:mcp-restarted-child"),
                              ordinal: 1,
                              status: "running",
                              modelSelection: runSelection,
                            },
                          ]
                        : [],
                    } as unknown as OrchestrationV2ThreadProjection),
              ),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([]),
          adapterRegistryLayer([]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          for (const selection of [runSelection, threadSelection]) {
            const result = yield* service.taskStatus(scope, taskId);
            assert.equal(result.providerInstanceId, selection.instanceId);
            assert.equal(result.model, selection.model);
            assert.deepEqual(result.options, selection.options);
            hasRun = false;
          }
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect(
    "inherits delegated options, merges overrides, and resets on explicit clearing or a new target",
    () =>
      Effect.gen(function* () {
        const peerId = ProviderInstanceId.make("codex-subscription-2");
        const driver = ProviderDriverKind.make("codex");
        const inherited = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "serviceTier", value: "priority" },
          ],
        } as const;
        const override = [{ id: "reasoningEffort", value: "max" }] as const;
        const parentWithoutCatalog = { ...inherited, model: "other-model" };
        const cases = [
          {
            name: "partial override",
            target: { options: override },
            expected: { ...inherited, options: [...override, inherited.options[1]] },
          },
          {
            name: "clear with array",
            target: { options: [] },
            expected: { ...inherited, options: [] },
          },
          {
            name: "clear with object while the catalog is absent",
            parent: parentWithoutCatalog,
            target: { options: {} },
            expected: { ...parentWithoutCatalog, options: [] },
          },
          {
            name: "inherit while the catalog is absent",
            parent: parentWithoutCatalog,
            target: {},
            expected: parentWithoutCatalog,
          },
          {
            name: "same model by alias",
            target: { model: "GPT" },
            expected: { ...inherited, model: "GPT" },
          },
          {
            name: "same model as a parent on its alias",
            parent: { ...inherited, model: "gpt" },
            target: { model: inherited.model, options: override },
            expected: { ...inherited, options: [...override, inherited.options[1]] },
          },
          {
            // Auto picks its own model when a child starts, so a model the target names runs as named.
            name: "an Auto parent's model",
            parent: { ...inherited, autoAccount: true },
            target: { model: inherited.model },
            expected: inherited,
          },
          {
            // Auto would run the options saved for Auto in place of the given ones.
            name: "an Auto parent's model with options",
            parent: { ...inherited, autoAccount: true },
            target: { model: inherited.model, options: override },
            expected: { ...inherited, options: [...override, inherited.options[1]] },
          },
          {
            name: "change model",
            target: { model: "other-model" },
            expected: { instanceId: codexInstanceId, model: "other-model" },
          },
          {
            name: "change provider with override",
            target: { providerInstanceId: peerId, options: { reasoningEffort: "max" } },
            expected: { instanceId: peerId, model: inherited.model, options: override },
          },
          {
            name: "old Ultracode effort level",
            target: { model: "ultracode-model", options: { effort: "ultracode" } },
            expected: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [
                { id: "effort", value: "xhigh" },
                { id: "ultracode", value: true },
              ],
            },
          },
          {
            name: "effort override on an old Ultracode parent",
            parent: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [{ id: "effort", value: "ultracode" }],
            },
            // Listed as the model runs the old level, which it no longer offers by that name.
            inheritedOptions: [
              { id: "effort", value: "xhigh" },
              { id: "ultracode", value: true },
            ],
            target: { options: { effort: "high" } },
            expected: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [
                { id: "effort", value: "high" },
                { id: "ultracode", value: true },
              ],
            },
          },
          {
            name: "a parent's level the model no longer offers, and one saved twice",
            parent: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [
                { id: "effort", value: "max" },
                { id: "effort", value: "high" },
                { id: "effort", value: "xhigh" },
                { id: "ultracode", value: true },
              ],
            },
            inheritedOptions: [
              { id: "effort", value: "high" },
              { id: "ultracode", value: true },
            ],
            target: { model: "ultracode-model" },
            expected: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [
                { id: "effort", value: "high" },
                { id: "ultracode", value: true },
              ],
            },
          },
        ] as const;
        for (const testCase of cases) {
          const parent = "parent" in testCase ? testCase.parent : inherited;
          const commands: Array<unknown> = [];
          const task = {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            providerInstanceId: testCase.expected.instanceId,
            model: testCase.expected.model,
            status: "running",
            result: null,
          };
          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parentProjection(commands.length > 0 ? [task] : [], parent)
                    : childProjection,
                ),
              dispatch: (command) =>
                Effect.sync(() => {
                  commands.push(command);
                  return {
                    sequence: 1,
                    storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                  } as never;
                }),
            }),
            ServerSettings.layerTest(),
            providerRegistryLayer([
              {
                ...providerSnapshot({
                  instanceId: codexInstanceId,
                  driver,
                  model: inherited.model,
                }),
                models: [
                  ...[inherited.model, "other-model"].map((model) => ({
                    slug: model,
                    name: model,
                    isCustom: false,
                    capabilities: model === inherited.model ? delegationCodexCapabilities : null,
                    ...(model === inherited.model ? { aliases: ["gpt"] } : {}),
                  })),
                  {
                    slug: "ultracode-model",
                    name: "ultracode-model",
                    isCustom: false,
                    capabilities: {
                      optionDescriptors: [
                        {
                          id: "effort",
                          label: "Reasoning",
                          type: "select",
                          options: [
                            { id: "high", label: "High" },
                            { id: "xhigh", label: "Extra High" },
                          ],
                        },
                        { id: "ultracode", label: "Ultracode", type: "boolean" },
                      ],
                    },
                  },
                ],
              },
              providerSnapshot({
                instanceId: peerId,
                driver,
                model: inherited.model,
                modelCapabilities: delegationCodexCapabilities,
              }),
            ]),
            adapterRegistryLayer([codexInstanceId, peerId]),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(CommandRunner.CommandRunner)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const capabilities = yield* service.capabilities(scope);
            assert.deepEqual(
              capabilities.inheritedOptions,
              "inheritedOptions" in testCase ? testCase.inheritedOptions : parent.options,
            );
            yield* service.delegateTask(scope, {
              task: "Review the change.",
              target: yield* decodeTarget(testCase.target),
              mode: "async",
              clientRequestId: testCase.name,
            });
            assert.deepEqual(
              (commands[0] as { modelSelection: unknown }).modelSelection,
              testCase.expected,
              testCase.name,
            );
          }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
        }
      }),
  );

  it.effect.each([
    { name: "a catalog that omits effort", catalog: true },
    { name: "an absent option catalog", catalog: false },
  ])("rejects a named effort before dispatch with $name", ({ catalog }) =>
    Effect.gen(function* () {
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection([]) : childProjection),
          dispatch: () => Effect.die("an invalid target must not dispatch"),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          {
            ...providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
            }),
            models: [
              {
                slug: "gpt-5.4",
                name: "gpt-5.4",
                aliases: ["gpt"],
                isCustom: false,
                capabilities: catalog
                  ? { optionDescriptors: [{ id: "fastMode", label: "Fast", type: "boolean" }] }
                  : null,
              },
            ],
          },
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        for (const model of ["gpt-5.4", "GPT"]) {
          const error = yield* service
            .delegateTask(scope, {
              task: "Review the change.",
              target: yield* decodeTarget({ model, options: { reasoningEffort: "high" } }),
              mode: "async",
              clientRequestId: model,
            })
            .pipe(Effect.flip);
          assert.equal(error.code, "invalid_request", model);
          assert.include(error.message, "Unknown option reasoningEffort", model);
        }
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  // t3_thread_launch keeps a model selection as given, so a thread can hold a model alias, and an
  // option or a value its model lacks.
  it.effect.each(["gpt-5.4", "sol"] as const)(
    "accepts the inherited options it reports back as a delegate target, on a parent model stored as %s",
    (storedModel) =>
      Effect.gen(function* () {
        const inherited = {
          instanceId: codexInstanceId,
          model: storedModel,
          options: [
            { id: "reasoningEffort", value: "low" },
            { id: "fastMode", value: false },
            { id: "serviceTier", value: "priority" },
          ],
        } as const;
        const commands: Array<{ readonly modelSelection?: unknown }> = [];
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: codexInstanceId,
          model: inherited.model,
          status: "running",
          result: null,
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [], inherited)
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command as { readonly modelSelection?: unknown });
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            {
              ...providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
              }),
              models: [
                {
                  slug: "gpt-5.4",
                  name: "GPT-5.4",
                  aliases: ["sol"],
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "reasoningEffort",
                        label: "Reasoning",
                        type: "select",
                        options: [
                          { id: "low", label: "Low" },
                          { id: "high", label: "High" },
                        ],
                      },
                      {
                        id: "serviceTier",
                        label: "Service tier",
                        type: "select",
                        options: [{ id: "flex", label: "Flex" }],
                      },
                    ],
                  },
                },
              ],
            },
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const { inheritedOptions } = yield* service.capabilities(scope);
          yield* service.delegateTask(scope, {
            task: "Review the change.",
            target: yield* decodeTarget({ options: inheritedOptions }),
            mode: "async",
            clientRequestId: "reported",
          });
          // Options the agent names join the inherited ones the model still offers.
          yield* service.delegateTask(scope, {
            task: "Review the change.",
            target: yield* decodeTarget({ options: { reasoningEffort: "high" } }),
            mode: "async",
            clientRequestId: "named",
          });
          // A target that names only the parent's account still inherits its model and options.
          yield* service.delegateTask(scope, {
            task: "Review the change.",
            target: yield* decodeTarget({ providerInstanceId: codexInstanceId }),
            mode: "async",
            clientRequestId: "account",
          });
          assert.deepEqual(inheritedOptions, [inherited.options[0]]);
          assert.deepEqual(
            commands.map((command) => command.modelSelection),
            [
              { ...inherited, options: [inherited.options[0]] },
              { ...inherited, options: [{ id: "reasoningEffort", value: "high" }] },
              { ...inherited, options: [inherited.options[0]] },
            ],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect("starts a task on its role's model, keeping the Auto settings chose", () =>
    Effect.gen(function* () {
      const claudeInstanceId = ProviderInstanceId.make("claude_work");
      const staleInstanceId = ProviderInstanceId.make("claude_stale");
      const maxEffort = { id: "effort", value: "max" };
      const commands: Array<{ readonly modelSelection?: unknown; readonly review?: unknown }> = [];
      const task = {
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        providerInstanceId: codexInstanceId,
        model: "gpt-5.4",
        status: "running",
        result: null,
      };
      let staleRechecked = false;
      const providers = (): ReadonlyArray<ServerProvider> => [
        providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          model: "gpt-5.4",
          modelCapabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                options: [{ id: "max", label: "Max" }],
              },
            ],
          },
        }),
        {
          ...providerSnapshot({
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-opus",
          }),
          models: [
            {
              slug: "claude-opus",
              name: "claude-opus",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "effort",
                    label: "Effort",
                    type: "select",
                    options: [{ id: "max", label: "Max" }],
                  },
                ],
              },
            },
          ],
        },
        staleRechecked
          ? providerSnapshot({
              instanceId: staleInstanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-opus",
            })
          : {
              ...providerSnapshot({
                instanceId: staleInstanceId,
                driver: ProviderDriverKind.make("claudeAgent"),
                model: "claude-retired",
              }),
              installed: false,
              status: "error",
            },
      ];
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(commands.length > 0 ? [task] : [])
                : childProjection,
            ),
          dispatch: (command) =>
            command.type === "delegated_task.request" && command.task.endsWith("Round 4.")
              ? Effect.fail(
                  new Orchestrator.OrchestratorReviewRoundLimitError({
                    commandId: command.commandId,
                    threadId: parentThreadId,
                    part: 1,
                    rounds: 3,
                  }),
                )
              : Effect.sync(() => {
                  commands.push(command as { readonly modelSelection?: unknown });
                  return {
                    sequence: 1,
                    storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                  } as never;
                }),
        }),
        ServerSettings.layerTest({
          delegatedTaskModelSelections: {
            implementation: {
              instanceId: claudeInstanceId,
              model: "claude-opus",
              autoAccount: true,
            },
            // An account that is gone falls back to the parent's model, as does a model it dropped.
            review: { instanceId: ProviderInstanceId.make("claude_removed"), model: "claude-opus" },
            research: { instanceId: claudeInstanceId, model: "claude-retired" },
            // Its account read unusable with the model, and once rechecked offers it no more.
            design: { instanceId: staleInstanceId, model: "claude-retired" },
          },
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.sync(() => providers()),
          refreshInstance: (instanceId) =>
            Effect.sync(() => {
              if (instanceId === staleInstanceId) staleRechecked = true;
              return providers();
            }),
        }),
        adapterRegistryLayer([codexInstanceId, claudeInstanceId, staleInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const newPartReason = "Split the migration into its own change.";
        for (const [index, [role, target, newReviewPart]] of (
          [
            ["implementation", undefined, undefined],
            ["implementation", { model: "gpt-5.4" }, undefined],
            ["review", undefined, undefined],
            // A reviewer named by account runs there, though a setting picks it with Auto.
            [
              "review",
              { providerInstanceId: claudeInstanceId, model: "claude-opus" },
              newPartReason,
            ],
            // Given options run as named, on the role's model or the reviewer's account.
            ["implementation", { options: { effort: "max" } }, undefined],
            [
              "review",
              {
                providerInstanceId: claudeInstanceId,
                model: "claude-opus",
                options: { effort: "max" },
              },
              undefined,
            ],
            ["research", { options: { effort: "max" } }, undefined],
            ["design", undefined, undefined],
          ] as const
        ).entries()) {
          yield* service.delegateTask(scope, {
            task: "Do the work.",
            role,
            ...(target === undefined ? {} : { target: yield* decodeTarget(target) }),
            ...(newReviewPart === undefined ? {} : { newReviewPart }),
            mode: "async",
            clientRequestId: `${role}:${index}`,
          });
        }
        // The parent's model would take the option, but the role's model is the one asked for.
        const rejected = yield* service
          .delegateTask(scope, {
            task: "Do the work.",
            role: "implementation",
            target: yield* decodeTarget({ options: { effort: "turbo" } }),
            mode: "async",
            clientRequestId: "implementation:rejected",
          })
          .pipe(Effect.flip);
        assert.equal(rejected.code, "invalid_request");
        assert.deepEqual(
          commands.map((command) => command.modelSelection),
          [
            { instanceId: claudeInstanceId, model: "claude-opus", autoAccount: true },
            // A model the agent names wins over the role's.
            { instanceId: codexInstanceId, model: "gpt-5.4" },
            { instanceId: codexInstanceId, model: "gpt-5.4" },
            { instanceId: claudeInstanceId, model: "claude-opus" },
            { instanceId: claudeInstanceId, model: "claude-opus", options: [maxEffort] },
            { instanceId: claudeInstanceId, model: "claude-opus", options: [maxEffort] },
            { instanceId: codexInstanceId, model: "gpt-5.4", options: [maxEffort] },
            { instanceId: codexInstanceId, model: "gpt-5.4" },
          ],
        );
        // Only a review task asks its parent to count it.
        assert.deepEqual(
          commands.map((command) => command.review),
          [undefined, undefined, {}, { newPartReason }, undefined, {}, undefined, undefined],
        );
        const misplaced = yield* service
          .delegateTask(scope, {
            task: "Do the work.",
            role: "implementation",
            newReviewPart: newPartReason,
            mode: "async",
          })
          .pipe(Effect.flip);
        assert.equal(misplaced.code, "invalid_request");
        const refused = yield* service
          .delegateTask(scope, {
            task: "Round 4.",
            role: "review",
            mode: "async",
            clientRequestId: "review:round-4",
          })
          .pipe(Effect.flip);
        assert.equal(refused.code, "review_round_limit");
        assert.include(refused.message, "~/.agents/rules/review.md");
        assert.equal(commands.length, 8);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  // A Claude Auto thread reviewing on its own account while Codex is out of usage: Auto would pick
  // the child's provider, account and options again, so a child that names any of them runs as named.
  it.effect.each(["codex", "claudeAgent"] as const)(
    "runs a child as its target names, and on Auto only when asked, while Auto starts on %s",
    (active) =>
      Effect.gen(function* () {
        const claudeInstanceId = ProviderInstanceId.make("claude_work");
        const commands: Array<{ readonly modelSelection?: unknown }> = [];
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: claudeInstanceId,
          model: "claude-opus",
          status: "running",
          result: null,
        };
        const parentSelection = {
          instanceId: claudeInstanceId,
          model: "claude-opus",
          autoAccount: true,
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [], parentSelection)
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command as { readonly modelSelection?: unknown });
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [claudeInstanceId]: { driver: ProviderDriverKind.make("claudeAgent") },
              [codexInstanceId]: { driver: ProviderDriverKind.make("codex") },
            },
            autoModeProvider: ProviderDriverKind.make(active),
            autoModeModels: {
              [ProviderDriverKind.make("claudeAgent")]: { model: "claude-opus" },
              [ProviderDriverKind.make("codex")]: { model: "gpt-5.4" },
            },
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            providerSnapshot({
              instanceId: claudeInstanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-opus",
              modelCapabilities: {
                optionDescriptors: [
                  {
                    id: "effort",
                    label: "Effort",
                    type: "select",
                    options: [{ id: "high", label: "High" }],
                  },
                ],
              },
            }),
          ]),
          adapterRegistryLayer([codexInstanceId, claudeInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const settings = yield* ServerSettings.ServerSettingsService;
          const delegate = (
            clientRequestId: string,
            request: { readonly auto?: boolean; readonly target?: Record<string, unknown> },
          ) =>
            Effect.gen(function* () {
              return yield* service.delegateTask(scope, {
                task: "Review the diff.",
                role: "review",
                ...(request.auto === undefined ? {} : { auto: request.auto }),
                ...(request.target === undefined
                  ? {}
                  : { target: yield* decodeTarget(request.target).pipe(Effect.orDie) }),
                mode: "async",
                clientRequestId: `${active}:${clientRequestId}`,
              });
            });
          yield* delegate("inherit", {});
          yield* delegate("account", {
            target: { providerInstanceId: claudeInstanceId, model: "claude-opus" },
          });
          yield* delegate("options", { target: { options: { effort: "high" } } });
          yield* delegate("auto", { auto: true });
          yield* delegate("pinned", { auto: false });
          assert.deepEqual(
            commands.map((command) => command.modelSelection),
            [
              parentSelection,
              { instanceId: claudeInstanceId, model: "claude-opus" },
              {
                instanceId: claudeInstanceId,
                model: "claude-opus",
                options: [{ id: "effort", value: "high" }],
              },
              active === "codex"
                ? { instanceId: codexInstanceId, model: "gpt-5.4", autoAccount: true }
                : parentSelection,
              { instanceId: claudeInstanceId, model: "claude-opus" },
            ],
          );

          const both = yield* delegate("both", {
            auto: true,
            target: { providerInstanceId: claudeInstanceId },
          }).pipe(Effect.flip);
          assert.equal(both.code, "invalid_request");
          yield* settings.updateSettings({ autoModeProvider: null });
          const off = yield* delegate("off", { auto: true }).pipe(Effect.flip);
          assert.equal(off.code, "auto_mode_unavailable");
          assert.include(off.message, "Auto mode is off");
          assert.equal(commands.length, 5);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))));
      }),
  );

  it.effect(
    "previews a quota-aware reviewer under assignment isolation among Claude accounts and leaves the pick to dispatch",
    () =>
      Effect.gen(function* () {
        const claudeInstanceId = ProviderInstanceId.make("claude_work");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const codexDriver = ProviderDriverKind.make("codex");
        const commands: Array<{ readonly modelSelection?: unknown }> = [];
        const previewed: Array<{ readonly runtimeMode?: unknown; readonly codex: boolean }> = [];
        let ready = true;
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: claudeInstanceId,
          model: "claude-opus",
          status: "running",
          result: null,
        };
        const providers = [
          providerSnapshot({ instanceId: codexInstanceId, driver: codexDriver, model: "gpt-5.4" }),
          providerSnapshot({
            instanceId: claudeInstanceId,
            driver: claudeDriver,
            model: "claude-opus",
            modelCapabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  options: [{ id: "high", label: "High" }],
                },
              ],
            },
          }),
        ];
        const pick = { instanceId: claudeInstanceId, model: "claude-opus" };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [])
                  : childProjection,
              ),
            previewQuotaRoute: (request) =>
              Effect.sync(() => {
                previewed.push({
                  runtimeMode: request.runtimeMode,
                  codex: request.accepts(providers[0]!, {
                    instanceId: codexInstanceId,
                    model: "gpt-5.4",
                  }),
                });
                // As AutoQuotaRouting, a profile that lacks a required option is not a route.
                const offered = (request.requiredOptions ?? []).every(
                  (option) => option.id === "effort",
                );
                return ready && offered
                  ? {
                      kind: "ready" as const,
                      selection: {
                        ...pick,
                        ...(request.requiredOptions === undefined
                          ? {}
                          : { options: request.requiredOptions }),
                        autoAccount: true,
                        quotaAwareAuto: true,
                      },
                      driver: claudeDriver,
                      entitlement: null,
                      onCredits: false,
                    }
                  : { kind: "unknown" as const };
              }),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command as { readonly modelSelection?: unknown });
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [claudeInstanceId]: { driver: claudeDriver },
              [codexInstanceId]: { driver: codexDriver },
            },
            delegatedTaskModelSelections: {
              review: {
                instanceId: codexInstanceId,
                model: "gpt-5.4",
                autoAccount: true,
                quotaAwareAuto: true,
              },
            },
          }),
          providerRegistryLayer(providers),
          adapterRegistryLayer([codexInstanceId, claudeInstanceId]),
          Layer.mock(ReviewAssignmentRegistry.ReviewAssignmentRegistry)({
            isRegistered: () => Effect.succeed(true),
          }),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const review = (
            clientRequestId: string,
            options?: ReadonlyArray<{ readonly id: string; readonly value: string }>,
          ) =>
            service.delegateTask(scope, {
              task: "Review the diff.",
              role: "review",
              isolation: { type: "assignment", handle: "assignment-1" },
              ...(options === undefined ? {} : { target: { options } }),
              mode: "async",
              clientRequestId,
            });
          yield* review("restricted-ready");
          const effort = [{ id: "effort", value: "high" }];
          yield* review("restricted-effort", effort);
          // Dispatch picks the account in its admission permit, among Claude ones only.
          const standIn = { instanceId: codexInstanceId, model: "gpt-5.4", quotaAwareAuto: true };
          assert.deepEqual(
            commands.map((command) => command.modelSelection),
            [standIn, { ...standIn, options: effort }],
          );
          const badOption = yield* review("restricted-bad-option", [
            { id: "reasoningEffort", value: "xhigh" },
          ]).pipe(Effect.flip);
          assert.equal(badOption.code, "restricted_review_unsupported");
          assert.include(badOption.message, "that offers the requested options");
          ready = false;
          const refused = yield* review("restricted-unknown").pipe(Effect.flip);
          assert.equal(refused.code, "restricted_review_unsupported");
          assert.notInclude(refused.message, "requested options");
          assert.equal(commands.length, 2);
          assert.deepEqual(
            previewed.map((entry) => entry.runtimeMode),
            Array(previewed.length).fill("approval-required"),
          );
          assert.isFalse(previewed.some((entry) => entry.codex));
        }).pipe(
          Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))),
          Effect.provideService(HostProcess.Environment, { T3CODE_QUOTA_AWARE_AUTO: "canary" }),
        );
      }),
  );

  it.effect(
    "starts a role set to Auto where Auto mode starts, and on its saved model while Auto is off",
    () =>
      Effect.gen(function* () {
        const claudeInstanceId = ProviderInstanceId.make("claude_work");
        const commands: Array<{ readonly modelSelection?: unknown }> = [];
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
          status: "running",
          result: null,
        };
        const parentSelection = { instanceId: claudeInstanceId, model: "claude-opus" };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [], parentSelection)
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command as { readonly modelSelection?: unknown });
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [claudeInstanceId]: { driver: ProviderDriverKind.make("claudeAgent") },
              [codexInstanceId]: { driver: ProviderDriverKind.make("codex") },
            },
            autoModeProvider: ProviderDriverKind.make("codex"),
            autoModeModels: { [ProviderDriverKind.make("codex")]: { model: "gpt-5.4" } },
            // Saved while its account was signed in; the account is gone now.
            delegatedTaskModelSelections: {
              review: {
                instanceId: ProviderInstanceId.make("claude_removed"),
                model: "claude-opus",
                autoAccount: true,
              },
            },
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            providerSnapshot({
              instanceId: claudeInstanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-opus",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId, claudeInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const settings = yield* ServerSettings.ServerSettingsService;
          const delegate = (clientRequestId: string, auto?: boolean) =>
            service.delegateTask(scope, {
              task: "Review the diff.",
              role: "review",
              ...(auto === undefined ? {} : { auto }),
              mode: "async",
              clientRequestId,
            });
          yield* delegate("auto-on");
          // Not Auto: the saved model, whose account is gone, so the parent's.
          yield* delegate("pinned", false);
          yield* settings.updateSettings({ autoModeProvider: null });
          yield* delegate("auto-off");
          assert.deepEqual(
            commands.map((command) => command.modelSelection),
            [
              { instanceId: codexInstanceId, model: "gpt-5.4", autoAccount: true },
              parentSelection,
              parentSelection,
            ],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))));
      }),
  );

  it.effect.each([
    { parent: "has no Auto route", owner: false, quotaAware: false },
    { parent: "is on a later turn of a quota-aware Auto thread", owner: true, quotaAware: true },
  ])(
    "a review from a parent that $parent runs quota-aware Auto: $quotaAware",
    ({ owner, quotaAware }) =>
      Effect.gen(function* () {
        const commands: Array<{ readonly modelSelection?: ModelSelection }> = [];
        const parentSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
          status: "running",
          result: null,
        };
        const parent = (subagents: ReadonlyArray<unknown>) => {
          const projection = parentProjection(subagents, parentSelection);
          // Only the run that started the thread carries its route; later turns name its owner.
          return {
            ...projection,
            thread: {
              ...projection.thread,
              ...(owner ? { autoRouteOwnerRunId: RunId.make("run:mcp-parent:first") } : {}),
            },
          } as OrchestrationV2ThreadProjection;
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parent(commands.length > 0 ? [task] : [])
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command as { readonly modelSelection?: ModelSelection });
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            providerInstances: { [codexInstanceId]: { driver: ProviderDriverKind.make("codex") } },
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* service.delegateTask(scope, {
            task: "Review the diff.",
            role: "review",
            mode: "async",
            clientRequestId: "later-turn-review",
          });
          assert.strictEqual(commands[0]?.modelSelection?.quotaAwareAuto === true, quotaAware);
        }).pipe(
          Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))),
          Effect.provideService(HostProcess.Environment, { T3CODE_QUOTA_AWARE_AUTO: "canary" }),
        );
      }),
  );

  it.effect(
    "applies capabilityTier, minTier, excludeVendorFamily, graceful degradation, and concrete target bypass in delegateTask",
    () =>
      Effect.gen(function* () {
        const claudeInstanceId = ProviderInstanceId.make("claude_work");
        const commands: Array<{
          readonly modelSelection?: unknown;
          readonly degradedReason?: unknown;
          readonly routingConstraints?: unknown;
        }> = [];
        const claudeModels: ServerProvider["models"] = [
          {
            slug: "claude-opus-5-5",
            name: "Claude Opus 5.5",
            aliases: ["primary"],
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "ultra", label: "Ultra" },
                  ],
                },
              ],
            },
          },
          {
            slug: "claude-sonnet-5-5",
            name: "Claude Sonnet 5.5",
            isDefault: true,
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            },
          },
        ];
        const codexModels: ServerProvider["models"] = [
          {
            slug: "gpt-6.2-astra",
            name: "GPT 6.2 Astra",
            aliases: ["primary"],
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "XHigh" },
                  ],
                },
              ],
            },
          },
          {
            slug: "gpt-6.2-sol",
            name: "GPT 6.2 Sol",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            },
          },
        ];
        let codexLimited = false;
        const providers = (): ReadonlyArray<ServerProvider> => [
          {
            ...providerSnapshot({
              instanceId: claudeInstanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-opus-5-5",
            }),
            models: claudeModels,
          },
          {
            ...providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-6.2-astra",
            }),
            models: codexModels,
            ...(codexLimited
              ? {
                  usageLimits: {
                    checkedAt: "2026-11-28T00:00:00.000Z",
                    usageAllowed: false,
                    windows: [],
                  },
                }
              : {}),
          },
        ];
        const dispatchedTasks: Array<{
          readonly id: typeof taskId;
          readonly threadId: typeof parentThreadId;
          readonly origin: "app_owned";
          readonly childThreadId: typeof childThreadId;
          readonly providerInstanceId: ProviderInstanceId;
          readonly model: string;
          readonly degradedReason?: "no-dissimilar-provider-available";
          readonly status: "running";
          readonly result: null;
        }> = [];
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(dispatchedTasks.slice(-1))
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                const payload = command as {
                  readonly modelSelection: ModelSelection;
                  readonly degradedReason?: "no-dissimilar-provider-available";
                };
                commands.push(payload);
                const taskRecord = {
                  id: taskId,
                  threadId: parentThreadId,
                  origin: "app_owned" as const,
                  childThreadId,
                  providerInstanceId: payload.modelSelection.instanceId,
                  model: payload.modelSelection.model,
                  ...(payload.degradedReason === undefined
                    ? {}
                    : { degradedReason: payload.degradedReason }),
                  status: "running" as const,
                  result: null,
                };
                dispatchedTasks.push(taskRecord);
                return {
                  sequence: commands.length,
                  storedEvents: [{ event: { type: "subagent.updated", payload: taskRecord } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [claudeInstanceId]: { driver: ProviderDriverKind.make("claudeAgent") },
              [codexInstanceId]: { driver: ProviderDriverKind.make("codex") },
            },
            providerInstanceFailoverOrder: [claudeInstanceId, codexInstanceId],
            autoModeProvider: ProviderDriverKind.make("claudeAgent"),
            autoModeModels: {
              [ProviderDriverKind.make("claudeAgent")]: {
                model: "claude-opus-5-5",
                options: [{ id: "effort", value: "high" }],
              },
              [ProviderDriverKind.make("codex")]: {
                model: "gpt-6.2-astra",
                options: [{ id: "reasoningEffort", value: "high" }],
              },
            },
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => providers()),
          }),
          adapterRegistryLayer([claudeInstanceId, codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;

          const fastRes = yield* service.delegateTask(scope, {
            task: "Investigate why this concurrency race condition happens.",
            auto: true,
            routing: { capabilityTier: "fast" },
            mode: "async",
            clientRequestId: "routing-fast",
          });
          assert.equal(fastRes.providerInstanceId, claudeInstanceId);
          assert.equal(fastRes.model, "claude-sonnet-5-5");
          assert.equal(fastRes.degradedReason, undefined);

          const flooredRes = yield* service.delegateTask(scope, {
            task: "git status",
            auto: true,
            routing: { capabilityTier: "fast", minTier: "deep" },
            mode: "async",
            clientRequestId: "routing-min-tier",
          });
          assert.equal(flooredRes.model, "claude-opus-5-5");

          const dissimilarRes = yield* service.delegateTask(scope, {
            task: "Review the authentication change.",
            auto: true,
            routing: { capabilityTier: "frontier", excludeVendorFamily: "anthropic" },
            mode: "async",
            clientRequestId: "routing-dissimilar",
          });
          assert.equal(dissimilarRes.providerInstanceId, codexInstanceId);
          assert.equal(dissimilarRes.model, "gpt-6.2-astra");
          assert.equal(dissimilarRes.degradedReason, undefined);

          codexLimited = true;
          const degradedRes = yield* service.delegateTask(scope, {
            task: "Review the authentication change.",
            auto: true,
            routing: { capabilityTier: "deep", excludeVendorFamily: "anthropic" },
            mode: "async",
            clientRequestId: "routing-degraded",
          });
          assert.equal(degradedRes.providerInstanceId, claudeInstanceId);
          assert.equal(degradedRes.model, "claude-opus-5-5");
          assert.equal(degradedRes.degradedReason, "no-dissimilar-provider-available");

          const pinnedRes = yield* service.delegateTask(scope, {
            task: "git status",
            target: yield* decodeTarget({
              providerInstanceId: claudeInstanceId,
              model: "claude-opus-5-5",
            }),
            routing: { capabilityTier: "fast", excludeVendorFamily: "anthropic" },
            mode: "async",
            clientRequestId: "routing-pinned",
          });
          assert.equal(pinnedRes.providerInstanceId, claudeInstanceId);
          assert.equal(pinnedRes.model, "claude-opus-5-5");
          assert.equal(pinnedRes.degradedReason, undefined);
          assert.deepEqual(commands[4]?.modelSelection, {
            instanceId: claudeInstanceId,
            model: "claude-opus-5-5",
          });
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))));
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const routing = { excludeVendorFamily: "anthropic" };
          yield* service.delegateTask(scope, {
            task: "Review the authentication change.",
            auto: true,
            routing,
            mode: "async",
            clientRequestId: "routing-quota-aware",
          });
          const quotaAware = commands.at(-1);
          assert.strictEqual(
            (quotaAware?.modelSelection as ModelSelection | undefined)?.quotaAwareAuto,
            true,
          );
          assert.deepEqual(quotaAware?.routingConstraints, routing);
        }).pipe(
          Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))),
          Effect.provideService(HostProcess.Environment, { T3CODE_QUOTA_AWARE_AUTO: "canary" }),
        );
      }),
  );

  it.effect(
    "AB#7422: a review keeps explicit and configured role targets, and a review subagent cannot delegate another review",
    () =>
      Effect.gen(function* () {
        const antigravityId = ProviderInstanceId.make("antigravity_neon");
        const claudeId = ProviderInstanceId.make("claude_opus");
        const codexId = ProviderInstanceId.make("codex_astra");
        const customId = ProviderInstanceId.make("custom_fourth");
        const makeModel = (
          slug: string,
          name: string,
          options: ReadonlyArray<{ id: string; label: string; values: ReadonlyArray<string> }> = [],
        ): ServerProvider["models"][number] => ({
          slug,
          name,
          aliases: [],
          isCustom: false,
          isDefault: true,
          capabilities:
            options.length === 0
              ? null
              : {
                  optionDescriptors: options.map((opt) => ({
                    id: opt.id,
                    label: opt.label,
                    type: "select" as const,
                    options: opt.values.map((v) => ({ id: v, label: v })),
                  })),
                },
        });
        const activeParentSelection: ModelSelection = {
          instanceId: antigravityId,
          model: "gemini-4-neon",
          autoAccount: true,
        };
        let roleReviewSelection: ModelSelection | undefined = undefined;
        let callerIsReviewSubagent = false;

        const buildProviders = (): ReadonlyArray<ServerProvider> => {
          const available = {
            checkedAt: "2026-11-30T00:00:00.000Z",
            usageAllowed: true,
            windows: [
              {
                id: "weekly",
                kind: "weekly" as const,
                label: "Weekly",
                usedPercent: 10,
                resetsAt: "2026-12-07T00:00:00.000Z",
              },
            ],
          };
          return [
            {
              ...providerSnapshot({
                instanceId: antigravityId,
                driver: ProviderDriverKind.make("antigravity"),
                model: "gemini-4-neon",
              }),
              models: [
                makeModel("gemini-4-neon", "Gemini 4 Neon", [
                  { id: "effort", label: "Effort", values: ["medium", "high"] },
                ]),
              ],
              auth: { status: "authenticated", funding: "included" },
              usageLimits: available,
            },
            {
              ...providerSnapshot({
                instanceId: claudeId,
                driver: ProviderDriverKind.make("claudeAgent"),
                model: "claude-opus-4-6",
              }),
              models: [
                makeModel("claude-opus-4-6", "Claude Opus 4.6", [
                  { id: "effort", label: "Effort", values: ["medium", "high", "max"] },
                ]),
              ],
              auth: { status: "authenticated", funding: "included" },
              usageLimits: available,
            },
            {
              ...providerSnapshot({
                instanceId: codexId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
              models: [
                makeModel("gpt-5.4", "GPT-5.4", [
                  {
                    id: "reasoningEffort",
                    label: "Reasoning",
                    values: ["medium", "high", "xhigh"],
                  },
                ]),
              ],
              auth: { status: "authenticated", funding: "included" },
              usageLimits: available,
            },
            {
              ...providerSnapshot({
                instanceId: customId,
                driver: ProviderDriverKind.make("cursor"),
                model: "cursor-basic-1",
              }),
              // Limited-capability 4th driver: no effort/reasoning options, still eligible for general review.
              models: [makeModel("cursor-basic-1", "Cursor Basic 1")],
              auth: { status: "authenticated", funding: "included" },
              usageLimits: available,
            },
          ];
        };

        const commands: Array<{ readonly modelSelection: ModelSelection }> = [];
        const dispatchedTasks: Array<{
          readonly id: typeof taskId;
          readonly threadId: typeof parentThreadId;
          readonly origin: "app_owned";
          readonly childThreadId: typeof childThreadId;
          readonly providerInstanceId: ProviderInstanceId;
          readonly model: string;
          readonly role: "review";
          readonly status: "running";
          readonly result: null;
        }> = [];
        const grandparentThreadId = ThreadId.make("thread-grandparent-review");
        const shared = Layer.mergeAll(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => buildProviders()),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [antigravityId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
              [claudeId]: { driver: ProviderDriverKind.make("claudeAgent") },
              [codexId]: { driver: ProviderDriverKind.make("codex") },
              [customId]: { driver: ProviderDriverKind.make("cursor"), enabled: true },
            },
            providerInstanceFailoverOrder: [antigravityId, claudeId, codexId, customId],
            defaultModelSelection: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              quotaAwareAuto: true,
            },
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
          }),
        );
        const settingsLayer = Layer.mock(ServerSettings.ServerSettingsService)({
          subscribeChanges: Effect.succeed(Stream.empty),
          getSettings: Effect.sync(() => ({
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [antigravityId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
              [claudeId]: { driver: ProviderDriverKind.make("claudeAgent") },
              [codexId]: { driver: ProviderDriverKind.make("codex") },
              [customId]: { driver: ProviderDriverKind.make("cursor"), enabled: true },
            },
            providerInstanceFailoverOrder: [antigravityId, claudeId, codexId, customId],
            defaultModelSelection: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              quotaAwareAuto: true,
            },
            delegatedTaskModelSelections:
              roleReviewSelection === undefined ? {} : { review: roleReviewSelection },
          })),
        });
        const dependencies = Layer.mergeAll(
          shared,
          settingsLayer,
          AccountRouting.layer.pipe(
            Layer.provide(
              Layer.mergeAll(shared, settingsLayer, Layer.mock(ProviderMcp.ProviderMcp)({})),
            ),
          ),
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.sync(() => {
                if (threadId === grandparentThreadId) {
                  return parentProjection([
                    {
                      id: taskId,
                      threadId: grandparentThreadId,
                      origin: "app_owned" as const,
                      childThreadId: parentThreadId,
                      providerInstanceId: claudeId,
                      model: "claude-opus-4-6",
                      status: "running" as const,
                      result: null,
                    },
                  ]);
                }
                if (threadId === parentThreadId) {
                  const baseProj = parentProjection(dispatchedTasks.slice(-1));
                  return {
                    ...baseProj,
                    thread: {
                      ...baseProj.thread,
                      providerInstanceId: activeParentSelection.instanceId,
                      modelSelection: activeParentSelection,
                      ...(callerIsReviewSubagent ? { tags: ["review"] } : {}),
                      lineage: callerIsReviewSubagent
                        ? {
                            parentThreadId: grandparentThreadId,
                            relationshipToParent: "subagent" as const,
                            rootThreadId: grandparentThreadId,
                          }
                        : baseProj.thread.lineage,
                    },
                  };
                }
                return childProjection;
              }),
            dispatch: (command) =>
              Effect.sync(() => {
                const payload = command as { readonly modelSelection: ModelSelection };
                commands.push(payload);
                const taskRecord = {
                  id: taskId,
                  threadId: parentThreadId,
                  origin: "app_owned" as const,
                  childThreadId,
                  providerInstanceId: payload.modelSelection.instanceId,
                  model: payload.modelSelection.model,
                  role: "review" as const,
                  status: "running" as const,
                  result: null,
                };
                dispatchedTasks.push(taskRecord);
                return {
                  sequence: commands.length,
                  storedEvents: [{ event: { type: "subagent.updated", payload: taskRecord } }],
                } as never;
              }),
          }),
          adapterRegistryLayer([antigravityId, claudeId, codexId, customId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;

          // 1. An explicit reviewer target is binding.
          const explicitReview = yield* service.delegateTask(scope, {
            task: "Review explicitly on Neon.",
            role: "review",
            target: yield* decodeTarget({
              providerInstanceId: antigravityId,
              model: "gemini-4-neon",
            }),
            mode: "async",
            clientRequestId: "ab7422-explicit-target",
          });
          assert.equal(explicitReview.providerInstanceId, antigravityId);

          // 2. A configured role target is binding.
          roleReviewSelection = {
            instanceId: antigravityId,
            model: "gemini-4-neon",
          };
          const configuredRoleReview = yield* service.delegateTask(scope, {
            task: "Review using configured role target.",
            role: "review",
            mode: "async",
            clientRequestId: "ab7422-configured-role",
          });
          assert.equal(configuredRoleReview.providerInstanceId, antigravityId);
          roleReviewSelection = undefined;

          // 3. A review subagent cannot delegate another review.
          callerIsReviewSubagent = true;
          const recursiveError = yield* service
            .delegateTask(scope, {
              task: "Review the review.",
              role: "review",
              mode: "async",
              clientRequestId: "ab7422-recursive-review",
            })
            .pipe(Effect.flip);
          assert.equal(recursiveError.code, "invalid_request");
          assert.include(recursiveError.message, "recursively delegate another review");
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))));
      }),
  );

  it.effect(
    "routes delegates off an interactive parent's allowBackground: false account and refuses if no background-allowed account exists",
    () =>
      Effect.gen(function* () {
        const reservedId = ProviderInstanceId.make("claude_reserved");
        const allowedId = ProviderInstanceId.make("claude_background");
        const commands: Array<{ readonly modelSelection?: unknown }> = [];
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: allowedId,
          model: "claude-opus",
          status: "running",
          result: null,
        };
        const parentSelection = { instanceId: reservedId, model: "claude-opus" };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [], parentSelection)
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command as { readonly modelSelection?: unknown });
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [reservedId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                allowBackground: false,
              },
              [allowedId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
              },
            },
            providerInstanceFailoverOrder: [reservedId, allowedId],
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: reservedId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-opus",
            }),
            providerSnapshot({
              instanceId: allowedId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-opus",
            }),
          ]),
          adapterRegistryLayer([reservedId, allowedId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const settings = yield* ServerSettings.ServerSettingsService;

          // Interactive parent on reservedId omits target -> routed onto allowedId.
          yield* service.delegateTask(scope, {
            task: "Check implementation.",
            role: "implementation",
            mode: "async",
            clientRequestId: "firewall:reroute",
          });
          assert.deepEqual(
            commands.map((command) => command.modelSelection),
            [{ instanceId: allowedId, model: "claude-opus" }],
          );

          // Explicit target naming the reserved account is refused.
          const explicitRefused = yield* service
            .delegateTask(scope, {
              task: "Check implementation.",
              role: "implementation",
              target: yield* decodeTarget({
                providerInstanceId: reservedId,
                model: "claude-opus",
              }),
              mode: "async",
              clientRequestId: "firewall:explicit",
            })
            .pipe(Effect.flip);
          assert.equal(explicitRefused.code, "provider_unavailable");
          assert.include(explicitRefused.message, "interactive chats only");

          // With the only background account disabled, inherited delegation fails rather than touching reservedId.
          yield* settings.updateSettings({
            providerInstances: {
              [reservedId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                allowBackground: false,
              },
              [allowedId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: false,
              },
            },
          });
          const noBackground = yield* service
            .delegateTask(scope, {
              task: "Check implementation.",
              role: "implementation",
              mode: "async",
              clientRequestId: "firewall:none",
            })
            .pipe(Effect.flip);
          assert.equal(noBackground.code, "provider_unavailable");
          assert.equal(commands.length, 1);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))));
      }),
  );

  it.effect("creates a thread in Auto mode on auto:true, and none while Auto is off", () =>
    Effect.gen(function* () {
      const claudeInstanceId = ProviderInstanceId.make("claude_work");
      const created: Array<ModelSelection> = [];
      let routeReady = true;
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          previewQuotaRoute: () =>
            Effect.succeed(
              routeReady
                ? {
                    kind: "ready" as const,
                    selection: { instanceId: claudeInstanceId, model: "claude-opus" },
                    driver: ProviderDriverKind.make("claudeAgent"),
                    entitlement: null,
                    onCredits: false,
                  }
                : { kind: "unknown" as const },
            ),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection([])
                : ({
                    ...childProjection,
                    thread: { ...childProjection.thread, modelSelection: created.at(-1) },
                  } as unknown as OrchestrationV2ThreadProjection),
            ),
          dispatch: (command) =>
            Effect.sync(() => {
              if (command.type === "thread.create") created.push(command.modelSelection);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
        ServerSettings.layerTest({
          providerInstances: {
            [claudeInstanceId]: { driver: ProviderDriverKind.make("claudeAgent") },
          },
          autoModeProvider: ProviderDriverKind.make("claudeAgent"),
          autoModeModels: { [ProviderDriverKind.make("claudeAgent")]: { model: "claude-opus" } },
        }),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-opus",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId, claudeInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const settings = yield* ServerSettings.ServerSettingsService;
        const result = yield* service.createThreads(scope, {
          threads: [{ title: "Auto" }, { title: "Auto", auto: true }],
          clientRequestId: "auto",
        });
        assert.deepEqual(created, [
          { instanceId: codexInstanceId, model: "gpt-5.4" },
          { instanceId: claudeInstanceId, model: "claude-opus", autoAccount: true },
        ]);
        assert.equal(result.threads[1]?.providerInstanceId, claudeInstanceId);

        const both = yield* service
          .createThreads(scope, {
            threads: [{ auto: true, target: { model: "gpt-5.4" } }],
            clientRequestId: "both",
          })
          .pipe(Effect.flip);
        assert.equal(both.code, "invalid_request");

        yield* settings.updateSettings({ autoModeProvider: null });
        const off = yield* service
          .createThreads(scope, { threads: [{ auto: true }], clientRequestId: "off" })
          .pipe(Effect.flip);
        assert.equal(off.code, "auto_mode_unavailable");
        assert.include(off.message, "Auto mode is off");
        assert.equal(created.length, 2);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))));
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateSettings({ autoModeProvider: null });
        const options = [{ id: "reasoningEffort", value: "xhigh" }];
        yield* service.createThreads(scope, {
          threads: [{ title: "Quota-aware Auto", auto: true, target: { options } }],
          clientRequestId: "fresh-canary",
        });
        assert.strictEqual(created.at(-1)?.quotaAwareAuto, true);
        assert.deepEqual(created.at(-1)?.options, options);
        routeReady = false;
        const count = created.length;
        const unroutable = yield* service
          .createThreads(scope, { threads: [{ auto: true }], clientRequestId: "no-route" })
          .pipe(Effect.flip);
        assert.equal(unroutable.code, "auto_mode_unavailable");
        assert.include(unroutable.message, "The thread was not created.");
        assert.equal(created.length, count);
      }).pipe(
        Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))),
        Effect.provideService(HostProcess.Environment, { T3CODE_QUOTA_AWARE_AUTO: "canary" }),
      );
    }),
  );

  it.effect("keeps a quota-aware role at a linked destination for the quota router", () =>
    Effect.gen(function* () {
      const codexDriver = ProviderDriverKind.make("codex");
      const review = {
        instanceId: ProviderInstanceId.make("codex_placeholder"),
        model: "gpt-5.4",
        autoAccount: true,
        quotaAwareAuto: true,
      };
      const resolve = (input: {
        readonly quotaAware: boolean;
        readonly auto?: false;
        readonly explicitOptions?: ReadonlyArray<{ readonly id: string; readonly value: string }>;
        readonly configured?: ModelSelection;
      }) =>
        OrchestratorMcpService.resolveLinkedDelegatedTaskModel({
          role: "review",
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: { [codexInstanceId]: { driver: codexDriver } },
            autoModeProvider: codexDriver,
            delegatedTaskModelSelections: { review: input.configured ?? review },
          },
          projectId,
          providers: [
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: codexDriver,
              model: "gpt-5.4",
            }),
          ],
          adapterIds: [codexInstanceId],
          quotaAware: input.quotaAware,
          ...(input.auto === undefined ? {} : { auto: input.auto }),
          ...(input.explicitOptions === undefined
            ? {}
            : { explicitOptions: input.explicitOptions }),
        });
      const options = [{ id: "reasoningEffort", value: "xhigh" }];
      assert.deepEqual(yield* resolve({ quotaAware: true }), review);
      assert.deepEqual(yield* resolve({ quotaAware: true, explicitOptions: options }), {
        ...review,
        options,
      });
      assert.isUndefined(yield* resolve({ quotaAware: true, auto: false }));
      assert.isUndefined(yield* resolve({ quotaAware: false }));
      // A role saved before quota-aware Auto rides it once the rollout is on, as delegate_task does.
      const older = { instanceId: codexInstanceId, model: "gpt-5.4", autoAccount: true };
      assert.isTrue(
        (yield* resolve({ quotaAware: true, configured: older }))?.quotaAwareAuto === true,
      );
      assert.notStrictEqual(
        (yield* resolve({ quotaAware: false, configured: older }))?.quotaAwareAuto,
        true,
      );
    }),
  );

  it.effect("launches a linked Auto profile only while its accepted allowance still holds", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:linked-launch");
      const codexDriver = ProviderDriverKind.make("codex");
      const profile = { instanceId: codexInstanceId, model: "gpt-5.4", quotaAwareAuto: true };
      const receipt = { entitlement: "verified-workspace", onCredits: false } as const;
      const launcher = ThreadId.make("thread:linked-launcher");
      const requesters: Array<ThreadId | undefined> = [];
      const launch = (proof: string, launchedThread: ThreadId | null = threadId) =>
        OrchestratorMcpService.requireAccountWithRoom(
          {
            selection: { ...profile, quotaBinding: { driver: codexDriver, proof } },
            projectId,
            requesterThreadId: launcher,
            ...(launchedThread === null ? {} : { threadId: launchedThread }),
          },
          Option.none(),
          (request) =>
            Effect.sync(() => requesters.push(request.requesterThreadId)).pipe(
              Effect.as({
                kind: "ready" as const,
                selection: profile,
                driver: codexDriver,
                ...receipt,
              }),
            ),
        );
      const proof = linkedQuotaProof(projectId, threadId, receipt);
      yield* launch(proof);
      const otherPayer = linkedQuotaProof(projectId, threadId, {
        entitlement: "previous-workspace",
        onCredits: false,
      });
      for (const refused of [launch(otherPayer), launch(proof, null)]) {
        const error = yield* refused.pipe(Effect.flip);
        assert.strictEqual(error.code, "auto_mode_unavailable");
        assert.include(error.message, "The thread was not created.");
      }
      // The launched thread routes as itself; only a launch with no thread of its own asks as the launcher.
      assert.deepEqual(requesters, [threadId, threadId, launcher]);
    }),
  );

  describe("resolveRuntimeMode", () => {
    const muse = {
      modelSelection: { instanceId: ProviderInstanceId.make("muse"), model: "muse-model" },
      supportedRuntimeModes: ["approval-required", "full-access"] as const,
    };

    it.effect("refuses an explicit mode the target provider does not offer", () =>
      Effect.gen(function* () {
        const error = yield* resolveRuntimeMode("full-access", "auto-accept-edits", muse).pipe(
          Effect.flip,
        );
        assert.equal(error.code, "invalid_request");
        assert.include(error.message, "approval-required, full-access");
      }),
    );

    it.effect("steps an inherited mode down to the broadest one the provider offers", () =>
      Effect.gen(function* () {
        assert.equal(yield* resolveRuntimeMode("full-access", "inherit", muse), "full-access");
        assert.equal(yield* resolveRuntimeMode("auto", undefined, muse), "approval-required");
      }),
    );
  });
});

describe("OrchestratorMcpService thread lookup", () => {
  const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
  const launched = liveThreadShell(ThreadId.make(`mcp:${bareId}`));
  const deletedLaunched = { ...launched, deletedAt: DateTime.makeUnsafe("2026-10-05T00:00:00Z") };
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:thread-lookup"),
    requestNamespace: "client:thread-lookup",
    thread: undefined,
    client: { sessionId: "thread-lookup", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };
  const service = (
    shells: ReadonlyArray<OrchestrationV2ThreadShell>,
    sent: Ref.Ref<number>,
    overrides: Partial<ThreadManagementService.ThreadManagementService["Service"]> = {},
  ) =>
    layerOrchestratorService.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) =>
              Effect.succeed(shells.find((shell) => shell.id === threadId) ?? null),
            sendToThread: () => Ref.update(sent, (count) => count + 1).pipe(Effect.as({} as never)),
            ...overrides,
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ),
      ),
    );
  const failuresFor = (shells: ReadonlyArray<OrchestrationV2ThreadShell>) =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      return yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const read = yield* mcp.readThread(client, { threadId: bareId }).pipe(Effect.flip);
        const send = yield* mcp
          .sendToThread(client, { threadId: bareId, message: "hello" })
          .pipe(Effect.flip);
        const wait = yield* mcp.waitForThread(client, { threadId: bareId }).pipe(Effect.flip);
        return { read, send, wait, sends: yield* Ref.get(sent) };
      }).pipe(Effect.provide(service(shells, sent)));
    });

  it.effect("points a bare uuid at the mcp: thread it belongs to", () =>
    Effect.gen(function* () {
      const { read, send, wait, sends } = yield* failuresFor([launched]);
      for (const error of [read, send, wait]) {
        assert.equal(error.code, "thread_not_found");
        assert.include(error.message, `mcp:${bareId}`);
      }
      assert.equal(sends, 0);
    }),
  );

  it.effect("refuses a send Auto has no route for as auto_mode_unavailable", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      const error = yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* mcp
          .sendToThread(client, { threadId: launched.id, message: "hello" })
          .pipe(Effect.flip);
      }).pipe(
        Effect.provide(
          service([launched], sent, {
            getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(launched)),
            sendToThread: (command) =>
              Effect.fail(
                new Orchestrator.OrchestratorAutoRouteUnavailableError({
                  commandId: command.commandId,
                  detail: "No eligible route.",
                }),
              ),
          }),
        ),
      );
      assert.deepEqual(
        [error.code, error.message],
        ["auto_mode_unavailable", "No eligible route."],
      );
    }),
  );

  it.effect("keeps the plain message for an id that matches nothing", () =>
    Effect.gen(function* () {
      const { read, send, wait } = yield* failuresFor([]);
      assert.equal(read.code, "thread_not_found");
      assert.equal(read.message, `Thread ${bareId} was not found.`);
      assert.equal(send.code, "thread_not_found");
      assert.equal(send.message, `Thread ${bareId} was not found.`);
      assert.equal(wait.code, "thread_not_found");
      assert.equal(wait.message, send.message);
    }),
  );

  it.effect("does not name an mcp: thread that was deleted", () =>
    Effect.gen(function* () {
      const { read, send, wait } = yield* failuresFor([deletedLaunched]);
      assert.equal(read.message, `Thread ${bareId} was not found.`);
      assert.equal(send.message, `Thread ${bareId} was not found.`);
      assert.equal(wait.message, send.message);
    }),
  );

  it.effect("refuses waiting without orchestration capability before reading the target", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      return yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* mcp
          .waitForThread({ ...client, capabilities: new Set() }, { threadId: bareId })
          .pipe(Effect.flip);
        assert.equal(error.code, "capability_denied");
      }).pipe(
        Effect.provide(
          service([], sent, {
            getThreadShell: () => Effect.die("Unauthorized target access"),
          }),
        ),
      );
    }),
  );

  it.effect("waits on the caller's own thread without a separate shell lookup", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      return yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* mcp.waitForThread(
          {
            ...client,
            thread: {
              threadId: launched.id,
              providerSessionId: "provider-session:wait-self",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
          },
          { threadId: launched.id },
        );
        assert.deepEqual(result, {
          threadId: launched.id,
          runId: null,
          status: "idle",
          timedOut: false,
        });
      }).pipe(
        Effect.provide(
          service([], sent, {
            getThreadShell: () => Effect.die("Unexpected shell lookup for the caller"),
            getThreadRecords: () => Effect.succeed(idleThreadProjection(launched)),
            waitForThread: () =>
              Effect.succeed({ threadId: launched.id, run: null, timedOut: false }),
          }),
        ),
      );
    }),
  );

  it.effect("starts a demand of its own for work a client outside any thread sends", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      const inputs: Array<ThreadManagementService.ThreadManagementSendInput> = [];
      const forwardedDemand = originalDemandId("message", "thread:laptop", "message:laptop");
      const send = (scope: McpInvocationScope, clientRequestId: string) =>
        Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* mcp.sendToThread(scope, {
            threadId: launched.id,
            message: "hello",
            clientRequestId,
          });
        }).pipe(
          Effect.provide(
            service([launched], sent, {
              getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(launched)),
              sendToThread: (input) =>
                Effect.sync(() => {
                  inputs.push(input);
                  return {
                    run: { id: RunId.make("run:client-send"), status: "running" },
                    delivery: "started",
                  } as never;
                }),
            }),
          ),
        );
      const own = yield* send(client, "send-own");
      yield* send(
        { ...client, client: { ...client.client!, linked: true, demandId: forwardedDemand } },
        "send-linked",
      );
      assert.deepEqual(
        inputs.map((input) => input.demandId),
        [originalDemandId("thread-send", launched.id, own.messageId), forwardedDemand],
      );
    }),
  );
});

describe("OrchestratorMcpService thread list", () => {
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:thread-list"),
    requestNamespace: "client:thread-list",
    thread: undefined,
    client: { sessionId: "thread-list", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };
  const shell = (id: string, projectId: string, snoozed: boolean) => ({
    ...liveThreadShell(ThreadId.make(id)),
    projectId: ProjectId.make(projectId),
    status: "completed" as const,
    snoozedUntil: snoozed ? DateTime.makeUnsafe("2099-01-01T00:00:00Z") : null,
  });
  const launcher = { threadId: ThreadId.make("thread:a-launcher") };
  const shells = [
    { ...shell("thread:a-snoozed", "project:a", true), launchedFrom: launcher },
    shell("thread:a-awake", "project:a", false),
    shell("thread:b-snoozed", "project:b", true),
  ];
  const service = layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          listProjectThreads: (input) =>
            Effect.succeed(
              shells.filter(
                (thread) => input.projectId === undefined || thread.projectId === input.projectId,
              ),
            ),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      ),
    ),
  );

  it.effect("lists a compact row by default and every field with fields: full", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const compact = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
      });
      const full = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
        fields: "full",
      });
      assert.deepStrictEqual(Object.keys(compact.threads[0] ?? {}).toSorted(), [
        "launchedFrom",
        "link",
        "model",
        "parentThreadId",
        "status",
        "threadId",
        "title",
        "updatedAt",
      ]);
      assert.equal(full.threads[0]?.settled, false);
      assert.deepEqual(compact.threads[0]?.launchedFrom, launcher);
    }).pipe(Effect.provide(service)),
  );

  it.effect("lists snoozed threads across every project with allProjects", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, {
        allProjects: true,
        projectId: ProjectId.make("project:a"),
        snoozed: true,
      });
      assert.equal(listed.projectId, null);
      assert.deepStrictEqual(
        listed.threads.map((thread) => [String(thread.threadId), String(thread.projectId)]),
        [
          ["thread:a-snoozed", "project:a"],
          ["thread:b-snoozed", "project:b"],
        ],
      );
    }).pipe(Effect.provide(service)),
  );
});

describe("OrchestratorMcpService thread stop", () => {
  const driver = ProviderDriverKind.make("codex");
  const instanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId, model: "gpt-5.4" };
  const threadId = ThreadId.make("thread:mcp-stop");
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-stop"),
    requestNamespace: "client:mcp-stop",
    thread: undefined,
    client: { sessionId: "mcp-stop", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  // A provider whose turns run until they are interrupted.
  const liveAdapter = (cwd: string): ProviderAdapter.ProviderAdapterV2["Service"] => ({
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId: appThreadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${appThreadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${appThreadId}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: null,
                ordinal: turn.providerTurnOrdinal,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            }).pipe(Effect.asVoid),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  });

  it.effect.each([
    { name: "a running turn", queued: false },
    { name: "a running turn with a queued message", queued: true },
  ])("t3_thread_interrupt stop reports the run it interrupted on $name", ({ queued }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("mcp-thread-stop");
        const layerAdapters = ProviderAdapterRegistry.layerSingle(liveAdapter(cwd));
        const layerDatabase = SqlitePersistence.layerMemory;
        const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
          { name: "mcp-thread-stop" },
          layerAdapters,
          { databaseLayer: layerDatabase, runEffectWorker: false },
        );
        const layerThreads = ThreadManagementService.layer.pipe(
          Layer.provideMerge(layerOrchestrator),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
        );
        const layerTest = layerOrchestratorService.pipe(
          Layer.provideMerge(layerThreads),
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              layerAdapters,
              ServerSettings.layerTest(),
              Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(RemoteDelegation.RemoteDelegation)({}),
              Layer.mock(CommandRunner.CommandRunner)({}),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const send = (text: string, type: "start_immediately" | "queue_after_active") =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`send:${text}`),
              threadId,
              messageId: MessageId.make(`message:${text}`),
              text,
              attachments: [],
              dispatchMode: { type },
              createdBy: "user",
              creationSource: "web",
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId: ProjectId.make("project:mcp-stop"),
            title: "Stop",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const running = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* send("work", "start_immediately");
          yield* worker.drain();
          yield* Fiber.join(running);
          if (queued) yield* send("later", "queue_after_active");
          const before = yield* orchestrator.getThreadProjection(threadId);
          const runningRun = before.runs.find((run) => run.status === "running")!;
          assert.equal(before.runs.filter((run) => run.status === "queued").length, queued ? 1 : 0);

          const stopped = yield* service.interruptThread(client, {
            threadId,
            stop: true,
            clientRequestId: "stop",
          });
          assert.deepEqual(stopped, {
            threadId,
            runId: runningRun.id,
            status: "interrupt_requested",
          });
        }).pipe(Effect.provide(layerTest));
      }),
    ),
  );
});

describe("OrchestratorMcpService capacity and automatic placement", () => {
  const GIB = 1024 ** 3;
  const localEnvId = EnvironmentId.make("env:local-mcp");
  const peerEnvId = EnvironmentId.make("env:peer-mcp");
  const projectId = ProjectId.make("project:placement");
  const parentThreadId = ThreadId.make("thread:placement-parent");
  const parentRunId = RunId.make("run:placement-parent");
  const parentNodeId = NodeId.make("node:placement-parent");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const repoIdentity: RepositoryIdentity = {
    canonicalKey: "github.com/gigazoro/codeship",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/gigazoro/codeship.git",
    },
  };
  const projectRecord: Project = {
    id: projectId,
    title: "CodeShip",
    workspaceRoot: "/workspace/codeship",
    repositoryIdentity: repoIdentity,
    faviconPath: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    projectIcon: null,
    scripts: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-11-28T00:00:00Z",
    updatedAt: "2026-11-28T00:00:00Z",
    deletedAt: null,
  };
  const scope: McpInvocationScope = {
    environmentId: localEnvId,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
    requestNamespace: "placement-test",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "session:placement",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
  };
  const parentProjection = (subagents: OrchestrationV2ThreadProjection["subagents"] = []) =>
    ({
      thread: {
        id: parentThreadId,
        projectId,
        title: "Parent",
        providerInstanceId: codexInstanceId,
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "main",
        worktreePath: "/workspace/codeship",
      },
      runs: [
        {
          id: parentRunId,
          ordinal: 1,
          status: "running",
          providerInstanceId: codexInstanceId,
          rootNodeId: parentNodeId,
        },
      ],
      subagents,
      contextTransfers: [],
    }) as unknown as OrchestrationV2ThreadProjection;

  it.effect("reports live machine capacity telemetry in capabilities()", () =>
    Effect.gen(function* () {
      const implThread = ThreadId.make("thread:active-impl");
      const planThread = ThreadId.make("thread:active-plan");
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(parentProjection()),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getWithRepositoryIdentity: () => Effect.succeedSome(projectRecord),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.succeed(HostResources.HostResources, {
          read: Effect.succeed({
            sampledAt: 1_000,
            cpuUtilization: 0.25,
            cpuCount: 12,
            availableMemoryBytes: 30 * GIB,
            totalMemoryBytes: 64 * GIB,
            loadAverage: [3.0, 2.5, 2.0] as const,
          }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getActiveTurnWorkspaces: () =>
            Effect.succeed([
              { threadId: implThread, projectId, worktreePath: "/wt/impl" },
              { threadId: planThread, projectId, worktreePath: "/wt/plan" },
            ]),
          getOpenCommandTasks: Effect.succeed([
            {
              parentThreadId: implThread,
              taskId: NodeId.make("cmd:land"),
              threadTitle: "Impl",
              threadClosed: null,
              label: "land",
              command: "node .github/scripts/landing-turn.cjs land",
            },
          ]),
          getThread: (threadId) =>
            Effect.succeed({
              projectId,
              interactionMode: threadId === planThread ? "plan" : "default",
            } as unknown as OrchestrationV2AppThread),
        }),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.capabilities(scope);
        assert.isDefined(result.capacity);
        assert.equal(result.capacity?.cpuCores, 12);
        assert.equal(result.capacity?.loadAverage1m, 3.0);
        assert.equal(result.capacity?.loadPerCore, 0.25);
        assert.equal(result.capacity?.checkSlots, 5);
        assert.equal(result.capacity?.freeCheckSlots, 4);
        assert.equal(result.capacity?.activeLandingCommands, 1);
        assert.equal(result.capacity?.activeThreads, 2);
        assert.equal(result.capacity?.memoryShort, false);
        assert.deepEqual(result.capacity?.activeImplementationThreadsByRepo, {
          "github.com/gigazoro/codeship": 1,
        });
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect(
    "delegateTask routes unpinned worktree implementation to a less-loaded peer, and stays local for pinned, retry, role-selected, unpushed, or less-loaded cases",
    () =>
      Effect.gen(function* () {
        const runScenario = (input: {
          readonly localLoad1m: number;
          readonly peerLoad1m: number;
          readonly delegateTarget?: { readonly environmentId?: EnvironmentId };
          readonly hasReceipt?: boolean;
          readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
          readonly headPushed?: boolean;
        }) =>
          Effect.gen(function* () {
            const delegatedRemotely = yield* Ref.make<ReadonlyArray<EnvironmentId>>([]);
            const dispatchedLocally = yield* Ref.make(0);
            const peerProbes = yield* Ref.make(0);
            const remoteTaskId = NodeId.make("node:remote-placed");
            const peerLink: PeerLinkSummary = {
              environmentId: peerEnvId,
              label: "VPS",
              urls: ["https://vps.example.test"],
              access: "full-access",
              status: "reachable",
              lastReachedAt: DateTime.makeUnsafe("2026-11-28T00:00:00Z"),
              lastError: null,
              linkedAt: DateTime.makeUnsafe("2026-11-28T00:00:00Z"),
              expiresAt: DateTime.makeUnsafe("2027-11-28T00:00:00Z"),
            };
            const codexProvider: ServerProvider = {
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              displayName: "Codex",
              enabled: true,
              status: "ready",
              installed: true,
              auth: { status: "authenticated" },
              checkedAt: "2026-11-28T00:00:00Z",
              version: "1.0.0",
              slashCommands: [],
              skills: [],
              models: [
                {
                  slug: "gpt-5.4",
                  name: "GPT 5.4",
                  isCustom: false,
                  capabilities: null,
                },
              ],
            };
            let createdRemoteSubagent: OrchestrationV2ThreadProjection["subagents"][number] | null =
              null;

            const dependencies = Layer.mergeAll(
              NodeServices.layer,
              ServerSettings.layerTest(input.serverSettings),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([codexProvider]),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([codexInstanceId]),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: () =>
                  Effect.succeed(
                    parentProjection(createdRemoteSubagent === null ? [] : [createdRemoteSubagent]),
                  ),
                hasReceipt: () => Effect.succeed(input.hasReceipt ?? false),
                getThreadShell: () => Effect.succeed(null),
                dispatch: () =>
                  Ref.update(dispatchedLocally, (n) => n + 1).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new OrchestratorProjectionError({
                          threadId: parentThreadId,
                          cause: new Error("local-dispatch-sentinel"),
                        }),
                      ),
                    ),
                  ),
              }),
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedSome(projectRecord),
                getWithRepositoryIdentity: () => Effect.succeedSome(projectRecord),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(RemoteDelegation.RemoteDelegation)({
                delegate: (_scope, _parent, delegateInput) =>
                  Effect.gen(function* () {
                    yield* Ref.update(delegatedRemotely, (envs) => [
                      ...envs,
                      delegateInput.target.environmentId,
                    ]);
                    createdRemoteSubagent = {
                      id: remoteTaskId,
                      threadId: parentThreadId,
                      origin: "app_owned",
                      childThreadId: null,
                      remoteChild: {
                        environmentId: delegateInput.target.environmentId,
                        threadId: ThreadId.make("thread:remote-child"),
                        label: "VPS",
                      },
                      driver: ProviderDriverKind.make("remote"),
                      model: "gpt-5.4",
                      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                      status: "running",
                      result: null,
                    } as unknown as OrchestrationV2ThreadProjection["subagents"][number];
                    return { taskId: remoteTaskId };
                  }),
              }),
              Layer.mock(CommandRunner.CommandRunner)({}),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
              Layer.succeed(HostResources.HostResources, {
                read: Effect.succeed({
                  sampledAt: 1_000,
                  cpuUtilization: 0.5,
                  cpuCount: 8,
                  availableMemoryBytes: 24 * GIB,
                  totalMemoryBytes: 32 * GIB,
                  loadAverage: [input.localLoad1m, input.localLoad1m, input.localLoad1m] as const,
                }),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getActiveTurnWorkspaces: () => Effect.succeed([]),
                getOpenCommandTasks: Effect.succeed([]),
              }),
              Layer.mock(PeerForwarding.PeerForwarding)({
                readCapabilities: () =>
                  Ref.update(peerProbes, (n) => n + 1).pipe(
                    Effect.as({
                      parentThreadId: null,
                      inheritedProviderInstanceId: null,
                      inheritedModel: null,
                      inheritedOptions: [],
                      runtimeMode: "full-access" as const,
                      interactionMode: "default" as const,
                      providers: [
                        {
                          providerInstanceId: codexInstanceId,
                          driverKind: ProviderDriverKind.make("codex"),
                          displayName: "Codex",
                          models: [{ id: "gpt-5.4" }],
                          canRunChildTask: true,
                          canRunCrossProviderChildTask: true,
                          constraints: [],
                        },
                      ],
                      capacity: {
                        loadAverage1m: input.peerLoad1m,
                        cpuCores: 8,
                        loadPerCore: input.peerLoad1m / 8,
                        activeThreads: 0,
                        activeLandingCommands: 0,
                        checkSlots: 4,
                        freeCheckSlots: 4,
                        availableMemoryBytes: 24 * GIB,
                        totalMemoryBytes: 32 * GIB,
                        memoryShort: false,
                        activeImplementationThreadsByRepo: {},
                      },
                      features: {
                        appOwnedSubagents: true,
                        asyncPolling: true,
                        cancellation: true,
                        batchThreadCreation: true,
                        threadManagement: true,
                        incrementalThreadRead: true,
                        scheduledTasks: true,
                        maxBatchThreads: 20,
                      },
                    }),
                  ),
                call: () =>
                  Effect.succeed({
                    projects: [projectRecord],
                    nextCursor: null,
                    total: 1,
                  }) as never,
              }),
            );

            const layer = layerOrchestratorServiceWithGit(
              {
                listWorktreePaths: () => Effect.succeed(["/workspace/codeship"]),
                resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
                execute: ({ args }) =>
                  args.join(" ") === "branch -r --contains HEAD"
                    ? Effect.succeed({
                        code: 0,
                        stdout: input.headPushed === false ? "" : "  origin/main\n",
                        stderr: "",
                      } as never)
                    : Effect.die(`Unexpected git args: ${args.join(" ")}`),
              },
              MemoryAdmission.layerTest(),
              [peerLink],
            ).pipe(Layer.provide(dependencies));

            const outcome = yield* Effect.gen(function* () {
              const service = yield* OrchestratorMcpService.OrchestratorMcpService;
              return yield* service
                .delegateTask(scope, {
                  task: "Implement feature",
                  role: "implementation",
                  isolation: "worktree",
                  ...(input.delegateTarget === undefined ? {} : { target: input.delegateTarget }),
                })
                .pipe(Effect.result);
            }).pipe(Effect.provide(layer));

            return {
              outcome,
              remoteEnvs: yield* Ref.get(delegatedRemotely),
              localDispatches: yield* Ref.get(dispatchedLocally),
              peerProbes: yield* Ref.get(peerProbes),
            };
          });

        // 1. Local overloaded, peer idle, unpinned -> routed to peer.
        const offloaded = yield* runScenario({ localLoad1m: 12, peerLoad1m: 0.5 });
        assert.equal(offloaded.outcome._tag, "Success");
        assert.deepEqual(offloaded.remoteEnvs, [peerEnvId]);
        assert.equal(offloaded.localDispatches, 0);

        // 2. Local overloaded, peer idle, but target.environmentId explicitly pins local -> stays local.
        const pinnedLocal = yield* runScenario({
          localLoad1m: 12,
          peerLoad1m: 0.5,
          delegateTarget: { environmentId: localEnvId },
        });
        assert.deepEqual(pinnedLocal.remoteEnvs, []);
        assert.equal(pinnedLocal.localDispatches, 1);
        assert.equal(pinnedLocal.peerProbes, 0);

        // 3. Local idle, peer overloaded, unpinned -> stays local.
        const localWins = yield* runScenario({ localLoad1m: 0.5, peerLoad1m: 12 });
        assert.deepEqual(localWins.remoteEnvs, []);
        assert.equal(localWins.localDispatches, 1);

        // 4. Retry of an already-accepted local delegation skips automatic placement.
        const retryLocal = yield* runScenario({
          localLoad1m: 12,
          peerLoad1m: 0.5,
          hasReceipt: true,
        });
        assert.deepEqual(retryLocal.remoteEnvs, []);
        assert.equal(retryLocal.localDispatches, 1);
        assert.equal(retryLocal.peerProbes, 0);

        // 5. Configured local role model selection stays local without probing peers.
        const roleSelectedLocal = yield* runScenario({
          localLoad1m: 12,
          peerLoad1m: 0.5,
          serverSettings: {
            delegatedTaskModelSelections: {
              implementation: { instanceId: codexInstanceId, model: "gpt-5.4" },
            },
          },
        });
        assert.deepEqual(roleSelectedLocal.remoteEnvs, []);
        assert.equal(roleSelectedLocal.localDispatches, 1);
        assert.equal(roleSelectedLocal.peerProbes, 0);

        // 6. Unpushed local HEAD stays local without probing peers.
        const unpushedLocal = yield* runScenario({
          localLoad1m: 12,
          peerLoad1m: 0.5,
          headPushed: false,
        });
        assert.deepEqual(unpushedLocal.remoteEnvs, []);
        assert.equal(unpushedLocal.localDispatches, 1);
        assert.equal(unpushedLocal.peerProbes, 0);
      }),
  );

  it.effect(
    "delegateTask enforces the repo concurrency cap while honoring exemptions, read-only roles, retries, and remote forwarding",
    () =>
      Effect.gen(function* () {
        const codexProvider: ServerProvider = {
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          enabled: true,
          status: "ready",
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-11-28T00:00:00Z",
          version: "1.0.0",
          slashCommands: [],
          skills: [],
          models: [
            {
              slug: "gpt-5.4",
              name: "GPT 5.4",
              isCustom: false,
              capabilities: null,
            },
          ],
        };

        const runDelegate = (input: {
          readonly activeCount: number;
          readonly hasReceipt?: boolean;
          readonly role?: "implementation" | "review" | "research" | "design";
          readonly interactionMode?: "default" | "plan";
          readonly capExemption?: "broken_main" | "incident";
          readonly targetEnvironmentId?: EnvironmentId;
          /** Who wrote the message that began the parent's turn; unset leaves no projection store. */
          readonly turnStartedBy?: "person" | "agent";
        }) =>
          Effect.gen(function* () {
            const dispatchedLocally = yield* Ref.make(0);
            const dispatchedTags = yield* Ref.make<
              ReadonlyArray<ReadonlyArray<string> | undefined>
            >([]);
            const dispatchedBypasses = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
            const parentRecords = (
              subagents: OrchestrationV2ThreadProjection["subagents"],
            ): OrchestrationV2ThreadProjection => {
              const records = parentProjection(subagents);
              return {
                ...records,
                thread: {
                  ...records.thread,
                  createdBy: "user",
                  lineage: { rootThreadId: parentThreadId },
                },
              } as OrchestrationV2ThreadProjection;
            };
            const projectionStore =
              input.turnStartedBy === undefined
                ? Layer.empty
                : Layer.mock(ProjectionStore.ProjectionStoreV2)({
                    getActiveTurnWorkspaces: () => Effect.succeed([]),
                    getOpenCommandTasks: Effect.succeed([]),
                    getRunUserMessages: () =>
                      Effect.succeed([
                        {
                          id: "message:turn",
                          role: "user",
                          createdBy: input.turnStartedBy === "person" ? "user" : "agent",
                          creationSource: input.turnStartedBy === "person" ? "web" : "mcp",
                        } as OrchestrationV2ConversationMessage,
                      ]),
                    runHasAgentAnswer: () => Effect.succeed(false),
                    getThreadOrigin: () =>
                      Effect.succeed({ startedByScheduledTask: false, launchedByThreadId: null }),
                    getThreadShell: () => Effect.succeed(null),
                  });
            const remoteDelegations = yield* Ref.make<
              ReadonlyArray<{
                readonly environmentId: EnvironmentId;
                readonly role?: string;
                readonly capExemption?: string;
              }>
            >([]);
            const remoteTaskId = NodeId.make("node:remote-cap");
            let createdRemoteSubagent: OrchestrationV2ThreadProjection["subagents"][number] | null =
              null;

            const dependencies = Layer.mergeAll(
              NodeServices.layer,
              ServerSettings.layerTest(),
              RepoConcurrencyAdmission.layerTest(({ requestedCount }) =>
                Effect.succeed({
                  allowed: input.activeCount + (requestedCount ?? 1) <= 4,
                  activeCount: input.activeCount,
                  requestedCount: requestedCount ?? 1,
                  limit: 4,
                  repoKey: "github.com/pingdotgg/t3code",
                  breakdown: [{ environmentId: "local", label: "local", count: input.activeCount }],
                }),
              ),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([codexProvider]),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([codexInstanceId]),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: () =>
                  Effect.succeed(
                    parentRecords(createdRemoteSubagent === null ? [] : [createdRemoteSubagent]),
                  ),
                hasReceipt: () => Effect.succeed(input.hasReceipt ?? false),
                getThreadShell: () => Effect.succeed(null),
                dispatch: (command) =>
                  Ref.update(dispatchedLocally, (n) => n + 1).pipe(
                    Effect.andThen(
                      Ref.update(dispatchedTags, (items) => [
                        ...items,
                        command.type === "delegated_task.request" ? command.tags : undefined,
                      ]),
                    ),
                    Effect.andThen(
                      Ref.update(dispatchedBypasses, (items) => [
                        ...items,
                        command.type === "delegated_task.request"
                          ? command.repoCapBypass
                          : undefined,
                      ]),
                    ),
                    Effect.andThen(
                      Effect.fail(
                        new OrchestratorProjectionError({
                          threadId: parentThreadId,
                          cause: new Error("local-dispatch-sentinel"),
                        }),
                      ),
                    ),
                  ),
              }),
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedSome(projectRecord),
                getWithRepositoryIdentity: () => Effect.succeedSome(projectRecord),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(RemoteDelegation.RemoteDelegation)({
                delegate: (_scope, _parent, delegateInput) =>
                  Effect.gen(function* () {
                    yield* Ref.update(remoteDelegations, (items) => [
                      ...items,
                      {
                        environmentId: delegateInput.target.environmentId,
                        ...(delegateInput.role === undefined ? {} : { role: delegateInput.role }),
                        ...(delegateInput.capExemption === undefined
                          ? {}
                          : { capExemption: delegateInput.capExemption }),
                      },
                    ]);
                    createdRemoteSubagent = {
                      id: remoteTaskId,
                      threadId: parentThreadId,
                      origin: "app_owned",
                      childThreadId: null,
                      remoteChild: {
                        environmentId: delegateInput.target.environmentId,
                        threadId: ThreadId.make("thread:remote-cap-child"),
                        label: "VPS",
                      },
                      driver: ProviderDriverKind.make("remote"),
                      model: "gpt-5.4",
                      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                      status: "running",
                      result: null,
                    } as unknown as OrchestrationV2ThreadProjection["subagents"][number];
                    return { taskId: remoteTaskId };
                  }),
              }),
              Layer.mock(CommandRunner.CommandRunner)({}),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
              projectionStore,
            );

            const layer = layerOrchestratorServiceWithGit({
              listWorktreePaths: () => Effect.succeed(["/workspace/codeship"]),
              resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
            }).pipe(Layer.provide(dependencies));

            const outcome = yield* Effect.gen(function* () {
              const service = yield* OrchestratorMcpService.OrchestratorMcpService;
              return yield* service
                .delegateTask(scope, {
                  task: "Do work",
                  role: input.role ?? "implementation",
                  isolation: "worktree",
                  ...(input.interactionMode === undefined
                    ? {}
                    : { interactionMode: input.interactionMode }),
                  ...(input.capExemption === undefined ? {} : { capExemption: input.capExemption }),
                  ...(input.targetEnvironmentId === undefined
                    ? {}
                    : { target: { environmentId: input.targetEnvironmentId } }),
                })
                .pipe(Effect.result);
            }).pipe(Effect.provide(layer));

            return {
              outcome,
              localDispatches: yield* Ref.get(dispatchedLocally),
              dispatchedTags: yield* Ref.get(dispatchedTags),
              dispatchedBypasses: yield* Ref.get(dispatchedBypasses),
              remoteDelegations: yield* Ref.get(remoteDelegations),
            };
          });

        // 3/4 active -> 4th implementation task proceeds to dispatch without non-impl tags.
        const fourth = yield* runDelegate({ activeCount: 3 });
        assert.equal(fourth.localDispatches, 1);
        assert.deepEqual(fourth.dispatchedTags, [undefined]);

        // 4/4 active -> 5th ordinary implementation task is rejected before dispatch.
        const fifth = yield* runDelegate({ activeCount: 4 });
        assert.equal(fifth.outcome._tag, "Failure");
        if (fifth.outcome._tag === "Failure") {
          assert.equal(fifth.outcome.failure.code, "repo_capacity_full");
        }
        assert.equal(fifth.localDispatches, 0);

        // At 4/4 active: a person's own turn passes and records why; an agent's message does not.
        const personRequested = yield* runDelegate({ activeCount: 4, turnStartedBy: "person" });
        assert.deepEqual(personRequested.dispatchedBypasses, ["user_requested"]);
        const agentRequested = yield* runDelegate({ activeCount: 4, turnStartedBy: "agent" });
        assert.equal(agentRequested.outcome._tag, "Failure");
        if (agentRequested.outcome._tag === "Failure") {
          assert.equal(agentRequested.outcome.failure.code, "repo_capacity_full");
        }
        assert.equal(agentRequested.localDispatches, 0);
        const exempted = yield* runDelegate({ activeCount: 4, capExemption: "incident" });
        assert.deepEqual(exempted.dispatchedBypasses, ["incident"]);
        const underCap = yield* runDelegate({ activeCount: 3, turnStartedBy: "person" });
        assert.deepEqual(underCap.dispatchedBypasses, [undefined]);

        // At 4/4 active: review, research, design bypass the cap AND stamp their role tag.
        for (const role of ["review", "research", "design"] as const) {
          const allowedRole = yield* runDelegate({ activeCount: 4, role });
          assert.equal(allowedRole.localDispatches, 1);
          assert.deepEqual(allowedRole.dispatchedTags, [[role]]);
        }
        const plan = yield* runDelegate({ activeCount: 4, interactionMode: "plan" });
        assert.equal(plan.localDispatches, 1);
        const retry = yield* runDelegate({ activeCount: 4, hasReceipt: true });
        assert.equal(retry.localDispatches, 1);

        // Two concurrent delegate_task calls racing at 3/4 against live RepoConcurrencyAdmission:
        // exactly 1 enters dispatch while the 2nd fails with repo_capacity_full.
        const firstDispatchEntered = yield* Deferred.make<void>();
        const releaseFirstDispatch = yield* Deferred.make<void>();
        const concurrentDispatches = yield* Ref.make(0);
        const existingThreads = new Map<ThreadId, OrchestrationV2AppThread>(
          (["thread:live-1", "thread:live-2", "thread:live-3"] as const).map((id) => [
            ThreadId.make(id),
            {
              projectId,
              interactionMode: "default",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ]),
        );
        const liveAdmissionDeps = Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "linux" as NodeJS.Platform),
          MemoryAdmission.layerTest(),
          Layer.succeed(HostResources.HostResources, {
            read: Effect.succeed({
              sampledAt: 1_000,
              cpuUtilization: 0.1,
              cpuCount: 8,
              availableMemoryBytes: 24 * 1024 ** 3,
              totalMemoryBytes: 32 * 1024 ** 3,
              loadAverage: [1, 1, 1] as const,
            }),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeedSome(projectRecord),
            getWithRepositoryIdentity: () => Effect.succeedSome(projectRecord),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getActiveTurnWorkspaces: () =>
              Effect.succeed(
                [...existingThreads.keys()].map((threadId) => ({
                  threadId,
                  projectId,
                  worktreePath: null,
                })),
              ),
            getOpenCommandTasks: Effect.succeed([]),
            getThread: (threadId) => {
              const found = existingThreads.get(threadId);
              return found === undefined
                ? Effect.fail(new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }))
                : Effect.succeed(found);
            },
          }),
        );
        const raceDeps = Layer.mergeAll(
          NodeServices.layer,
          ServerSettings.layerTest(),
          RepoConcurrencyAdmission.layerLive().pipe(Layer.provide(liveAdmissionDeps)),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([codexProvider]),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([codexInstanceId]),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(parentProjection()),
            hasReceipt: () => Effect.succeed(false),
            getThreadShell: () => Effect.succeed(null),
            dispatch: () =>
              Effect.gen(function* () {
                const count = yield* Ref.updateAndGet(concurrentDispatches, (n) => n + 1);
                if (count === 1) {
                  yield* Deferred.succeed(firstDispatchEntered, undefined);
                  yield* Deferred.await(releaseFirstDispatch);
                }
                return yield* new OrchestratorProjectionError({
                  threadId: parentThreadId,
                  cause: new Error("race-dispatch-sentinel"),
                });
              }),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeedSome(projectRecord),
            getWithRepositoryIdentity: () => Effect.succeedSome(projectRecord),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const raceLayer = layerOrchestratorServiceWithGit({
          listWorktreePaths: () => Effect.succeed(["/workspace/codeship"]),
          resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
        }).pipe(Layer.provide(raceDeps));
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const first = yield* service
            .delegateTask(scope, { task: "Race 1", role: "implementation", isolation: "worktree" })
            .pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(firstDispatchEntered);
          const second = yield* service
            .delegateTask(scope, { task: "Race 2", role: "implementation", isolation: "worktree" })
            .pipe(Effect.result);
          assert.equal(second._tag, "Failure");
          if (second._tag === "Failure") {
            assert.equal(second.failure.code, "repo_capacity_full");
          }
          yield* Deferred.succeed(releaseFirstDispatch, undefined);
          yield* Fiber.join(first);
          assert.equal(yield* Ref.get(concurrentDispatches), 1);
        }).pipe(Effect.provide(raceLayer));

        // At 4/4 active: broken_main and incident exemptions proceed and forward to RemoteDelegation.
        const remoteBrokenMain = yield* runDelegate({
          activeCount: 4,
          capExemption: "broken_main",
          targetEnvironmentId: peerEnvId,
        });
        assert.equal(remoteBrokenMain.outcome._tag, "Success");
        assert.deepEqual(remoteBrokenMain.remoteDelegations, [
          { environmentId: peerEnvId, role: "implementation", capExemption: "broken_main" },
        ]);

        const remoteIncident = yield* runDelegate({
          activeCount: 4,
          capExemption: "incident",
          targetEnvironmentId: peerEnvId,
        });
        assert.equal(remoteIncident.outcome._tag, "Success");
        assert.deepEqual(remoteIncident.remoteDelegations, [
          { environmentId: peerEnvId, role: "implementation", capExemption: "incident" },
        ]);
      }),
  );

  it.effect(
    "createThreads enforces the repo cap across batches, scheduled task tools preserve capExemption, and role-tagged delegates stay excluded from repo capacity",
    () =>
      Effect.gen(function* () {
        const codexProvider: ServerProvider = {
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          enabled: true,
          status: "ready",
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-11-28T00:00:00Z",
          version: "1.0.0",
          slashCommands: [],
          skills: [],
          models: [
            {
              slug: "gpt-5.4",
              name: "GPT 5.4",
              isCustom: false,
              capabilities: null,
            },
          ],
        };

        const runCreateThreads = (input: {
          readonly activeCount: number;
          readonly threads: ReadonlyArray<{
            readonly title: string;
            readonly prompt: string;
            readonly interactionMode?: "default" | "plan";
          }>;
          readonly existingReceiptIndices?: ReadonlyArray<number>;
          readonly capExemption?: "broken_main" | "incident";
        }) =>
          Effect.gen(function* () {
            const dispatched = yield* Ref.make(0);
            const requestedCounts: Array<number> = [];
            let receiptIndex = 0;
            const dependencies = Layer.mergeAll(
              NodeServices.layer,
              ServerSettings.layerTest(),
              RepoConcurrencyAdmission.layerTest(({ requestedCount }) =>
                Effect.sync(() => {
                  const req = requestedCount ?? 1;
                  requestedCounts.push(req);
                  return {
                    allowed: input.activeCount + req <= 4,
                    activeCount: input.activeCount,
                    requestedCount: req,
                    limit: 4,
                    repoKey: "github.com/pingdotgg/t3code",
                    breakdown: [
                      { environmentId: "local" as const, label: "local", count: input.activeCount },
                    ],
                  };
                }),
              ),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([codexProvider]),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([codexInstanceId]),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: () => Effect.succeed(parentProjection()),
                hasReceipt: () =>
                  Effect.sync(() => {
                    const index = receiptIndex;
                    receiptIndex += 1;
                    return (input.existingReceiptIndices ?? []).includes(index);
                  }),
                assertProviderInstanceEnabled: () => Effect.void,
                dispatch: () =>
                  Ref.update(dispatched, (n) => n + 1).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new OrchestratorProjectionError({
                          threadId: parentThreadId,
                          cause: new Error("create-thread-dispatch-sentinel"),
                        }),
                      ),
                    ),
                  ),
              }),
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedSome(projectRecord),
                getWithRepositoryIdentity: () => Effect.succeedSome(projectRecord),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(RemoteDelegation.RemoteDelegation)({}),
              Layer.mock(CommandRunner.CommandRunner)({}),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            );

            const layer = layerOrchestratorServiceWithGit({
              listWorktreePaths: () => Effect.succeed(["/workspace/codeship"]),
            }).pipe(Layer.provide(dependencies));
            const outcome = yield* Effect.gen(function* () {
              const service = yield* OrchestratorMcpService.OrchestratorMcpService;
              return yield* service
                .createThreads(scope, {
                  threads: input.threads,
                  ...(input.capExemption === undefined ? {} : { capExemption: input.capExemption }),
                })
                .pipe(Effect.result);
            }).pipe(Effect.provide(layer));
            return { outcome, dispatched: yield* Ref.get(dispatched), requestedCounts };
          });

        // 2/4 active + requesting 3 implementation threads -> rejected upfront with 0 dispatched.
        const overBatch = yield* runCreateThreads({
          activeCount: 2,
          threads: [
            { title: "One", prompt: "First" },
            { title: "Two", prompt: "Second" },
            { title: "Three", prompt: "Third" },
          ],
        });
        assert.equal(overBatch.outcome._tag, "Failure");
        if (overBatch.outcome._tag === "Failure") {
          assert.equal(overBatch.outcome.failure.code, "repo_capacity_full");
        }
        assert.equal(overBatch.dispatched, 0);

        // 2/4 active + requesting 2 implementation threads -> allowed through to dispatch.
        const fitsBatch = yield* runCreateThreads({
          activeCount: 2,
          threads: [
            { title: "One", prompt: "First" },
            { title: "Two", prompt: "Second" },
          ],
        });
        assert.isTrue(fitsBatch.dispatched > 0);

        // 3/4 active + mixed batch (1 retry + 1 plan + 1 fresh implementation) -> requests only 1 slot.
        const mixedBatch = yield* runCreateThreads({
          activeCount: 3,
          existingReceiptIndices: [0],
          threads: [
            { title: "Retry", prompt: "Already created" },
            { title: "Plan", prompt: "Design it", interactionMode: "plan" },
            { title: "Fresh", prompt: "New impl" },
          ],
        });
        assert.deepEqual(mixedBatch.requestedCounts, [1]);
        assert.isTrue(mixedBatch.dispatched > 0);

        // 4/4 active + plan-only batch or capExemption:"incident" -> allowed through to dispatch.
        const planBatch = yield* runCreateThreads({
          activeCount: 4,
          threads: [{ title: "Plan", prompt: "Design it", interactionMode: "plan" }],
        });
        assert.isTrue(planBatch.dispatched > 0);

        const incidentBatch = yield* runCreateThreads({
          activeCount: 4,
          capExemption: "incident",
          threads: [{ title: "Hotfix", prompt: "Mitigate incident" }],
        });
        assert.isTrue(incidentBatch.dispatched > 0);

        // saveScheduledTask forwards capExemption and routingConstraints and listScheduledTasks exposes them.
        const savedCapExemptions: Array<string | null | undefined> = [];
        const savedRoutingConstraints: Array<ScheduledTaskUpsertInput["routingConstraints"]> = [];
        const savedRouting = {
          minTier: "deep" as const,
          excludeVendorFamily: "anthropic",
        };
        const savedTask = {
          id: ScheduledTaskId.make("task:cap"),
          title: "Fix broken main",
          prompt: "Repair main",
          enabled: true,
          schedule: { type: "interval" as const, everyMs: 60_000 },
          projectId,
          threadId: null,
          workspaceStrategy: { type: "root" as const },
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          capExemption: "broken_main" as const,
          routingConstraints: savedRouting,
          createdAt: "2026-11-28T00:00:00Z",
          updatedAt: "2026-11-28T00:00:00Z",
          nextRunAt: "2026-11-28T00:01:00Z",
          lastRunAt: null,
          lastRunStatus: null,
          lastRunThreadId: null,
          lastError: null,
          runCount: 0,
        } as unknown as ScheduledTask;
        const ordinaryTask = {
          ...savedTask,
          id: ScheduledTaskId.make("task:ordinary"),
          title: "Ordinary",
          capExemption: null,
          routingConstraints: null,
        } as unknown as ScheduledTask;
        const scheduleDeps = Layer.mergeAll(
          NodeServices.layer,
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([codexProvider]),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([codexInstanceId]),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(parentProjection()),
            getThreadShell: () => Effect.succeed(null),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeedSome(projectRecord),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            upsert: (upsertInput: ScheduledTaskUpsertInput) => {
              savedCapExemptions.push(upsertInput.capExemption);
              savedRoutingConstraints.push(upsertInput.routingConstraints);
              return Effect.succeed({ task: savedTask, created: true });
            },
            list: () => Effect.succeed({ tasks: [savedTask, ordinaryTask] }),
            recentRunCounts: () => Effect.succeed(new Map()),
            liveRuns: () => Effect.succeed(0),
          }),
        );
        const listedScheduled = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* service.scheduleTask(scope, {
            title: "Fix broken main",
            prompt: "Repair main",
            schedule: { type: "interval", everyMs: 60_000 },
            capExemption: "broken_main",
            routingConstraints: savedRouting,
          });
          yield* service.updateScheduledTask(scope, {
            scheduledTaskId: savedTask.id,
            title: "Fix broken main (renamed)",
          });
          yield* service.updateScheduledTask(scope, {
            scheduledTaskId: savedTask.id,
            routingConstraints: null,
          });
          return yield* service.listScheduledTasks(scope, {});
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(scheduleDeps))));
        assert.deepEqual(savedCapExemptions, ["broken_main", undefined, undefined]);
        assert.deepEqual(savedRoutingConstraints, [savedRouting, undefined, null]);
        assert.deepEqual(
          listedScheduled.tasks.map((task) => ({
            scheduledTaskId: task.scheduledTaskId,
            capExemption: task.capExemption,
            routingConstraints: task.routingConstraints,
          })),
          [
            {
              scheduledTaskId: savedTask.id,
              capExemption: "broken_main",
              routingConstraints: savedRouting,
            },
            {
              scheduledTaskId: ordinaryTask.id,
              capExemption: null,
              routingConstraints: undefined,
            },
          ],
        );

        // User chats stay exempt at 4/4, and role-tagged threads (thread.create & delegated_task.request)
        // persist their tags and are excluded from MachinePlacement.readLocalCapacity repo counts.
        const userThreadId = ThreadId.make("thread:user-exempt");
        const remoteResearchThreadId = ThreadId.make("thread:remote-research");
        const adapter = {
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () => Effect.die("Runs here never reach a provider"),
        } as ProviderAdapter.ProviderAdapterV2["Service"];
        const orchestratorLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "repo-cap-user-exempt" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
        ).pipe(
          Layer.provideMerge(
            RepoConcurrencyAdmission.layerTest(() =>
              Effect.succeed({
                allowed: false,
                activeCount: 4,
                requestedCount: 1,
                limit: 4,
                repoKey: "github.com/pingdotgg/t3code",
                breakdown: [{ environmentId: "local", label: "local", count: 4 }],
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("user-exempt:create"),
            threadId: userThreadId,
            projectId,
            title: "User chat at 4/4",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: "/workspace/codeship",
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("user-exempt:message-dispatch"),
            threadId: userThreadId,
            messageId: MessageId.make("msg:user-exempt:1"),
            text: "Coordinate design",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const parentBeforeDelegate = yield* orchestrator.getThreadProjection(userThreadId);
          const activeParentRun = parentBeforeDelegate.runs[0]!;

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("remote-research:create"),
            threadId: remoteResearchThreadId,
            projectId,
            title: "Remote research delegate",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: "/workspace/codeship",
            createdBy: "agent",
            creationSource: "mcp",
            tags: ["research"],
          });
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("local-design:request"),
            parentThreadId: userThreadId,
            parentRunId: activeParentRun.id,
            parentNodeId: activeParentRun.rootNodeId!,
            task: "Design the architecture",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
            tags: ["design"],
          });

          const userProjection = yield* orchestrator.getThreadProjection(userThreadId);
          assert.equal(userProjection.thread.id, userThreadId);
          assert.equal(userProjection.thread.createdBy, "user");
          const localDesignThreadId = userProjection.subagents[0]?.childThreadId;
          assert.isNotNull(localDesignThreadId);
          const researchThread = yield* projections.getThread(remoteResearchThreadId);
          const designThread = yield* projections.getThread(localDesignThreadId!);
          assert.deepEqual(researchThread.tags, ["research"]);
          assert.deepEqual(designThread.tags, ["design"]);

          // When all three threads are active, only the untagged implementation thread counts.
          const capacity = yield* MachinePlacement.readLocalCapacity({
            hostResources: Option.some({
              read: Effect.succeed({
                sampledAt: 1_000,
                cpuUtilization: 0.1,
                cpuCount: 8,
                availableMemoryBytes: 24 * 1024 ** 3,
                totalMemoryBytes: 32 * 1024 ** 3,
                loadAverage: [1, 1, 1] as const,
              }),
            }),
            memoryAdmission: {
              shortage: Effect.succeed(null),
              admit: () => Effect.succeed(null),
              admitManual: () => Effect.succeed(null),
            } as unknown as MemoryAdmission.MemoryAdmission["Service"],
            projections: Option.some({
              ...projections,
              getActiveTurnWorkspaces: () =>
                Effect.succeed([
                  { threadId: userThreadId, projectId, worktreePath: null },
                  { threadId: remoteResearchThreadId, projectId, worktreePath: null },
                  { threadId: localDesignThreadId!, projectId, worktreePath: null },
                ]),
              getOpenCommandTasks: Effect.succeed([]),
            }),
            projects: {
              getWithRepositoryIdentity: (id: ProjectId) =>
                Effect.succeed(id === projectId ? Option.some(projectRecord) : Option.none()),
            } as unknown as ProjectService.ProjectService["Service"],
          }).pipe(Effect.provideService(HostProcess.Platform, "linux" as NodeJS.Platform));
          assert.equal(
            RepoConcurrencyAdmission.maxRepoCountForKeys(
              capacity.activeImplementationThreadsByRepo,
              ["github.com/pingdotgg/t3code", "github.com/gigazoro/codeship"],
            ),
            1,
          );
        }).pipe(Effect.provide(orchestratorLayer));
      }),
  );
});
