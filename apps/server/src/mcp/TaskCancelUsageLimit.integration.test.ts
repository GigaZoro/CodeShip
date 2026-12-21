import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ClaudeProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as AccountRouting from "../orchestration-v2/AccountRouting.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as UsageLimitRecoveryWorker from "../orchestration-v2/UsageLimitRecoveryWorker.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as CommandRunner from "../commandRunner/CommandRunner.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as ResetCreditRedemption from "../orchestration-v2/ResetCreditRedemption.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };

// A parent and its delegated children on one adapter whose turns the test ends by hand, with the
// usage-limit recovery sweep run on demand.
const usageLimitHarness = (name: string) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(name);
    // Set while the provider's usage-limit result is already on its way.
    const control: { limitInFlight: Effect.Effect<void> } = { limitInFlight: Effect.void };
    const turns: Array<{
      readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
      readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
    }> = [];
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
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
              capabilities: ClaudeProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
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
              Effect.gen(function* () {
                turns.push({ turn, events });
                yield* Queue.offer(events, {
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
                });
              }),
            steerTurn: () => Effect.die("unused"),
            interruptTurn: () => Effect.suspend(() => control.limitInFlight),
            respondToRuntimeRequest: () => Effect.die("unused"),
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    const layerAdapters = ProviderAdapterRegistry.layerSingle(adapter);
    const layerOrchestrator = ProviderReplayHarness.layerWithRegistry({ name }, layerAdapters, {
      runEffectWorker: false,
    });
    const layerOrchestration = Layer.merge(
      layerOrchestrator,
      ThreadManagementService.layer.pipe(
        Layer.provide(layerOrchestrator),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
      ),
    );
    const sweeps = new Map<string, Effect.Effect<void>>();
    const layerRecovery = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
              Effect.gen(function* () {
                const context = yield* Effect.context<R>();
                sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
              }),
          }),
          ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ServerSettings.layerTest({ autoResumeLimitedThreads: true }),
          Layer.mock(AccountRouting.AccountRouting)({
            releaseAllowedHolds: Effect.succeed(false),
            creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
          }),
          Layer.mock(ResetCreditRedemption.ResetCreditRedemption)({}),
        ),
      ),
    );
    const preparedRuns = yield* Queue.unbounded<{
      readonly threadId: ThreadId;
      readonly runId: RunId;
    }>();
    const testProvider: ServerProvider = {
      instanceId,
      driver,
      enabled: true,
      installed: true,
      version: "test",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-06T00:00:00.000Z",
      models: [
        {
          slug: modelSelection.model,
          name: modelSelection.model,
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };
    const layerTest = Layer.merge(
      OrchestratorMcpService.layer.pipe(
        Layer.provide(
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            isNonGitProject: () => Effect.succeed(false),
            prepareRun: (input) =>
              Queue.offer(preparedRuns, { threadId: input.threadId, runId: input.runId }).pipe(
                Effect.asVoid,
              ),
          }),
        ),
        Layer.provide(
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            execute: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" } as never),
            listWorktreePaths: () => Effect.succeed([cwd]),
            resolveCommit: () =>
              Effect.succeed({ commitSha: "1111111111111111111111111111111111111111" } as never),
          }),
        ),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(MemoryAdmission.layerTest()),
      ),
      layerRecovery,
    ).pipe(
      Layer.provideMerge(layerOrchestration),
      Layer.provide(
        Layer.mergeAll(
          layerAdapters,
          Layer.mock(ProviderMcp.ProviderMcp)({}),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([testProvider]),
            streamChanges: Stream.never,
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: (id) => Effect.succeedSome({ id, title: "Repo", workspaceRoot: cwd } as never),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          ServerSettings.layerTest(),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    );
    return { cwd, control, turns, sweeps, preparedRuns, layerTest };
  });

