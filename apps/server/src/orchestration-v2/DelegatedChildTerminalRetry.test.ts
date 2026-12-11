import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { CODEX_WORKSPACE_ROUTING_FAILURE_CODE } from "../provider/CodexWorkspaceRouting.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };
const parentThreadId = ThreadId.make("thread:delegated-terminal-retry-parent");
const stopRaceParentId = ThreadId.make("thread:delegated-stop-race-parent");
const childError = "Failed to initialize session: No space left on device";

type ParentRead = {
  readonly store: ProjectionStore.ProjectionStoreV2["Service"];
  readonly threadId: ThreadId;
  readonly fields: ReadonlyArray<string>;
  readonly filter: Parameters<ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"]>[2];
};

// The parent hears of a child only from the reaction to the child's terminal run.
// The injected failure stands in for a storage error, such as a full disk, and fails once.
const runDelegation = (input: {
  readonly name: string;
  readonly parentEndsFirst: boolean;
  readonly failRead?: (read: ParentRead) => Effect.Effect<boolean>;
  readonly failChildRunMessage?: boolean;
  readonly routingOutcome?: "recover" | "exhaust" | "stop";
}) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(input.name);
    let armed = false;
    const turns: Array<{
      readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
      readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
    }> = [];
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (session) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          return {
            instanceId,
            driver,
            providerSessionId: session.providerSessionId,
            providerSession: {
              id: session.providerSessionId,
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
              input.routingOutcome === undefined && IdAllocator.isDelegatedTaskThread(threadId)
                ? Effect.fail(
                    new ProviderAdapter.ProviderAdapterEnsureThreadError({
                      driver,
                      threadId,
                      cause: new Error(childError),
                    }),
                  )
                : Effect.succeed({
                    id: ProviderThreadId.make(`provider-thread:${threadId}`),
                    driver,
                    providerInstanceId: instanceId,
                    providerSessionId: session.providerSessionId,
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
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.die("unused"),
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    const layerTest = ProviderReplayHarness.layerWithRegistry(
      { name: input.name },
      ProviderAdapterRegistry.layerSingle(adapter),
      {
        runEffectWorker: false,
        runContinuationWorker: true,
        ...(input.routingOutcome === undefined ? {} : { runMemoryAdmission: true }),
        wrapProjectionStore: (store) => ({
          ...store,
          getThreadRecords: (threadId, fields, filter) =>
            Effect.gen(function* () {
              if (
                armed &&
                input.failRead !== undefined &&
                (yield* input.failRead({ store, threadId, fields, filter }))
              ) {
                armed = false;
                return yield* new ProjectionStore.ProjectionStoreReadError({ threadId });
              }
              return yield* store.getThreadRecords(threadId, fields, filter);
            }),
          getRunMessage: (threadId, runId) => {
            if (
              !armed ||
              !input.failChildRunMessage ||
              !IdAllocator.isDelegatedTaskThread(threadId)
            ) {
              return store.getRunMessage(threadId, runId);
            }
            armed = false;
            return Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }));
          },
        }),
      },
    );

    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-parent"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:delegated-terminal-retry"),
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const parentRunning = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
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
      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      const childThreadId = task.childThreadId!;

      const endParentTurn = Effect.gen(function* () {
        const parentTurn = (yield* orchestrator.getThreadProjection(parentThreadId))
          .providerTurns[0]!;
        const parentEvents = turns.find((entry) => entry.turn.threadId === parentThreadId)!.events;
        const now = yield* DateTime.now;
        yield* Queue.offer(parentEvents, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...parentTurn, status: "completed", completedAt: now },
        });
        yield* Queue.offer(parentEvents, {
          type: "turn.terminal",
          driver,
          providerThreadId: parentTurn.providerThreadId,
          providerTurnId: parentTurn.id,
          runOrdinal: parentRun.ordinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
      });

      if (input.parentEndsFirst) {
        const parentEnded = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === parentRun.id &&
            event.payload.status !== "running",
        );
        yield* endParentTurn;
        yield* Fiber.join(parentEnded);
      }

      if (input.routingOutcome !== undefined) {
        const runStatus = (threadId: ThreadId, status: string) =>
          watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.status === status,
          );
        const childStatus = (status: string) =>
          watch(
            (event) =>
              event.type === "subagent.updated" &&
              event.payload.id === task.id &&
              event.payload.status === status,
          );
        const routingError = "workspace routing discovery failed";
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const delays = [60_000, 300_000, 1_500_000];
        const expectEvent = <E>(fiber: Fiber.Fiber<void, E>, message: string) =>
          TestClock.withLive(Fiber.join(fiber).pipe(Effect.timeoutOption("5 seconds"))).pipe(
            Effect.map((outcome) => assert.equal(outcome._tag, "Some", message)),
          );
        const stop = input.routingOutcome === "stop";
        const attempts = stop ? 1 : input.routingOutcome === "recover" ? 2 : 4;
        for (let attempt = 0; attempt < attempts; attempt++) {
          const running = yield* watch(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId === childThreadId &&
              event.payload.status === "running",
          );
          if (attempt > 0) {
            yield* TestClock.adjust(delays[attempt - 1]!);
            yield* worker.drain();
            assert.lengthOf(
              (yield* orchestrator.getThreadProjection(childThreadId)).runs,
              attempt + 1,
              "the existing restart continuation effect started the successor",
            );
            yield* TestClock.adjust(0);
          }
          yield* worker.drain();
          yield* expectEvent(running, `the child attempt ${attempt + 1} started its provider turn`);

          const child = yield* orchestrator.getThreadProjection(childThreadId);
          const run = child.runs.at(-1)!;
          const providerTurn = child.providerTurns.find(
            (turn) => turn.runAttemptId === run.activeAttemptId,
          )!;
          const entry = turns.find((entry) => entry.turn.runId === run.id)!;
          const done: boolean = input.routingOutcome === "recover" && attempt > 0;
          const status = done ? "completed" : "failed";
          const ended = yield* runStatus(childThreadId, status);
          const notified = attempt === attempts - 1 ? yield* childStatus(status) : undefined;
          const parentWake =
            notified === undefined
              ? undefined
              : yield* watch(
                  (event) =>
                    event.type === "message.updated" &&
                    event.threadId === parentThreadId &&
                    event.payload.delegatedCompletion?.taskIds.includes(task.id) === true,
                );
          yield* Queue.offer(entry.events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...providerTurn, status, completedAt: yield* DateTime.now },
          });
          yield* Queue.offer(entry.events, {
            type: "turn.terminal",
            driver,
            providerThreadId: providerTurn.providerThreadId,
            providerTurnId: providerTurn.id,
            runOrdinal: run.ordinal,
            threadDisposition: "reusable",
            ...(done
              ? { status: "completed", failure: null }
              : {
                  status: "failed",
                  failureItemOrdinal: 1,
                  failure: {
                    class: "transport_error",
                    code: CODEX_WORKSPACE_ROUTING_FAILURE_CODE,
                    message: routingError,
                    retryable: true,
                  },
                }),
          });
          yield* expectEvent(ended, `the child attempt ${attempt + 1} settled`);
          const effectId = EffectOutbox.restartContinuationEffectId(run.id);
          const effect = yield* outbox.get(effectId);
          assert.equal(
            effect._tag,
            stop || attempt < attempts - 1 ? "Some" : "None",
            "the failed run and its pending continuation commit together",
          );
          if (effect._tag === "Some") {
            const projection = yield* orchestrator.getThreadProjection(childThreadId);
            const notice = projection.turnItems.find(
              (item) =>
                item.runId === run.id &&
                item.type === "system_notice" &&
                item.title === "Workspace routing retry scheduled",
            );
            assert.equal(
              notice?.type === "system_notice" ? notice.message : undefined,
              `Retrying workspace routing at ${effect.value.availableAt}`,
            );
          }
          if (stop) {
            yield* orchestrator.dispatch({
              type: "thread.stop",
              commandId: CommandId.make("stop-workspace-routing-retry"),
              threadId: childThreadId,
              stopDelegatedTasks: false,
            });
            const cancelled = yield* outbox.get(effectId);
            assert.equal(
              cancelled._tag === "Some" ? cancelled.value.status : undefined,
              "cancelled",
            );
            yield* TestClock.adjust(delays[0]!);
            yield* worker.drain();
            const projection = yield* orchestrator.getThreadProjection(childThreadId);
            assert.lengthOf(projection.runs, 1, "Stop prevented the scheduled continuation");
            assert.isTrue(
              projection.turnItems.some(
                (item) =>
                  item.runId === run.id &&
                  item.type === "system_notice" &&
                  item.message === "Stopped retrying workspace routing.",
              ),
            );
            yield* expectEvent(notified!, "the stopped retry released the child's result");
            yield* expectEvent(parentWake!, "stopping the retry notified the parent");
            return;
          }
          if (notified !== undefined) {
            yield* expectEvent(notified, "the terminal child notified its parent");
          }
          if (parentWake !== undefined) {
            yield* expectEvent(parentWake, "the final outcome was written to the parent's input");
          }
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);
          const result = parent.subagents.find((row) => row.id === task.id);
          if (attempt < attempts - 1) {
            assert.isNull(result?.result, "recovery still owns the child's result");
          } else if (!done) {
            assert.equal(result?.status, "failed");
            assert.include(result?.result, routingError);
            assert.include(result?.result, `continuationOfRunId: ${run.id}`);
            const resumeMessageId = MessageId.make("message:resume-routing-exhaustion");
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("resume-routing-exhaustion"),
              threadId: childThreadId,
              messageId: resumeMessageId,
              text: "Continue the delegated task.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              manualContinuationOfRunId: run.id,
              senderThreadId: parentThreadId,
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal(
              (yield* orchestrator.getThreadProjection(childThreadId)).runs.at(-1)?.userMessageId,
              resumeMessageId,
              "the parent can use the reported ID to resume the failed child",
            );
          } else {
            assert.equal(result?.status, "completed");
          }
        }

        return;
      }

      armed = true;
      const childFailed = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.threadId === childThreadId &&
          event.payload.status === "failed",
      );
      for (let attempt = 0; attempt < 5; attempt++) {
        yield* worker.drain();
        yield* TestClock.adjust("1 second");
      }
      yield* Fiber.join(childFailed);

      if (!input.parentEndsFirst) yield* endParentTurn;
      for (let attempt = 0; attempt < 5; attempt++) {
        yield* worker.drain();
        yield* TestClock.adjust("30 seconds");
      }

      assert.isFalse(armed, "the injected read failed once");
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const settled = parent.subagents.find((row) => row.id === task.id);
      assert.equal(settled?.status, "failed");
      assert.equal(settled?.result, childError);
      assert.isTrue(
        parent.messages.some(
          (message) => message.delegatedCompletion?.taskIds.includes(task.id) === true,
        ),
        "the parent is woken with the child's failure",
      );
    }).pipe(Effect.provide(layerTest));
  });

