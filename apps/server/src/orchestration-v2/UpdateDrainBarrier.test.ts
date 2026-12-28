import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  orchestrationV2RunAwaitsMemory,
  type OrchestrationV2RestartHold,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as SubscriptionRef from "effect/SubscriptionRef";

import * as UpdateDrain from "../cloud/updateDrain.ts";
import { bootId } from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { seedLiveParent as seedLiveParentThread } from "./testkit/LiveParentThread.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for update drain barrier tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

class OfferQueue extends Context.Service<
  OfferQueue,
  Queue.Queue<ProviderContinuationRequests.ProviderContinuationRequest>
>()("t3/orchestration-v2/UpdateDrainBarrier.test/OfferQueue") {}

const acquireDrain = (
  drain: SubscriptionRef.SubscriptionRef<UpdateDrain.DrainState>,
  holds: UpdateDrain.DrainHolds = "everything",
) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* UpdateDrain.drainUntilClosed(holds).pipe(
      Scope.provide(scope),
      Effect.provideService(UpdateDrain.UpdateDrain, drain),
    );
    return scope;
  });

const releaseDrain = (scope: Scope.Closeable) => Scope.close(scope, Exit.void);

const makeLayerTest = (customAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = adapter) => {
  const layerDrain = UpdateDrain.layer;
  const layerOffers = Layer.effect(
    OfferQueue,
    Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>(),
  );
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerReplay = ProviderReplayHarness.layerWithRegistry(
    { name: "update-drain-barrier" },
    ProviderAdapterRegistry.layerFromAdapters([customAdapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerRecovery = ProviderRuntimeRecoveryService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerReplay, IdAllocator.layer, ServerSettings.layerTest(), layerDrain),
    ),
  );
  return Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    layerReplay,
    layerRecovery,
  ).pipe(
    Layer.provide(
      Layer.effect(
        ProviderContinuationRequests.ProviderContinuationRequests,
        OfferQueue.pipe(
          Effect.map((offers) => ({
            offer: (request: ProviderContinuationRequests.ProviderContinuationRequest) =>
              Queue.offer(offers, request).pipe(Effect.asVoid),
            take: Effect.never,
          })),
        ),
      ),
    ),
    Layer.provideMerge(layerOffers),
    Layer.provideMerge(layerDrain),
  );
};

const seedLiveParent = (name: string) => seedLiveParentThread({ name, driver, modelSelection });

const threadCreateCommand = (name: string) =>
  ({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:create:${name}`),
    threadId: ThreadId.make(`thread:${name}`),
    projectId: ProjectId.make(`project:${name}`),
    title: name,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  }) as const;

const createIdleThread = Effect.fn("test.updateDrainBarrier.createIdleThread")(function* (
  name: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const command = threadCreateCommand(name);
  yield* orchestrator.dispatch(command);
  return command.threadId;
});

const waitForRunStarting = Effect.fn("test.updateDrainBarrier.waitForRunStarting")(function* (
  threadId: ThreadId,
  runId: RunId,
) {
  const eventSink = yield* EventSink.EventSinkV2;
  const updated = yield* eventSink.stream({ threadId, eventType: "run.updated" }).pipe(
    Stream.filter(
      (stored) =>
        stored.event.type === "run.updated" &&
        stored.event.payload.id === runId &&
        stored.event.payload.status === "starting",
    ),
    Stream.runHead,
  );
  assert.isTrue(Option.isSome(updated));
});

it.effect("queues new user turns on an idle thread during drain and starts them when cleared", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const drain = yield* UpdateDrain.UpdateDrain;
    const threadId = yield* createIdleThread("user-turn-drain");

    const lease = yield* acquireDrain(drain);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:msg:user-turn-drain"),
      threadId,
      messageId: MessageId.make("message:user-turn-drain"),
      text: "Hello during update drain",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
      modelSelection,
    });

    const whileDraining = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(whileDraining.runs.length, 1);
    const queuedRun = whileDraining.runs[0]!;
    assert.equal(queuedRun.status, "queued");
    assert.equal(queuedRun.queueHeldByUpdateDrain, true);
    assert.equal(queuedRun.queueHeld, undefined);

    const promoted = yield* Effect.forkChild(waitForRunStarting(threadId, queuedRun.id), {
      startImmediately: true,
    });
    yield* releaseDrain(lease);
    yield* Fiber.join(promoted);

    const afterDrain = yield* orchestrator.getThreadProjection(threadId);
    const startedRun = afterDrain.runs.find((candidate) => candidate.id === queuedRun.id);
    assert.equal(startedRun?.status, "starting");
    assert.equal(startedRun?.queueHeldByUpdateDrain, undefined);
    assert.equal(startedRun?.queueHeld, undefined);
  }).pipe(Effect.provide(makeLayerTest())),
);

it.effect("starts a person's message during an automatic update's drain but holds an agent's", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const drain = yield* UpdateDrain.UpdateDrain;
    const personThreadId = yield* createIdleThread("person-turn-automatic-drain");
    const agentThreadId = yield* createIdleThread("agent-turn-automatic-drain");

    const lease = yield* acquireDrain(drain, "automatic");
    for (const [threadId, createdBy, creationSource] of [
      [personThreadId, "user", "web"],
      [agentThreadId, "agent", "mcp"],
    ] as const) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:msg:${threadId}`),
        threadId,
        messageId: MessageId.make(`message:${threadId}`),
        text: "Hello during an automatic update's drain",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy,
        creationSource,
        modelSelection,
      });
    }

    const [personRun] = (yield* orchestrator.getThreadProjection(personThreadId)).runs;
    assert.notEqual(personRun?.status, "queued");
    assert.equal(personRun?.queueHeldByUpdateDrain, undefined);
    const [agentRun] = (yield* orchestrator.getThreadProjection(agentThreadId)).runs;
    assert.equal(agentRun?.status, "queued");
    assert.equal(agentRun?.queueHeldByUpdateDrain, true);

    for (const [name, createdBy, creationSource, scheduledTaskId, expected] of [
      ["web", "user", "web", undefined, "preparing"],
      ["mobile", "user", "mobile", undefined, "preparing"],
      ["scheduled", "user", "web", ScheduledTaskId.make("daily"), "queued"],
      ["agent", "agent", "mcp", undefined, "queued"],
    ] as const) {
      const command = threadCreateCommand(`first-message-${name}`);
      const { storedEvents } = yield* orchestrator.dispatch({
        ...command,
        createdBy,
        creationSource,
        initialMessage: {
          messageId: MessageId.make(`message:${command.threadId}`),
          text: "Prepare my workspace",
          attachments: [],
          scheduledTaskId,
          workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
        },
      });
      // A later queue wake can mask a hold that the launch already reported to the client.
      const created = storedEvents
        .map(({ event }) => event)
        .find((event) => event.type === "run.created");
      assert.equal(created?.payload.status, expected, name);
      const [run] = (yield* orchestrator.getThreadProjection(command.threadId)).runs;
      assert.equal(run?.status, expected, name);
    }
    yield* releaseDrain(lease);
  }).pipe(Effect.provide(makeLayerTest())),
);