// A delegated child that fails on a usage limit is armed to continue at the reset. Its parent
// already has that failure as the task's result, or cancelled the task, so nothing waits for it:
// a resume would redo work the parent may have handed to another delegate.
it.effect.each([
  { cancel: "after its limit", cancelStatus: "failed" },
  { cancel: "as its limit lands", cancelStatus: "cancel_requested" },
  { cancel: "never", cancelStatus: null },
] as const)(
  "a delegated child whose task is cancelled $cancel does not resume at the reset",
  ({ cancel, cancelStatus }) =>
    Effect.gen(function* () {
      const { cwd, control, turns, sweeps, layerTest } =
        yield* usageLimitHarness("task-cancel-usage-limit");

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const sweep = Effect.andThen(
          Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
          worker.drain(),
        );
        const parentThreadId = ThreadId.make("thread:task-cancel-limit-parent");
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        const turnRunning = () =>
          watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-parent"),
          threadId: parentThreadId,
          projectId: ProjectId.make("project:task-cancel-limit"),
          title: "Parent",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const parentRunning = yield* turnRunning();
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-parent"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:start-parent"),
          text: "Delegate a review",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(parentRunning);

        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
        const childRunning = yield* turnRunning();
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate"),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Review the change",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* worker.drain();
        yield* Fiber.join(childRunning);
        const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
        const childThreadId = task.childThreadId!;
        const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
        const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
          .providerTurns[0]!;

        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:task-cancel-limit"),
          requestNamespace: "provider-session:task-cancel-limit",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:task-cancel-limit",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const cancelTask = Effect.gen(function* () {
          const result = yield* service.cancelTask(scope, {
            taskId: task.id,
            clientRequestId: "cancel-task",
          });
          yield* worker.drain();
          return result.status;
        });

        const now = yield* DateTime.now;
        const childFailed = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === child.turn.runId &&
            event.payload.status === "failed",
        );
        const hitLimit = Effect.forEach(
          [
            {
              type: "provider_turn.updated",
              driver,
              providerTurn: { ...childTurn, status: "failed", completedAt: now },
            },
            {
              type: "turn.terminal",
              driver,
              providerThreadId: childTurn.providerThreadId,
              providerTurnId: childTurn.id,
              runOrdinal: child.turn.runOrdinal,
              failureItemOrdinal: 1,
              status: "failed",
              failure: {
                class: "usage_limit",
                message: "Claude usage limit reached.",
                code: null,
                retryable: null,
                resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
              },
              threadDisposition: "reusable",
            },
          ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
          (event) => Queue.offer(child.events, event),
          { discard: true },
        );
        let cancelled: string | null = null;
        if (cancel === "as its limit lands") {
          control.limitInFlight = hitLimit;
          cancelled = yield* cancelTask;
        } else {
          yield* hitLimit;
        }
        yield* Fiber.join(childFailed);
        yield* worker.drain();

        // The sweep runs every few seconds, so it arms the child before a parent reacts.
        yield* sweep;
        if (cancel === "after its limit") cancelled = yield* cancelTask;
        assert.equal(cancelled, cancelStatus);

        yield* TestClock.adjust("1 minute");
        yield* sweep;
        const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
        assert.deepEqual(
          childAfter.messages.flatMap((message) => (message.role === "user" ? [message.text] : [])),
          ["Review the change"],
        );
      }).pipe(Effect.provide(layerTest));
    }),
);