it.effect.each(["recover", "exhaust", "stop"] as const)(
  "a delegated child's workspace routing retries %s",
  (routingOutcome) =>
    runDelegation({
      name: `delegated-workspace-routing-${routingOutcome}`,
      parentEndsFirst: true,
      routingOutcome,
    }),
);

it.effect("a delegated child that fails to start reaches its parent after a failed read", () =>
  runDelegation({
    name: "delegated-child-terminal-retry",
    parentEndsFirst: false,
    // Only finalizing the parent's task reads its rows by child thread.
    failRead: ({ filter }) => Effect.succeed(filter?.subagentChildThreadIds !== undefined),
  }),
);

it.effect("an idle parent is woken when its wake fails after the task settles", () =>
  runDelegation({
    name: "delegated-child-terminal-wake-retry",
    parentEndsFirst: true,
    failRead: ({ store, threadId, fields, filter }) =>
      threadId !== parentThreadId || fields.join() !== "runs" || filter?.runIds === undefined
        ? Effect.succeed(false)
        : store.getThreadRecords(parentThreadId, ["subagents"]).pipe(
            Effect.map((records) => records.subagents.some((task) => task.result !== null)),
            Effect.orDie,
          ),
  }),
);

it.effect("a delegated child reaches its parent after its own delivery read fails", () =>
  runDelegation({
    name: "delegated-child-terminal-delivery-read",
    parentEndsFirst: false,
    failChildRunMessage: true,
  }),
);