it.effect("starts a person's held message when a manual drain ends inside an automatic one", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const drain = yield* UpdateDrain.UpdateDrain;
    const threadId = yield* createIdleThread("person-turn-nested-drain");

    const automaticLease = yield* acquireDrain(drain, "automatic");
    const manualLease = yield* acquireDrain(drain, "everything");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:msg:person-turn-nested-drain"),
      threadId,
      messageId: MessageId.make("message:person-turn-nested-drain"),
      text: "Hello during a manual drain",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
      modelSelection,
    });
    const [heldRun] = (yield* orchestrator.getThreadProjection(threadId)).runs;
    assert.equal(heldRun?.queueHeldByUpdateDrain, true);

    const promoted = yield* Effect.forkChild(waitForRunStarting(threadId, heldRun!.id), {
      startImmediately: true,
    });
    yield* releaseDrain(manualLease);
    yield* Fiber.join(promoted);
    assert.isTrue(yield* UpdateDrain.isDrainingRef(drain));
    yield* releaseDrain(automaticLease);
  }).pipe(Effect.provide(makeLayerTest())),
);

it.effect(
  "holds idle-thread command completion wakes during drain and delivers them when cleared",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const offers = yield* OfferQueue;
      const drain = yield* UpdateDrain.UpdateDrain;
      const parent = yield* seedLiveParent("command-wake-drain");

      yield* orchestrator.dispatch({
        type: "delegated_task.command.request",
        commandId: CommandId.make("command:cmd-req:command-wake-drain"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        title: "Checks",
        driver: ProviderDriverKind.make("command"),
        providerInstanceId: instanceId,
        command: {
          command: "vp run check:changed",
          cwd: "/repo",
          logPath: "/tmp/checks.log",
          timeoutMinutes: 60,
        },
      });
      const task = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents[0]!;

      // Settle the parent run so the thread is idle when the command finishes.
      const beforeSettle = yield* orchestrator.getThreadProjection(parent.threadId);
      const parentRun = beforeSettle.runs.find((candidate) => candidate.id === parent.runId)!;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        commandId: CommandId.make("command:settle-parent:command-wake-drain"),
        events: [
          {
            id: EventId.make("event:settle-parent-run:command-wake-drain"),
            type: "run.updated",
            threadId: parent.threadId,
            runId: parent.runId,
            nodeId: parent.rootNodeId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...parentRun, status: "completed", completedAt: now },
          },
        ],
      });

      const lease = yield* acquireDrain(drain);
      yield* orchestrator.dispatch({
        type: "delegated_task.command.complete",
        commandId: CommandId.make("command:cmd-complete:command-wake-drain"),
        parentThreadId: parent.threadId,
        taskId: task.id,
        status: "completed",
        result: "All checks passed.",
      });

      // The completion is recorded on the parent, but no wake is offered while draining.
      const settled = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents.find(
        (candidate) => candidate.id === task.id,
      );
      assert.equal(settled?.status, "completed");
      assert.equal(yield* Queue.size(offers), 0);

      // Clearing drain triggers recoverDelegatedTasks and offers the wake.
      yield* releaseDrain(lease);
      const offered = yield* Queue.take(offers);
      assert.equal(offered.threadId, parent.threadId);
    }).pipe(Effect.provide(makeLayerTest())),
);

it.effect(
  "bypasses drain for mode=wait delegations while queueing mode=async delegations until drain clears",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const drain = yield* UpdateDrain.UpdateDrain;
      const parent = yield* seedLiveParent("delegation-deadlock");

      const lease = yield* acquireDrain(drain);

      // mode: "wait" uses completionWake: "settled_only" (or omitted) — must start immediately so
      // the running parent turn waiting on it cannot deadlock.
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:delegate-wait"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Finish blocking check",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "settled_only",
      });

      // mode: "async" uses completionWake: "always" — parent does not block on it, so queue under drain.
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:delegate-async"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Background async work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
      });

      const parentProjection = yield* orchestrator.getThreadProjection(parent.threadId);
      const waitTask = parentProjection.subagents.find(
        (candidate) => candidate.completionWake === "settled_only",
      );
      const asyncTask = parentProjection.subagents.find(
        (candidate) => candidate.completionWake === "always",
      );
      assert.isNotNull(waitTask?.childThreadId);
      assert.isNotNull(asyncTask?.childThreadId);

      const waitChild = yield* orchestrator.getThreadProjection(waitTask!.childThreadId!);
      assert.equal(waitChild.runs[0]?.status, "starting");
      assert.equal(waitChild.runs[0]?.queueHeldByUpdateDrain, undefined);

      const asyncChild = yield* orchestrator.getThreadProjection(asyncTask!.childThreadId!);
      const asyncRun = asyncChild.runs[0]!;
      assert.equal(asyncRun.status, "queued");
      assert.equal(asyncRun.queueHeldByUpdateDrain, true);
      assert.equal(asyncRun.queueHeld, undefined);

      const asyncPromoted = yield* Effect.forkChild(
        waitForRunStarting(asyncTask!.childThreadId!, asyncRun.id),
        { startImmediately: true },
      );
      yield* releaseDrain(lease);
      yield* Fiber.join(asyncPromoted);

      const asyncAfter = yield* orchestrator.getThreadProjection(asyncTask!.childThreadId!);
      assert.equal(asyncAfter.runs[0]?.status, "starting");
      assert.equal(asyncAfter.runs[0]?.queueHeldByUpdateDrain, undefined);
    }).pipe(Effect.provide(makeLayerTest())),
);