// AB#7834: a delegate stopped on a usage limit, its parent did the work again, and a repair job
// later resumed the stopped delegate on another provider and redid an hour of work.
it.effect("a task its parent delegated again stays stopped whoever resumes it", () =>
  Effect.gen(function* () {
    const { cwd, turns, sweeps, layerTest } = yield* usageLimitHarness("delegated-work-key");

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sweep = Effect.andThen(
        Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
        worker.drain(),
      );
      const projectId = ProjectId.make("project:work-key");
      const parentThreadId = ThreadId.make("thread:work-key-parent");
      const scopeKey = "implement:auto-roster";
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      const turnRunning = () =>
        watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        );
      const parent = orchestrator.getThreadProjection(parentThreadId);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-parent"),
        threadId: parentThreadId,
        projectId,
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const parentRunning = yield* turnRunning();
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:start-parent"),
        text: "Land the roster change",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(parentRunning);
      const parentRun = (yield* parent).runs[0]!;
      const delegate = (name: string) =>
        orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(name),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Implement the roster change",
          scopeKey,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });

      const childRunning = yield* turnRunning();
      yield* delegate("delegate");
      yield* worker.drain();
      yield* Fiber.join(childRunning);
      const stalled = (yield* parent).subagents[0]!;
      const childThreadId = stalled.childThreadId!;
      const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
      // The server holds one live task per work key, whichever caller delegates it.
      const twice = yield* delegate("delegate-twice").pipe(Effect.flip);
      assert.include(String(twice.cause), "still running");
      assert.lengthOf((yield* parent).subagents, 1);

      const childTurn = (yield* orchestrator.getThreadProjection(childThreadId)).providerTurns[0]!;
      const now = yield* DateTime.now;
      const childFailed = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === child.turn.runId &&
          event.payload.status === "failed",
      );
      yield* Effect.forEach(
        [
          {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...childTurn, status: "failed", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver,
            providerThreadId: childTurn.providerThreadId,
            providerTurnId: childTurn.id,
            runOrdinal: child.turn.runOrdinal,
            failureItemOrdinal: 1,
            status: "failed",
            failure: {
              class: "usage_limit",
              message: "Claude usage limit reached.",
              code: null,
              retryable: null,
              resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
            },
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
        (event) => Queue.offer(child.events, event),
        { discard: true },
      );
      yield* Fiber.join(childFailed);
      yield* worker.drain();
      // The parent receives the usage-limit failure as the task's result (AB#7835), so the task
      // has ended and can be replaced under the same key even though the sweep armed recovery.
      yield* sweep;
      yield* orchestrator.recoverDelegatedTasks;
      assert.equal((yield* parent).subagents[0]?.status, "failed");

      // The parent's agent does the work again under the same key.
      yield* delegate("delegate-again");
      yield* worker.drain();
      const redo = (yield* parent).subagents.find((task) => task.id !== stalled.id)!;
      assert.equal(
        (yield* parent).subagents.find((task) => task.id === stalled.id)?.replacedByTaskId,
        redo.id,
      );

      const childTurns = () => turns.filter((entry) => entry.turn.threadId === childThreadId);
      const turnsBefore = childTurns().length;
      // Chat Doctor's resume names the run it saw stop (t3_thread_send's continuationOfRunId).
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("doctor-resume"),
        threadId: childThreadId,
        messageId: MessageId.make("message:doctor-resume"),
        senderThreadId: ThreadId.make("thread:chat-doctor"),
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        manualContinuationOfRunId: child.turn.runId,
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();
      yield* TestClock.adjust("1 minute");
      yield* sweep;

      const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
      assert.deepEqual(
        {
          providerTurns: childTurns().length - turnsBefore,
          runs: childAfter.runs.map((run) => run.id),
          notice: childAfter.turnItems.some(
            (item) =>
              item.type === "system_notice" &&
              item.message ===
                "Not resumed: the chat that delegated this work started a newer task for it.",
          ),
        },
        { providerTurns: 0, runs: [child.turn.runId], notice: true },
      );
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect("a live keyed task blocks replacement until cancelled, then fences stale resumes", () =>
  Effect.gen(function* () {
    const { cwd, control, turns, layerTest } = yield* usageLimitHarness("live-keyed-cancel");

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const projectId = ProjectId.make("project:live-keyed-cancel");
      const parentThreadId = ThreadId.make("thread:live-keyed-cancel-parent");
      const scopeKey = "implement:live-cancel";
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      const turnRunning = () =>
        watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        );
      const parent = orchestrator.getThreadProjection(parentThreadId);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-parent"),
        threadId: parentThreadId,
        projectId,
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const parentRunning = yield* turnRunning();
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:start-parent"),
        text: "Run keyed work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(parentRunning);
      const parentRun = (yield* parent).runs[0]!;
      const delegate = (name: string) =>
        orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(name),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Implement keyed work",
          scopeKey,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });

      const childRunning = yield* turnRunning();
      yield* delegate("delegate-first");
      yield* worker.drain();
      yield* Fiber.join(childRunning);
      const first = (yield* parent).subagents[0]!;
      const childThreadId = first.childThreadId!;
      const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
      const childTurn = (yield* orchestrator.getThreadProjection(childThreadId)).providerTurns[0]!;

      // While live, a second delegation for the same key is refused.
      const blocked = yield* delegate("delegate-while-live").pipe(Effect.flip);
      assert.include(String(blocked.cause), "still running");

      // Cancelling the live task ends it so a replacement can acquire the key.
      const now = yield* DateTime.now;
      const childInterrupted = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === child.turn.runId &&
          event.payload.status === "interrupted",
      );
      control.limitInFlight = Effect.forEach(
        [
          {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...childTurn, status: "interrupted", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver,
            providerThreadId: childTurn.providerThreadId,
            providerTurnId: childTurn.id,
            runOrdinal: child.turn.runOrdinal,
            status: "interrupted",
            failure: null,
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
        (event) => Queue.offer(child.events, event),
        { discard: true },
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:live-keyed-cancel"),
        requestNamespace: "provider-session:live-keyed-cancel",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:live-keyed-cancel",
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const cancelResult = yield* service.cancelTask(scope, {
        taskId: first.id,
        clientRequestId: "cancel-live-task",
      });
      yield* worker.drain();
      assert.equal(cancelResult.status, "cancel_requested");
      yield* Fiber.join(childInterrupted);
      yield* worker.drain();
      yield* orchestrator.recoverDelegatedTasks;

      yield* delegate("delegate-replacement");
      yield* worker.drain();
      const replacement = (yield* parent).subagents.find((task) => task.id !== first.id)!;
      assert.equal(
        (yield* parent).subagents.find((task) => task.id === first.id)?.replacedByTaskId,
        replacement.id,
      );

      // A stale resume of the cancelled-and-replaced task runs zero provider turns.
      const turnsBefore = turns.filter((entry) => entry.turn.threadId === childThreadId).length;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("resume-cancelled"),
        threadId: childThreadId,
        messageId: MessageId.make("message:resume-cancelled"),
        senderThreadId: ThreadId.make("thread:chat-doctor"),
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        manualContinuationOfRunId: child.turn.runId,
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();
      assert.equal(
        turns.filter((entry) => entry.turn.threadId === childThreadId).length - turnsBefore,
        0,
      );
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect(
  "MCP delegateTask returns the replacement task and prepares its worktree when replacing a stopped keyed task",
  () =>
    Effect.gen(function* () {
      const { cwd, turns, preparedRuns, layerTest } = yield* usageLimitHarness("mcp-replace-keyed");

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const projectId = ProjectId.make("project:mcp-replace-keyed");
        const parentThreadId = ThreadId.make("thread:mcp-replace-keyed-parent");
        const scopeKey = "implement:mcp-replace";
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        const turnRunning = () =>
          watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-parent"),
          threadId: parentThreadId,
          projectId,
          title: "Parent",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const parentRunning = yield* turnRunning();
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-parent"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:start-parent"),
          text: "Delegate keyed work through MCP",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(parentRunning);

        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-replace-keyed"),
          requestNamespace: "provider-session:mcp-replace-keyed",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-replace-keyed",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        const committedFirst = yield* watch((event) => event.type === "subagent.updated");
        const childRunning = yield* turnRunning();
        const firstFiber = yield* service
          .delegateTask(scope, {
            task: "First keyed attempt",
            mode: "async",
            scopeKey,
            clientRequestId: "mcp-replace-first",
          })
          .pipe(Effect.forkChild);
        yield* Fiber.join(committedFirst);
        yield* worker.drain();
        yield* Fiber.join(childRunning);
        const first = yield* Fiber.join(firstFiber);

        const childThreadId = first.childThreadId!;
        const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
        const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
          .providerTurns[0]!;
        const now = yield* DateTime.now;
        const childFailed = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === child.turn.runId &&
            event.payload.status === "failed",
        );
        yield* Effect.forEach(
          [
            {
              type: "provider_turn.updated",
              driver,
              providerTurn: { ...childTurn, status: "failed", completedAt: now },
            },
            {
              type: "turn.terminal",
              driver,
              providerThreadId: childTurn.providerThreadId,
              providerTurnId: childTurn.id,
              runOrdinal: child.turn.runOrdinal,
              failureItemOrdinal: 1,
              status: "failed",
              failure: {
                class: "usage_limit",
                message: "Claude usage limit reached.",
                code: null,
                retryable: null,
                resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
              },
              threadDisposition: "reusable",
            },
          ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
          (event) => Queue.offer(child.events, event),
          { discard: true },
        );
        yield* Fiber.join(childFailed);
        yield* worker.drain();
        yield* orchestrator.recoverDelegatedTasks;

        // Replacing the failed keyed task through MCP with isolation: "worktree" must return
        // the new task handle and trigger worktree preparation for the new child run.
        const secondFiber = yield* service
          .delegateTask(scope, {
            task: "Replacement keyed attempt",
            mode: "async",
            scopeKey,
            isolation: "worktree",
            clientRequestId: "mcp-replace-second",
          })
          .pipe(Effect.forkChild);
        const prepared = yield* Queue.take(preparedRuns);
        yield* orchestrator.dispatch({
          type: "prepared-run.release",
          commandId: CommandId.make("release-replacement-worktree"),
          threadId: prepared.threadId,
          runId: prepared.runId,
        });
        yield* worker.drain();
        const second = yield* Fiber.join(secondFiber);
        assert.notEqual(second.taskId, first.taskId);
        assert.notEqual(second.childThreadId, first.childThreadId);
        assert.equal(second.status, "running");
        assert.equal(second.workState, "working");
        assert.equal(prepared.threadId, second.childThreadId);
        const parentAfter = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.equal(
          parentAfter.subagents.find((task) => task.id === first.taskId)?.replacedByTaskId,
          second.taskId,
        );
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect(
  "replacing a completed keyed workflow participant is not rejected by EventSink's participant guard",
  () =>
    Effect.gen(function* () {
      const { cwd, turns, layerTest } = yield* usageLimitHarness("workflow-replace-keyed");

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projectId = ProjectId.make("project:workflow-replace-keyed");
        const parentThreadId = ThreadId.make("thread:workflow-replace-keyed-parent");
        const scopeKey = "workflow:round-1:p1";
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        const turnRunning = () =>
          watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-parent"),
          threadId: parentThreadId,
          projectId,
          title: "Parent",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const parentRunning = yield* turnRunning();
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-parent"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:start-parent"),
          text: "Run workflow participant",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(parentRunning);
        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;

        const declarerRunning = yield* turnRunning();
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("wf-declarer"),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Round 1 declarer",
          workflowParticipation: {
            participant: "p1",
            rounds: [
              {
                id: "round-1",
                participants: [
                  {
                    id: "p1",
                    targets: [{ driverKind: driver, model: modelSelection.model }],
                  },
                  {
                    id: "p2",
                    targets: [{ driverKind: driver, model: modelSelection.model }],
                  },
                ],
              },
            ],
          },
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* worker.drain();
        yield* Fiber.join(declarerRunning);
        const declarer = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;

        const childRunning = yield* turnRunning();
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("wf-first"),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Round 1 participant p2",
          scopeKey,
          workflowParticipation: {
            declaredBy: declarer.id,
            participant: "p2",
          },
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* worker.drain();
        yield* Fiber.join(childRunning);
        const first = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id !== declarer.id,
        )!;
        const childThreadId = first.childThreadId!;
        const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
        const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
          .providerTurns[0]!;
        const now = yield* DateTime.now;
        const childCompleted = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === child.turn.runId &&
            event.payload.status === "completed",
        );
        yield* Effect.forEach(
          [
            {
              type: "provider_turn.updated",
              driver,
              providerTurn: { ...childTurn, status: "completed", completedAt: now },
            },
            {
              type: "turn.terminal",
              driver,
              providerThreadId: childTurn.providerThreadId,
              providerTurnId: childTurn.id,
              runOrdinal: child.turn.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            },
          ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
          (event) => Queue.offer(child.events, event),
          { discard: true },
        );
        yield* Fiber.join(childCompleted);
        yield* worker.drain();
        yield* orchestrator.recoverDelegatedTasks;

        // Re-delegating the same scopeKey without workflowParticipation must succeed rather than
        // re-validating the replaced task's workflowParticipation inside EventSink.
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("wf-replacement"),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Redo work under same scopeKey",
          scopeKey,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const parentAfter = yield* orchestrator.getThreadProjection(parentThreadId);
        const replacement = parentAfter.subagents.find(
          (task) => task.id !== declarer.id && task.id !== first.id,
        )!;
        assert.equal(
          parentAfter.subagents.find((task) => task.id === first.id)?.replacedByTaskId,
          replacement.id,
        );
      }).pipe(Effect.provide(layerTest));
    }),
);

// task_cancel promises to stop the task's queued turns in its child thread. A follow-up the
// parent queued there with t3_thread_send is one of them, and a held leftover blocks
// "Turn into project" as unfinished work.
it.effect("task_cancel cancels the follow-up its parent queued in the child", () =>
  Effect.gen(function* () {
    const { cwd, control, turns, layerTest } = yield* usageLimitHarness(
      "task-cancel-queued-follow-up",
    );

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const parentThreadId = ThreadId.make("thread:task-cancel-follow-up-parent");
      const turnRunning = () =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-parent"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:task-cancel-follow-up"),
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const parentRunning = yield* turnRunning();
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:start-parent"),
        text: "Delegate a long task",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(parentRunning);

      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      const childRunning = yield* turnRunning();
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Run sleep 150",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();
      yield* Fiber.join(childRunning);
      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      const childThreadId = task.childThreadId!;
      const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
      const childTurn = (yield* orchestrator.getThreadProjection(childThreadId)).providerTurns[0]!;
      const now = yield* DateTime.now;
      // The provider confirms Stop by ending its turn.
      control.limitInFlight = Effect.forEach(
        [
          {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...childTurn, status: "interrupted", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver,
            providerThreadId: childTurn.providerThreadId,
            providerTurnId: childTurn.id,
            runOrdinal: child.turn.runOrdinal,
            status: "interrupted",
            failure: null,
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
        (event) => Queue.offer(child.events, event),
        { discard: true },
      );

      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:task-cancel-follow-up"),
        requestNamespace: "provider-session:task-cancel-follow-up",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:task-cancel-follow-up",
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const sent = yield* service.sendToThread(scope, {
        threadId: childThreadId,
        message: "Also check the logs",
        mode: "queue",
        clientRequestId: "queue-follow-up",
      });
      yield* worker.drain();
      assert.equal(sent.status, "queued");

      const cancelled = yield* service.cancelTask(scope, {
        taskId: task.id,
        clientRequestId: "cancel-task",
      });
      yield* worker.drain();
      assert.equal(cancelled.status, "cancel_requested");

      const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
      assert.equal(
        childAfter.runs.find((run) => run.id === child.turn.runId)?.status,
        "interrupted",
      );
      const followUp = childAfter.runs.find((run) => run.id === sent.runId)!;
      assert.equal(followUp.status, "cancelled");
      assert.isFalse(Orchestrator.threadHasUnfinishedWork(childAfter));
    }).pipe(Effect.provide(layerTest));
  }),
);