it.effect("stopping a delegated child with a queued message does not report the task ended", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("delegated-stop-race");
    const turns: Array<{
      readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
      readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
    }> = [];
    const terminal = (entry: (typeof turns)[number], status: "completed" | "interrupted") =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const providerTurnId = ProviderTurnId.make(`provider-turn:${entry.turn.attemptId}`);
        yield* Queue.offer(entry.events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: {
            id: providerTurnId,
            providerThreadId: entry.turn.providerThread.id,
            nodeId: entry.turn.rootNodeId,
            runAttemptId: entry.turn.attemptId,
            nativeTurnRef: null,
            ordinal: entry.turn.providerTurnOrdinal,
            status,
            startedAt: now,
            completedAt: now,
          },
        });
        yield* Queue.offer(entry.events, {
          type: "turn.terminal",
          driver,
          providerThreadId: entry.turn.providerThread.id,
          providerTurnId,
          runOrdinal: entry.turn.runOrdinal,
          status,
          failure: null,
          threadDisposition: "reusable",
        });
      });
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (session) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          return {
            instanceId,
            driver,
            providerSessionId: session.providerSessionId,
            providerSession: {
              id: session.providerSessionId,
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
                providerSessionId: session.providerSessionId,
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
            interruptTurn: ({ providerTurnId }) =>
              Effect.gen(function* () {
                const entry = turns.find(
                  (candidate) =>
                    ProviderTurnId.make(`provider-turn:${candidate.turn.attemptId}`) ===
                    providerTurnId,
                );
                if (entry !== undefined) yield* terminal(entry, "interrupted");
              }),
            respondToRuntimeRequest: () => Effect.die("unused"),
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    const layerTest = ProviderReplayHarness.layerWithRegistry(
      { name: "delegated-stop-race" },
      ProviderAdapterRegistry.layerSingle(adapter),
      { runEffectWorker: false, runContinuationWorker: true },
    );

    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      const settle = Effect.gen(function* () {
        for (let attempt = 0; attempt < 5; attempt++) {
          yield* worker.drain();
          yield* TestClock.adjust("1 second");
        }
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-parent"),
        threadId: stopRaceParentId,
        projectId: ProjectId.make("project:delegated-stop-race"),
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const parentRunning = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-parent"),
        threadId: stopRaceParentId,
        messageId: MessageId.make("message:start-parent"),
        text: "Delegate the work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(parentRunning);
      const parentRun = (yield* orchestrator.getThreadProjection(stopRaceParentId)).runs[0]!;

      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate"),
        parentThreadId: stopRaceParentId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Do the work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const task = (yield* orchestrator.getThreadProjection(stopRaceParentId)).subagents[0]!;
      const childThreadId = task.childThreadId!;

      // The parent's own turn ends, so a completion wake would start it again.
      yield* terminal(
        turns.find((entry) => entry.turn.threadId === stopRaceParentId)!,
        "completed",
      );
      yield* settle;
      const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      assert.equal(childRun.status, "running");

      // The user types a message in the child pane, then presses Stop there.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("child-follow-up"),
        threadId: childThreadId,
        messageId: MessageId.make("message:child-follow-up"),
        text: "Actually, do it this way",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("child-stop"),
        threadId: childThreadId,
        runId: childRun.id,
        holdQueue: true,
      });
      yield* settle;

      const child = yield* orchestrator.getThreadProjection(childThreadId);
      assert.deepEqual(
        child.runs.map((run) => [run.ordinal, run.status, run.queueHeld ?? false]),
        [
          [1, "interrupted", false],
          [2, "queued", true],
        ],
      );
      const parent = yield* orchestrator.getThreadProjection(stopRaceParentId);
      const wakes = parent.messages.filter(
        (message) => message.delegatedCompletion?.taskIds.includes(task.id) === true,
      );
      // The user's message still waits to run in the child's checkout, so the task has not ended.
      assert.deepEqual(
        wakes.map((message) => message.text),
        [],
      );
      assert.notInclude(
        ["completed", "failed", "cancelled", "interrupted"],
        parent.subagents.find((row) => row.id === task.id)?.status,
      );

      // Discarding the held message leaves the stopped run as the task's result.
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("child-discard"),
        threadId: childThreadId,
        runId: child.runs[1]!.id,
      });
      yield* settle;
      const settled = yield* orchestrator.getThreadProjection(stopRaceParentId);
      assert.equal(settled.subagents.find((row) => row.id === task.id)?.status, "interrupted");
    }).pipe(Effect.provide(layerTest));
  }),
);