it.effect("a chat waits for the update alone once its delegated child finished under it", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const drain = yield* UpdateDrain.UpdateDrain;
    const parent = yield* seedLiveParent("held-by-update");
    const waits = Effect.gen(function* () {
      const records = yield* orchestrator.getThreadRecords(parent.threadId, [
        "runs",
        "subagents",
        "providerThreads",
      ]);
      const draining = yield* UpdateDrain.isDrainingRef(drain);
      return yield* ThreadManagementService.waitsForMachine(orchestrator, records, {
        update: draining,
        memory: draining,
      });
    });
    const complete = Effect.fnUntraced(function* (threadId: ThreadId) {
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        commandId: CommandId.make(`command:complete:${threadId}`),
        events: [
          {
            id: EventId.make(`event:complete:${threadId}`),
            type: "run.updated",
            threadId,
            runId: run.id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });
    });

    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make("command:delegate-held-by-update"),
      parentThreadId: parent.threadId,
      parentRunId: parent.runId,
      parentNodeId: parent.rootNodeId,
      task: "Review the change",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
    });
    const [task] = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents;
    const lease = yield* acquireDrain(drain, "automatic");
    assert.isFalse(yield* waits, "its own turn runs");
    yield* complete(parent.threadId);
    assert.isFalse(yield* waits, "its child works");

    const childEnded = yield* eventSink
      .stream({ threadId: parent.threadId, eventType: "subagent.updated" })
      .pipe(
        Stream.filter(
          ({ event }) => event.type === "subagent.updated" && event.payload.status === "completed",
        ),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
    yield* complete(task!.childThreadId!);
    yield* Fiber.join(childEnded);
    assert.isTrue(yield* waits, "its child's result waits for the update");

    yield* releaseDrain(lease);
    assert.isFalse(yield* waits, "its child's result is on its way");
  }).pipe(Effect.provide(makeLayerTest())),
);

it.effect(
  "a mode=async delegation asked for while memory is short waits for memory through a drain's end",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const drain = yield* UpdateDrain.UpdateDrain;
      const parent = yield* seedLiveParent("delegation-memory-drain");
      const delegate = (task: string, waitForMemory: boolean) =>
        orchestrator.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make(`command:delegate:${task}`),
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          task,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          ...(waitForMemory ? { waitForMemory: true as const } : {}),
        });
      const childRun = (task: string) =>
        Effect.gen(function* () {
          const subagents = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents;
          const childThreadId = subagents.find(
            (candidate) => candidate.prompt === task,
          )!.childThreadId!;
          return {
            threadId: childThreadId,
            run: (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!,
          };
        });

      const lease = yield* acquireDrain(drain);
      yield* delegate("Waits for memory", true);
      // Held only by the drain: its start after the drain shows the drain's end was handled.
      yield* delegate("Held by the drain", false);
      const waiting = yield* childRun("Waits for memory");
      const heldByDrain = yield* childRun("Held by the drain");
      const drainEnded = yield* Effect.forkChild(
        waitForRunStarting(heldByDrain.threadId, heldByDrain.run.id),
        { startImmediately: true },
      );
      yield* releaseDrain(lease);
      yield* Fiber.join(drainEnded);

      const after = (yield* childRun("Waits for memory")).run;
      assert.equal(waiting.run.queueHeldByUpdateDrain, undefined);
      assert.isTrue(orchestrationV2RunAwaitsMemory(after));
    }).pipe(Effect.provide(makeLayerTest())),
);

it.effect.each(["drain", "memory"] as const)(
  "a review waiting for %s across a restart begins setup under the new server",
  (hold) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const drain = yield* UpdateDrain.UpdateDrain;
      const parent = yield* seedLiveParent("review-restart");
      const lease = yield* acquireDrain(drain);
      const head = "b".repeat(40);
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:held-review"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Review the change",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        ...(hold === "memory" ? { waitForMemory: true as const } : {}),
        workspaceStrategy: { type: "worktree", baseRef: head },
        review: { head },
        reviewEvidence: { subject: { head } },
      });
      const [task] = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents;
      const threadId = task!.childThreadId!;
      const [held] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.isDefined(held?.reviewSetup);
      assert.isTrue(
        hold === "memory" ? orchestrationV2RunAwaitsMemory(held!) : held?.queueHeldByUpdateDrain,
      );
      const runId = held!.id;
      yield* eventSink.write({
        commandId: CommandId.make("command:old-boot"),
        events: [
          {
            id: EventId.make("event:old-boot"),
            type: "run.updated",
            threadId,
            runId,
            providerInstanceId: instanceId,
            occurredAt: yield* DateTime.now,
            payload: {
              ...held!,
              reviewSetup: { ...held!.reviewSetup!, bootId: "previous-server" },
            },
          },
        ],
      });
      const promoted = yield* eventSink.stream({ threadId, eventType: "run.updated" }).pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.id === runId &&
            event.payload.status === "preparing" &&
            !orchestrationV2RunAwaitsMemory(event.payload),
        ),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* releaseDrain(lease);
      if (hold === "memory")
        yield* orchestrator.dispatch({
          type: "run.memory-admit",
          commandId: CommandId.make("command:admit-review"),
          threadId,
          runId,
        });
      yield* Fiber.join(promoted);
      const [admitted] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.equal(admitted?.reviewSetup?.head, head);
      assert.equal(admitted?.reviewSetup?.bootId, bootId);
      assert.isFalse(admitted?.reviewSetup?.ready);
      yield* orchestrator.dispatch({
        type: "prepared-run.progress",
        commandId: CommandId.make("command:review-progress"),
        threadId,
        runId,
        phase: "setup",
        reviewSetupId: admitted!.reviewSetup!.id,
      });
    }).pipe(Effect.provide(makeLayerTest())),
);

it.effect(
  "startup reconciliation leaves runs queued solely by update drain unheld so they start after restart",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const drain = yield* UpdateDrain.UpdateDrain;
      const threadId = yield* createIdleThread("drain-reconcile-startup");

      const lease = yield* acquireDrain(drain);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:drain-reconcile-startup"),
        threadId,
        messageId: MessageId.make("message:drain-reconcile-startup"),
        text: "Queued right before clean drained restart",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
        modelSelection,
      });

      const beforeReconcile = yield* orchestrator.getThreadProjection(threadId);
      const queuedRun = beforeReconcile.runs[0]!;
      assert.equal(queuedRun.status, "queued");
      assert.equal(queuedRun.queueHeldByUpdateDrain, true);
      assert.equal(queuedRun.queueHeld, undefined);

      // Reconcile as if the new server process just booted after a clean drained shutdown.
      yield* recovery.reconcile("startup");

      const afterReconcile = yield* orchestrator.getThreadProjection(threadId);
      const reconciledRun = afterReconcile.runs[0]!;
      assert.equal(reconciledRun.status, "queued");
      assert.equal(reconciledRun.queueHeld, undefined);
      assert.equal(reconciledRun.queueHeldByRestart, undefined);
      assert.equal(reconciledRun.queueHeldByUpdateDrain, true);

      // Clean up the lease before test finishes.
      yield* releaseDrain(lease);
    }).pipe(Effect.provide(makeLayerTest())),
);

it.effect("restartHold and watchRestartHold reactively reflect draining state", () =>
  Effect.gen(function* () {
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const drain = yield* UpdateDrain.UpdateDrain;

    const initial = yield* recovery.restartHold;
    assert.equal(initial.draining, undefined);

    const observed = yield* Queue.unbounded<OrchestrationV2RestartHold>();
    const subscribed = yield* Deferred.make<void>();
    const watcher = yield* recovery.watchRestartHold.pipe(
      Stream.tap((hold) =>
        Deferred.succeed(subscribed, undefined).pipe(Effect.andThen(Queue.offer(observed, hold))),
      ),
      Stream.runDrain,
      Effect.forkChild,
    );

    yield* Deferred.await(subscribed);
    const first = yield* Queue.take(observed);
    assert.equal(first.draining, undefined);

    const lease = yield* acquireDrain(drain);
    const whileDraining = yield* Queue.take(observed);
    assert.equal(whileDraining.draining, true);
    assert.equal((yield* recovery.restartHold).draining, true);

    yield* releaseDrain(lease);
    const afterClear = yield* Queue.take(observed);
    assert.equal(afterClear.draining, undefined);
    assert.equal((yield* recovery.restartHold).draining, undefined);

    yield* Fiber.interrupt(watcher);
  }).pipe(Effect.provide(makeLayerTest())),
);

it.effect(
  "defer_start with workspaceStrategy queues under drain and promotes into preparing + workspace.prepare when drain clears",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const drain = yield* UpdateDrain.UpdateDrain;
      const threadId = yield* createIdleThread("drain-defer-start");

      const lease = yield* acquireDrain(drain);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:drain-defer-start"),
        threadId,
        messageId: MessageId.make("message:drain-defer-start"),
        text: "Prepare a worktree once drain clears",
        attachments: [],
        dispatchMode: {
          type: "defer_start",
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
        createdBy: "user",
        creationSource: "web",
        modelSelection,
      });

      const whileDraining = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(whileDraining.runs[0]?.status, "queued");
      assert.equal(whileDraining.runs[0]?.queueHeldByUpdateDrain, true);
      assert.equal(whileDraining.runs[0]?.workspacePreparation?.type, "worktree");

      const subscribed = yield* Deferred.make<void>();
      const promoted = yield* eventSink.stream({ threadId }).pipe(
        Stream.tap(({ event }) =>
          event.type === "run.created" ? Deferred.succeed(subscribed, undefined) : Effect.void,
        ),
        Stream.filter(
          ({ event }) => event.type === "run.updated" && event.payload.status === "preparing",
        ),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);
      yield* releaseDrain(lease);
      yield* Fiber.join(promoted);

      const afterClear = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(afterClear.runs[0]?.status, "preparing");
      assert.equal(afterClear.runs[0]?.queueHeldByUpdateDrain, undefined);
      const claimed = yield* outbox.claimNext({ workerId: "test-drain-defer" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isSome(claimed)) {
        assert.equal(claimed.value.request.type, "workspace.prepare");
        assert.equal(
          claimed.value.request.type === "workspace.prepare" ? claimed.value.request.runId : null,
          afterClear.runs[0]?.id,
        );
      }
    }).pipe(Effect.provide(makeLayerTest())),
);

it.effect(
  "drain waits for an in-flight Orchestrator dispatch to commit before reading restartHold (no TOCTOU race)",
  () =>
    Effect.gen(function* () {
      const capabilitiesEntered = yield* Deferred.make<void>();
      const releaseCapabilities = yield* Deferred.make<void>();
      let blockNextCapabilities = false;
      const pausingAdapter = {
        ...adapter,
        getCapabilities: () =>
          blockNextCapabilities
            ? Deferred.succeed(capabilitiesEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseCapabilities)),
                Effect.as(CodexProviderCapabilitiesV2),
              )
            : Effect.succeed(CodexProviderCapabilitiesV2),
      } as ProviderAdapter.ProviderAdapterV2["Service"];

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const drain = yield* UpdateDrain.UpdateDrain;
        const threadId = yield* createIdleThread("drain-toctou");

        blockNextCapabilities = true;
        const dispatchFiber = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:msg:drain-toctou"),
            threadId,
            messageId: MessageId.make("message:drain-toctou"),
            text: "Admitted just before drain arrives",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
            modelSelection,
          })
          .pipe(Effect.forkChild);

        yield* Deferred.await(capabilitiesEntered);

        const drainEntered = yield* Deferred.make<void>();
        const drainFiber = yield* UpdateDrain.whileDraining(
          Deferred.succeed(drainEntered, undefined).pipe(Effect.andThen(recovery.restartHold)),
          "everything",
        ).pipe(Effect.provideService(UpdateDrain.UpdateDrain, drain), Effect.forkChild);

        yield* Effect.yieldNow;
        assert.isFalse(yield* Deferred.isDone(drainEntered));

        yield* Deferred.succeed(releaseCapabilities, undefined);
        yield* Fiber.join(dispatchFiber);
        const hold = yield* Fiber.join(drainFiber);

        assert.isTrue(hold.draining === true);
        assert.isTrue(hold.runningTurns?.some((turn) => turn.threadId === threadId));
      }).pipe(Effect.provide(makeLayerTest(pausingAdapter)));
    }),
);

it.effect(
  "queue.resume during drain keeps queueHeldByUpdateDrain on every queued run and skips starting them",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const drain = yield* UpdateDrain.UpdateDrain;
      const threadId = yield* createIdleThread("drain-queue-resume");

      const lease = yield* acquireDrain(drain);
      for (const index of [1, 2] as const) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:msg:drain-queue-resume-${index}`),
          threadId,
          messageId: MessageId.make(`message:drain-queue-resume-${index}`),
          text: `Queued message ${index}`,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
          modelSelection,
        });
      }

      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("command:queue-resume:drain"),
        threadId,
      });

      const afterResume = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(afterResume.runs.length, 2);
      for (const run of afterResume.runs) {
        assert.equal(run.status, "queued");
        assert.equal(run.queueHeldByUpdateDrain, true);
      }

      yield* releaseDrain(lease);
    }).pipe(Effect.provide(makeLayerTest())),
);

it.effect("run.memory-admit is skipped while draining and leaves the run waiting for memory", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const drain = yield* UpdateDrain.UpdateDrain;
    const threadId = yield* createIdleThread("drain-memory-admit");
    const runId = RunId.make("run:drain-memory-admit");
    const now = yield* DateTime.now;

    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:drain-memory-admit:run"),
          type: "run.created",
          threadId,
          runId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            status: "starting",
            requestedAt: now,
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
            modelSelection,
            providerInstanceId: instanceId,
            providerThreadId: null,
            rootNodeId: null,
            activeAttemptId: null,
            userMessageId: MessageId.make("message:drain-memory-admit"),
            memoryAdmission: {
              waitingSince: now,
            },
          },
        },
      ],
    });

    const lease = yield* acquireDrain(drain);
    yield* orchestrator.dispatch({
      type: "run.memory-admit",
      commandId: CommandId.make("command:memory-admit:drain"),
      threadId,
      runId,
    });

    const afterAdmit = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(afterAdmit.runs[0]?.status, "starting");
    assert.equal(afterAdmit.runs[0]?.memoryAdmission?.admittedAt, undefined);

    yield* releaseDrain(lease);
  }).pipe(Effect.provide(makeLayerTest())),
);

it.effect(
  "prepared-run.retry and user follow-ups during drain keep memory-waiting worktree runs out of restartHold",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const drain = yield* UpdateDrain.UpdateDrain;
      const threadId = yield* createIdleThread("drain-retry-deadlock");

      // Create a worktree-backed preparing run before drain, then simulate a restart cutting it.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:drain-retry-initial"),
        threadId,
        messageId: MessageId.make("message:drain-retry-initial"),
        text: "Initial worktree task",
        attachments: [],
        dispatchMode: {
          type: "defer_start",
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
        createdBy: "user",
        creationSource: "web",
      });
      yield* recovery.reconcile("startup");
      const afterRestart = yield* orchestrator.getThreadProjection(threadId);
      const cutRun = afterRestart.runs[0];
      assert.isDefined(cutRun);
      assert.equal(cutRun.status, "cancelled");

      // Clear outbox effects queued by startup reconciliation before testing drain behavior.
      while (true) {
        const claimed = yield* outbox.claimNext({ workerId: "test-clear-startup" });
        if (Option.isNone(claimed)) break;
        yield* outbox.succeed({
          effectId: claimed.value.id,
          workerId: "test-clear-startup",
        });
      }

      const lease = yield* acquireDrain(drain);

      // Automatic restart retry during drain puts the run into awaiting memory without blocking restartHold.
      yield* orchestrator.dispatch({
        type: "prepared-run.retry",
        automatic: true,
        commandId: CommandId.make("command:retry:drain-retry-initial"),
        threadId,
        runId: cutRun.id,
      });

      const afterRetry = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(afterRetry.runs[0]?.status, "preparing");
      assert.isTrue(orchestrationV2RunAwaitsMemory(afterRetry.runs[0]!));

      const holdAfterRetry = yield* recovery.restartHold;
      assert.deepEqual(holdAfterRetry.work, []);
      assert.deepEqual(holdAfterRetry.runningTurns, []);

      // A follow-up user message sent during drain must not bypass drain via startMemoryHeldRun.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:drain-retry-followup"),
        threadId,
        messageId: MessageId.make("message:drain-retry-followup"),
        text: "Follow-up during drain",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });

      const afterFollowUp = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(afterFollowUp.runs.length, 2);
      assert.equal(afterFollowUp.runs[0]?.status, "preparing");
      assert.isTrue(orchestrationV2RunAwaitsMemory(afterFollowUp.runs[0]!));
      assert.equal(afterFollowUp.runs[1]?.status, "queued");

      const holdAfterFollowUp = yield* recovery.restartHold;
      assert.deepEqual(holdAfterFollowUp.work, []);
      assert.deepEqual(holdAfterFollowUp.runningTurns, []);

      // Neither retry nor follow-up may emit workspace.prepare or provider-turn.start during drain.
      const pendingEffects: Array<string> = [];
      while (true) {
        const claimed = yield* outbox.claimNext({ workerId: "test-check-drain-retry" });
        if (Option.isNone(claimed)) break;
        pendingEffects.push(claimed.value.request.type);
        yield* outbox.succeed({
          effectId: claimed.value.id,
          workerId: "test-check-drain-retry",
        });
      }
      assert.isFalse(pendingEffects.includes("workspace.prepare"));
      assert.isFalse(pendingEffects.includes("provider-turn.start"));

      yield* releaseDrain(lease);
    }).pipe(Effect.provide(makeLayerTest())),
);

it.effect(
  "user message.dispatch during drain revives a restart-cut run into memory-wait instead of starting it",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const drain = yield* UpdateDrain.UpdateDrain;
      const threadId = yield* createIdleThread("drain-user-revive");

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:drain-user-revive-initial"),
        threadId,
        messageId: MessageId.make("message:drain-user-revive-initial"),
        text: "Original worktree task",
        attachments: [],
        dispatchMode: {
          type: "defer_start",
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
        createdBy: "user",
        creationSource: "web",
      });
      yield* recovery.reconcile("startup");
      while (true) {
        const claimed = yield* outbox.claimNext({ workerId: "test-clear-revive" });
        if (Option.isNone(claimed)) break;
        yield* outbox.succeed({
          effectId: claimed.value.id,
          workerId: "test-clear-revive",
        });
      }

      const lease = yield* acquireDrain(drain);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:drain-user-revive-followup"),
        threadId,
        messageId: MessageId.make("message:drain-user-revive-followup"),
        text: "User follow-up during drain",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });

      const afterDispatch = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(afterDispatch.runs.length, 2);
      assert.equal(afterDispatch.runs[0]?.status, "preparing");
      assert.isTrue(orchestrationV2RunAwaitsMemory(afterDispatch.runs[0]!));
      assert.equal(afterDispatch.runs[1]?.status, "queued");

      const hold = yield* recovery.restartHold;
      assert.deepEqual(hold.work, []);
      assert.deepEqual(hold.runningTurns, []);

      const pendingEffects: Array<string> = [];
      while (true) {
        const claimed = yield* outbox.claimNext({ workerId: "test-check-revive" });
        if (Option.isNone(claimed)) break;
        pendingEffects.push(claimed.value.request.type);
        yield* outbox.succeed({
          effectId: claimed.value.id,
          workerId: "test-check-revive",
        });
      }
      assert.isFalse(pendingEffects.includes("workspace.prepare"));
      assert.isFalse(pendingEffects.includes("provider-turn.start"));

      yield* releaseDrain(lease);
    }).pipe(Effect.provide(makeLayerTest())),
);

it.effect(
  "marks every queued user run held when full drain blocks startNextQueuedRun and clears them once drain lifts",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const drain = yield* UpdateDrain.UpdateDrain;
      const eventSink = yield* EventSink.EventSinkV2;
      const parent = yield* seedLiveParent("drain-multi-queued");

      // Queue two user messages behind the live run before full drain starts (neither is marked held yet).
      for (const index of [1, 2] as const) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:msg:drain-multi-${index}`),
          threadId: parent.threadId,
          messageId: MessageId.make(`message:drain-multi:${index}`),
          text: `Queued ${index}`,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
          modelSelection,
        });
      }

      const beforeDrain = yield* orchestrator.getThreadProjection(parent.threadId);
      const queuedBeforeDrain = beforeDrain.runs.filter((run) => run.status === "queued");
      assert.equal(queuedBeforeDrain.length, 2);
      for (const run of queuedBeforeDrain) {
        assert.equal(run.queueHeldByUpdateDrain, undefined);
      }

      // Acquire full drain while the parent is still running, then finish the parent run.
      const lease = yield* acquireDrain(drain);
      const parentRun = beforeDrain.runs.find((candidate) => candidate.id === parent.runId)!;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        commandId: CommandId.make("command:settle-parent:drain-multi-queued"),
        events: [
          {
            id: EventId.make("event:settle-parent-run:drain-multi-queued"),
            type: "run.updated",
            threadId: parent.threadId,
            runId: parent.runId,
            nodeId: parent.rootNodeId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...parentRun, status: "completed", completedAt: now },
          },
        ],
      });

      yield* orchestrator.resumeQueuedRuns;

      const whileDraining = yield* orchestrator.getThreadProjection(parent.threadId);
      const queuedWhileDraining = whileDraining.runs.filter((run) => run.status === "queued");
      assert.equal(queuedWhileDraining.length, 2);
      for (const run of queuedWhileDraining) {
        assert.equal(run.queueHeldByUpdateDrain, true);
      }

      const promoted = yield* Effect.forkChild(
        waitForRunStarting(parent.threadId, queuedWhileDraining[0]!.id),
        { startImmediately: true },
      );
      yield* releaseDrain(lease);
      yield* Fiber.join(promoted);

      const afterRelease = yield* orchestrator.getThreadProjection(parent.threadId);
      const firstRun = afterRelease.runs.find((run) => run.id === queuedWhileDraining[0]!.id);
      const secondRun = afterRelease.runs.find((run) => run.id === queuedWhileDraining[1]!.id);
      assert.equal(firstRun?.status, "starting");
      assert.equal(firstRun?.queueHeldByUpdateDrain, undefined);
      assert.equal(secondRun?.status, "queued");
      assert.equal(secondRun?.queueHeldByUpdateDrain, undefined);
    }).pipe(Effect.provide(makeLayerTest())),
);

it.effect(
  "clears stale drain holds on person rows when a manual drain ends inside an automatic drain, even while an automatic head remains refused",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const drain = yield* UpdateDrain.UpdateDrain;
      const threadId = yield* createIdleThread("drain-mixed-author-nested");

      const automaticLease = yield* acquireDrain(drain, "automatic");
      const manualLease = yield* acquireDrain(drain, "everything");

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:drain-mixed-agent"),
        threadId,
        messageId: MessageId.make("message:drain-mixed:agent"),
        text: "Agent follow-up",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
        modelSelection,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:drain-mixed-person"),
        threadId,
        messageId: MessageId.make("message:drain-mixed:person"),
        text: "Mobile user follow-up",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "mobile",
        modelSelection,
      });

      const duringManual = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(duringManual.runs.length, 2);
      const agentRun = duringManual.runs[0]!;
      const personRun = duringManual.runs[1]!;
      assert.equal(agentRun.queueHeldByUpdateDrain, true);
      assert.equal(personRun.queueHeldByUpdateDrain, true);

      // End the manual drain while the automatic drain stays active. Resuming hits the refused
      // agent head, yet must still reconcile and clear the person row's stale drain hold.
      yield* releaseDrain(manualLease);
      yield* orchestrator.resumeQueuedRuns;

      const duringAutomatic = yield* orchestrator.getThreadProjection(threadId);
      const automaticAgentRun = duringAutomatic.runs.find((run) => run.id === agentRun.id);
      const automaticPersonRun = duringAutomatic.runs.find((run) => run.id === personRun.id);
      assert.equal(automaticAgentRun?.status, "queued");
      assert.equal(automaticAgentRun?.queueHeldByUpdateDrain, true);
      assert.equal(automaticPersonRun?.status, "queued");
      assert.equal(automaticPersonRun?.queueHeldByUpdateDrain, undefined);

      // Send now on the mobile person's message succeeds while the automatic drain still holds the agent row.
      const promoted = yield* Effect.forkChild(waitForRunStarting(threadId, personRun.id), {
        startImmediately: true,
      });
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make("command:send-now:drain-mixed-person"),
        threadId,
        runId: personRun.id,
      });
      yield* Fiber.join(promoted);

      const afterSendNow = yield* orchestrator.getThreadProjection(threadId);
      const startedPersonRun = afterSendNow.runs.find((run) => run.id === personRun.id)!;
      assert.equal(startedPersonRun.status, "starting");
      assert.equal(
        afterSendNow.runs.find((run) => run.id === agentRun.id)?.queueHeldByUpdateDrain,
        true,
      );

      // Even after the newer promoted user run completes while the older agent message remains
      // drain-held, both shell readers report `hasQueuedRuns: true` so merge-back stays blocked.
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const completedAt = yield* DateTime.now;
      yield* eventSink.write({
        commandId: CommandId.make("command:complete-person:drain-mixed-nested"),
        events: [
          {
            id: EventId.make("event:complete-person:drain-mixed-nested"),
            type: "run.updated",
            threadId,
            runId: personRun.id,
            providerInstanceId: instanceId,
            occurredAt: completedAt,
            payload: { ...startedPersonRun, status: "completed", completedAt },
          },
        ],
      });
      const afterPersonComplete = yield* orchestrator.getThreadProjection(threadId);
      const sqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (row) => row.id === threadId,
      )!;
      const memoryShell = ProjectionStore.threadShellFromProjection(afterPersonComplete);
      for (const shell of [sqlShell, memoryShell]) {
        assert.equal(shell.latestRunId, personRun.id);
        assert.equal(shell.status, "completed");
        assert.equal(shell.hasQueuedRuns, true);
      }

      const agentPromoted = yield* Effect.forkChild(waitForRunStarting(threadId, agentRun.id), {
        startImmediately: true,
      });
      yield* releaseDrain(automaticLease);
      yield* Fiber.join(agentPromoted);

      const afterAllStarted = yield* orchestrator.getThreadProjection(threadId);
      const clearedSqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (row) => row.id === threadId,
      )!;
      const clearedMemoryShell = ProjectionStore.threadShellFromProjection(afterAllStarted);
      for (const shell of [clearedSqlShell, clearedMemoryShell]) {
        assert.isUndefined(shell.hasQueuedRuns);
      }
    }).pipe(Effect.provide(makeLayerTest())),
);

it.effect(
  "startup recovery strips obsolete queueHeldByUpdateDrain when converting a queued run into a manual hold",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const drain = yield* UpdateDrain.UpdateDrain;
      const parent = yield* seedLiveParent("drain-recovery-manual-hold");

      const lease = yield* acquireDrain(drain);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:drain-recovery-manual-hold"),
        threadId: parent.threadId,
        messageId: MessageId.make("message:drain-recovery-manual-hold"),
        text: "Queued behind live turn during drain",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
        modelSelection,
      });

      // Mark the queued run with queueHeldByUpdateDrain as can happen before a restart cuts the active run.
      const beforeRestart = yield* orchestrator.getThreadProjection(parent.threadId);
      const queuedBefore = beforeRestart.runs.find((run) => run.status === "queued")!;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        commandId: CommandId.make("command:mark-drain:drain-recovery-manual-hold"),
        events: [
          {
            id: EventId.make("event:mark-drain:drain-recovery-manual-hold"),
            type: "run.updated",
            threadId: parent.threadId,
            runId: queuedBefore.id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...queuedBefore, queueHeldByUpdateDrain: true },
          },
        ],
      });
      yield* releaseDrain(lease);

      // Reconcile on startup with automatic continuation disabled (`ServerSettings.layerTest()` default).
      yield* recovery.reconcile("startup");

      const afterRecovery = yield* orchestrator.getThreadProjection(parent.threadId);
      const recoveredQueued = afterRecovery.runs.find((run) => run.id === queuedBefore.id)!;
      assert.equal(recoveredQueued.status, "queued");
      assert.equal(recoveredQueued.queueHeld, true);
      assert.equal(recoveredQueued.queueHeldByUpdateDrain, undefined);

      // Because the stale drain flag was cleared, Send now can start the held run immediately.
      const started = yield* Effect.forkChild(
        waitForRunStarting(parent.threadId, queuedBefore.id),
        {
          startImmediately: true,
        },
      );
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make("command:send-now:drain-recovery-manual-hold"),
        threadId: parent.threadId,
        runId: queuedBefore.id,
      });
      yield* Fiber.join(started);
    }).pipe(Effect.provide(makeLayerTest())),
);

it.effect(
  "startup recovery clears a stale update-drain flag on an already-held queued run of an otherwise idle thread (upgrade path)",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const drain = yield* UpdateDrain.UpdateDrain;
      const threadId = yield* createIdleThread("drain-upgrade-stale-held");

      const lease = yield* acquireDrain(drain);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:drain-upgrade-stale-held"),
        threadId,
        messageId: MessageId.make("message:drain-upgrade-stale-held"),
        text: "Held before upgrade with stale drain flag",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
        modelSelection,
      });
      // Hold the run before releasing the drain so drain-release cleanup does not run yet; then
      // persist the pre-upgrade double-held shape with drain inactive to simulate a cold boot.
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const { queueHeldByUpdateDrain: _dropDrain, ...heldOnly } = queuedRun;
      yield* eventSink.write({
        commandId: CommandId.make("command:hold-before-release:drain-upgrade-stale-held"),
        events: [
          {
            id: EventId.make("event:hold-before-release:drain-upgrade-stale-held"),
            type: "run.updated",
            threadId,
            runId: queuedRun.id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...heldOnly, queueHeld: true },
          },
        ],
      });
      yield* releaseDrain(lease);
      yield* eventSink.write({
        commandId: CommandId.make("command:seed-legacy-held-drain:drain-upgrade-stale-held"),
        events: [
          {
            id: EventId.make("event:seed-legacy-held-drain:drain-upgrade-stale-held"),
            type: "run.updated",
            threadId,
            runId: queuedRun.id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...heldOnly, queueHeld: true, queueHeldByUpdateDrain: true },
          },
        ],
      });

      assert.include(yield* projectionStore.getRecoveryThreadIds("runtime"), threadId);

      yield* recovery.reconcile("startup");

      const afterUpgrade = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      assert.equal(afterUpgrade.status, "queued");
      assert.equal(afterUpgrade.queueHeld, true);
      assert.equal(afterUpgrade.queueHeldByUpdateDrain, undefined);

      // Once cleared, the ordinary held-queue boot optimization excludes this thread again.
      assert.notInclude(yield* projectionStore.getRecoveryThreadIds("runtime"), threadId);

      const started = yield* Effect.forkChild(waitForRunStarting(threadId, queuedRun.id), {
        startImmediately: true,
      });
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make("command:send-now:drain-upgrade-stale-held"),
        threadId,
        runId: queuedRun.id,
      });
      yield* Fiber.join(started);
    }).pipe(Effect.provide(makeLayerTest())),
);

it.effect(
  "clears stale update-drain flags when an automatic drain releases while a promoted person run is still active",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const drain = yield* UpdateDrain.UpdateDrain;
      const threadId = yield* createIdleThread("drain-release-during-active-turn");

      const automaticLease = yield* acquireDrain(drain, "automatic");
      const manualLease = yield* acquireDrain(drain, "everything");

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:drain-active-agent"),
        threadId,
        messageId: MessageId.make("message:drain-active:agent"),
        text: "Agent message",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
        modelSelection,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:drain-active-person"),
        threadId,
        messageId: MessageId.make("message:drain-active:person"),
        text: "Person mobile message",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "mobile",
        modelSelection,
      });

      const duringManual = yield* orchestrator.getThreadProjection(threadId);
      const agentRun = duringManual.runs[0]!;
      const personRun = duringManual.runs[1]!;

      yield* releaseDrain(manualLease);
      yield* orchestrator.resumeQueuedRuns;

      const personPromoted = yield* Effect.forkChild(waitForRunStarting(threadId, personRun.id), {
        startImmediately: true,
      });
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make("command:send-now:drain-active-person"),
        threadId,
        runId: personRun.id,
      });
      yield* Fiber.join(personPromoted);

      // The person run is actively starting while the agent row remains drain-held.
      assert.include(yield* projectionStore.getRecoveryThreadIds("queued-runs"), threadId);

      // Release the automatic drain while the person run is STILL active.
      const drainCleared = yield* Effect.forkChild(
        eventSink.stream({ threadId, eventType: "run.updated" }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.payload.id === agentRun.id &&
              stored.event.payload.queueHeldByUpdateDrain === undefined,
          ),
          Stream.runHead,
        ),
        { startImmediately: true },
      );
      yield* releaseDrain(automaticLease);
      assert.isTrue(Option.isSome(yield* Fiber.join(drainCleared)));

      const afterRelease = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(afterRelease.runs.find((run) => run.id === personRun.id)?.status, "starting");
      const agentAfter = afterRelease.runs.find((run) => run.id === agentRun.id);
      assert.equal(agentAfter?.status, "queued");
      assert.equal(agentAfter?.queueHeldByUpdateDrain, undefined);

      // Once cleared, the active thread no longer appears in queued-runs recovery candidates.
      assert.notInclude(yield* projectionStore.getRecoveryThreadIds("queued-runs"), threadId);
    }).pipe(Effect.provide(makeLayerTest())),
);

it.effect(
  "revalidates a newly committed update-drain flag when automatic drain releases while the dispatch is in flight behind an active turn",
  () =>
    Effect.gen(function* () {
      const capabilitiesEntered = yield* Deferred.make<void>();
      const releaseCapabilities = yield* Deferred.make<void>();
      let blockNextCapabilities = false;
      const pausingAdapter = {
        ...adapter,
        getCapabilities: () =>
          blockNextCapabilities
            ? Deferred.succeed(capabilitiesEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseCapabilities)),
                Effect.as(CodexProviderCapabilitiesV2),
              )
            : Effect.succeed(CodexProviderCapabilitiesV2),
      } as ProviderAdapter.ProviderAdapterV2["Service"];

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const drain = yield* UpdateDrain.UpdateDrain;
        const parent = yield* seedLiveParent("drain-inflight-active-turn");

        const automaticLease = yield* acquireDrain(drain, "automatic");
        // Pause the agent dispatch after updateDraining is observed (true), before commitCommand.
        blockNextCapabilities = true;
        const dispatchFiber = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:msg:drain-inflight-agent"),
            threadId: parent.threadId,
            messageId: MessageId.make("message:drain-inflight:agent"),
            text: "Agent message racing drain release",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "mcp",
            modelSelection,
          })
          .pipe(Effect.forkChild);

        yield* Deferred.await(capabilitiesEntered);
        blockNextCapabilities = false;

        // Release the automatic drain and run recovery BEFORE the in-flight dispatch commits.
        yield* releaseDrain(automaticLease);
        yield* orchestrator.resumeQueuedRuns;

        yield* Deferred.succeed(releaseCapabilities, undefined);
        yield* Fiber.join(dispatchFiber);

        const afterCommit = yield* orchestrator.getThreadProjection(parent.threadId);
        assert.equal(afterCommit.runs.find((run) => run.id === parent.runId)?.status, "running");
        const queuedAgent = afterCommit.runs.find((run) => run.status === "queued");
        assert.isDefined(queuedAgent);
        assert.equal(queuedAgent?.queueHeldByUpdateDrain, undefined);
        assert.notInclude(
          yield* projectionStore.getRecoveryThreadIds("queued-runs"),
          parent.threadId,
        );
      }).pipe(Effect.provide(makeLayerTest(pausingAdapter)));
    }),
);

it.effect(
  "reconciles queueHeldByUpdateDrain when a text-only queued-run.edit changes provenance during an automatic drain",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const drain = yield* UpdateDrain.UpdateDrain;
      const threadId = yield* createIdleThread("drain-edit-provenance");

      const automaticLease = yield* acquireDrain(drain, "automatic");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:drain-edit-agent"),
        threadId,
        messageId: MessageId.make("message:drain-edit:agent"),
        text: "Agent queued prompt",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
        modelSelection,
      });

      const beforeEdit = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      assert.equal(beforeEdit.status, "queued");
      assert.equal(beforeEdit.queueHeldByUpdateDrain, true);

      // A person editing the text changes provenance to user/web, which automatic drain allows.
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("command:edit:drain-edit-person"),
        threadId,
        runId: beforeEdit.id,
        text: "Edited by person",
        editedBy: { createdBy: "user", creationSource: "web" },
      });

      const afterPersonEdit = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      assert.equal(afterPersonEdit.status, "queued");
      assert.equal(afterPersonEdit.queueHeldByUpdateDrain, undefined);

      // Changing provenance back to agent re-applies the automatic drain hold.
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("command:edit:drain-edit-agent-again"),
        threadId,
        runId: beforeEdit.id,
        text: "Edited by agent",
        editedBy: { createdBy: "agent", creationSource: "mcp" },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.queueHeldByUpdateDrain,
        true,
      );

      // Changing back to person clears the hold again and allows immediate queued-run.start.
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("command:edit:drain-edit-person-again"),
        threadId,
        runId: beforeEdit.id,
        text: "Edited by person again",
        editedBy: { createdBy: "user", creationSource: "web" },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.queueHeldByUpdateDrain,
        undefined,
      );

      const started = yield* Effect.forkChild(waitForRunStarting(threadId, beforeEdit.id), {
        startImmediately: true,
      });
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make("command:send-now:drain-edit-person"),
        threadId,
        runId: beforeEdit.id,
      });
      yield* Fiber.join(started);

      yield* releaseDrain(automaticLease);
    }).pipe(Effect.provide(makeLayerTest())),
);
