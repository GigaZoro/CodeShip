import { loadPhoneJourneys, phoneClientVersions } from "./testkit/phoneClientFixtures.ts";
import { assert, it } from "@effect/vitest";
import * as TestClock from "effect/testing/TestClock";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerConfig from "../config.ts";
import { createPendingAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import { vi } from "vite-plus/test";
import {
  CommandId,
  EnvironmentId,
  EventId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  type ChatAttachment,
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts/chatAttachment";
import {
  COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS,
  ComposerContextId,
} from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { USER_STOP_REASON } from "./runInterruptResult.ts";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { delegatedCompletionUpdated } from "./testkit/DelegatedCompletionCohort.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";
import { scratchWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };

it.effect.each(
  (
    [
      [false, "during delivery"],
      [false, "before dispatch"],
      [true, "after delivery"],
      [true, "without native steering"],
      [true, "with interrupting native steering"],
      [true, "settled only"],
      [true, "with unknown task owners"],
      [true, "with mixed task owners"],
      [false, "during continuation"],
      ["question", "during delivery"],
    ] as const
  ).map(([kind, timing]) => ({
    mailbox: kind === true,
    question: kind === "question",
    timing,
    label:
      kind === "question" ? "delegated task question" : kind ? "mailbox notification" : "steering",
  })),
)("delivers $label when completion wins $timing", ({ mailbox, question, timing }) =>
  Effect.gen(function* () {
    const cwd = yield* scratchWorkspace(`steering-completion-${timing.replaceAll(" ", "-")}`);
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
    const steerEntered = yield* Deferred.make<void>();
    const rejectSteer = yield* Deferred.make<void>();
    const separateMailbox =
      timing === "with unknown task owners" || timing === "with mixed task owners";
    let steerCalls = 0;
    let interrupts = 0;
    const capabilities = {
      ...CodexProviderCapabilitiesV2,
      turns: {
        ...CodexProviderCapabilitiesV2.turns,
        supportsActiveSteering: timing !== "without native steering",
        activeSteeringInterruptsTools: timing === "with interrupting native steering",
      },
    };
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(capabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (input) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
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
              capabilities,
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
                nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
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
                started.push(turn);
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${turn.attemptId}`,
                      strength: "strong",
                    },
                    ordinal: turn.providerTurnOrdinal,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                });
              }),
            steerTurn: (turn) =>
              Effect.gen(function* () {
                steerCalls += 1;
                if (
                  timing === "after delivery" ||
                  timing === "during continuation" ||
                  separateMailbox
                )
                  return;
                yield* Deferred.succeed(steerEntered, undefined);
                yield* Deferred.await(rejectSteer);
                return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                  cause: "turn already completed",
                });
              }),
            interruptTurn: () =>
              Effect.sync(() => {
                interrupts += 1;
              }),
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:steering-completion");
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:steering-completion"),
        title: "Steering race",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("first"),
        threadId,
        messageId: MessageId.make("message:first"),
        text: "first",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: separateMailbox ? "agent" : "user",
        creationSource: separateMailbox ? "mcp" : "web",
      });
      const running = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* worker.drain();
      yield* Fiber.join(running);
      const first = started[0]!;
      const messageId = MessageId.make("message:steering");
      const taskId = NodeId.make("task:mailbox");
      const taskIds = separateMailbox ? [taskId, NodeId.make("task:another")] : [taskId];
      // Automated deliveries carry the demand of the run that owns their tasks.
      const source = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.id === first.runId,
      )!;
      if (mailbox) {
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            delegatedCompletionUpdated({
              id: "mailbox:cohort",
              threadId,
              runId: first.runId,
              occurredAt: now,
              delegatedCompletion: {
                disposition: "open",
                nextGeneration: 2,
                delivery: { generation: 1, messageId, taskIds },
              },
            }),
            ...taskIds.map((id, index): OrchestrationV2DomainEvent => ({
              id: EventId.make(`mailbox:${id}`),
              type: "subagent.updated",
              threadId,
              runId: first.runId,
              nodeId: id,
              occurredAt: now,
              payload: {
                id,
                threadId,
                runId: first.runId,
                demandId:
                  timing === "with mixed task owners"
                    ? `demand:${String(index + 1).repeat(64)}`
                    : (source.demandId ?? null),
                parentNodeId: first.rootNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver,
                providerInstanceId: instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Do background work",
                title: "Background test",
                model: null,
                completionWake: timing === "settled only" ? "settled_only" : "always",
                completionDelivery: { state: "claimed", observedByRunId: null },
                status: "completed",
                result: "done",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            })),
          ],
        });
      }
      if (question) {
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:composer-selection"),
              type: "thread.model-selection-updated",
              threadId,
              providerInstanceId: instanceId,
              occurredAt: yield* DateTime.now,
              payload: { ...thread, modelSelection: composerSelection },
            },
          ],
        });
      }
      const dispatchSteer = orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId,
        text: "fix the popover",
        attachments: [
          {
            type: "image",
            id: "steering-screenshot",
            name: "image.png",
            mimeType: "image/png",
            sizeBytes: 10,
          },
        ],
        dispatchMode:
          mailbox || question
            ? { type: "queue_after_active" }
            : { type: "steer_active", targetRunId: first.runId },
        createdBy: mailbox || question ? "agent" : "user",
        creationSource: mailbox || question ? "server" : "web",
        ...(question
          ? {
              demandId: source.demandId ?? null,
              notification: {
                source: { kind: "delegated_task", taskIds: [taskId] },
                outcome: "updated",
                summary: "Delegated task has a question",
              },
            }
          : {}),
        ...(mailbox
          ? {
              delegatedCompletion: {
                parentRunId: first.runId,
                generation: 1,
                taskIds,
              },
            }
          : {}),
      });
      if (timing !== "before dispatch") yield* dispatchSteer;
      if (separateMailbox) {
        yield* worker.drain();
        assert.equal(steerCalls, 0);
        assert.equal(interrupts, 0);
        const { runs } = yield* orchestrator.getThreadProjection(threadId);
        assert.isNull(runs.find((run) => run.id === first.runId)?.demandId);
        const followup = runs.find((run) => run.userMessageId === messageId);
        assert.equal(followup?.status, "queued");
        assert.isNull(followup?.demandId);
        return;
      }
      if (timing === "during continuation") {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const turn = projection.providerTurns[0]!;
        const failed = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "failed",
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "failed", completedAt: yield* DateTime.now },
        });
        yield* Fiber.join(failed);
        yield* worker.drain();
        assert.equal(steerCalls, 1);
        assert.lengthOf(started, 1);
        const continued = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(continued.runs[0]?.status, "running");
        assert.equal(
          continued.messages.find((message) => message.id === messageId)?.runId,
          first.runId,
        );
        return;
      }
      if (timing === "after delivery") yield* worker.drain();
      const delivery =
        timing === "during delivery" ? yield* worker.runOnce().pipe(Effect.forkScoped) : null;
      if (delivery !== null) yield* Deferred.await(steerEntered);
      const completed = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === first.runId &&
          event.payload.status === "completed",
      );
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const turn = projection.providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(completed);
      if (delivery !== null) {
        yield* Deferred.succeed(rejectSteer, undefined);
        yield* Fiber.join(delivery);
      }
      if (delivery !== null && !question) {
        const requeued = yield* orchestrator.getThreadProjection(threadId);
        assert.isTrue(requeued.runs.some((run) => run.status === "queued"));
        assert.isFalse(
          requeued.visibleTurnItems.some(
            ({ item }) => item.type === "user_message" && item.messageId === messageId,
          ),
          "a steer that fell back to the queue must not appear delivered",
        );
        const item = requeued.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === messageId,
        );
        assert.equal(item?.status, "pending");
        assert.isNull(item?.startedAt);
        assert.isNull(item?.completedAt);
      }
      if (timing === "before dispatch") yield* dispatchSteer;
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      if (timing === "after delivery") {
        assert.equal(steerCalls, 1);
        assert.equal(started.length, 1);
        if (mailbox) {
          const delivered = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(delivered.subagents[0]?.completionDelivery?.state, "delivered");
          assert.equal(delivered.subagents[0]?.completionDelivery?.observedByRunId, null);
          assert.equal(delivered.runs[0]?.delegatedCompletion?.delivery, null);
          assert.equal(
            delivered.turnItems.filter((item) => item.type === "notification").length,
            1,
          );
          yield* orchestrator.dispatch({
            type: "notification.delivery.accept",
            commandId: CommandId.make("duplicate-acceptance"),
            threadId,
            messageId,
          });
          yield* worker.drain();
          assert.equal(steerCalls, 1);
          // The finished run can no longer claim a fresh observation after ending.
          yield* orchestrator.dispatch({
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: CommandId.make("stale-read-result"),
            parentThreadId: threadId,
            taskId,
            observedByRunId: first.runId,
          });
          const stale = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(stale.subagents[0]?.completionDelivery?.state, "delivered");
          yield* orchestrator.dispatch({
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: CommandId.make("read-result"),
            parentThreadId: threadId,
            taskId,
            observedByRunId: null,
          });
          const acknowledged = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(acknowledged.subagents[0]?.completionDelivery?.state, "acknowledged");
        }
        return;
      }
      assert.equal(started.length, 2);
      assert.equal(started[1]?.message.messageId, messageId);
      if (mailbox) assert.include(started[1]?.message.text ?? "", String(taskId));
      else assert.equal(started[1]?.message.text, "fix the popover");
      assert.deepEqual(started[1]?.message.attachments, [
        {
          type: "image",
          id: "steering-screenshot",
          name: "image.png",
          mimeType: "image/png",
          sizeBytes: 10,
        },
      ]);
      assert.equal(steerCalls, timing === "during delivery" ? 1 : 0);
      const final = yield* orchestrator.getThreadProjection(threadId);
      const original = final.runs.find((run) => run.id === first.runId)!;
      assert.isString(original.demandId);
      assert.equal(
        final.runs.find((run) => run.id === started[1]?.runId)?.demandId,
        original.demandId,
      );
      if (question) {
        assert.deepEqual(final.thread.modelSelection, composerSelection);
        assert.deepEqual(started[1]?.modelSelection, composerSelection);
      }
      if (!mailbox && !question) {
        assert.equal(
          final.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === messageId,
          )?.status,
          "completed",
        );
      }
      assert.equal(final.messages.filter((message) => message.id === messageId).length, 1);
      assert.equal(
        final.messages.find((message) => message.id === messageId)?.runId,
        started[1]?.runId,
      );
      assert.equal(
        final.turnItems.filter((item) =>
          mailbox || question
            ? item.type === "notification"
            : item.type === "user_message" && item.messageId === messageId,
        ).length,
        1,
      );
      if (!mailbox && !question) {
        assert.equal(
          final.visibleTurnItems.filter(
            ({ item }) => item.type === "user_message" && item.messageId === messageId,
          ).length,
          1,
        );
      }
      yield* worker.drain();
      assert.equal(started.length, 2);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: `steering-completion-${timing}` },
          ProviderAdapterRegistry.layerSingle(adapter),
          { runEffectWorker: false, inMemoryCheckpoints: true },
        ),
      ),
    );
  }),
);

const runSelection = {
  instanceId,
  model: "test-model",
  options: [{ id: "effort", value: "xhigh" }],
};
const composerSelection = {
  ...runSelection,
  options: [...runSelection.options, { id: "fastMode", value: false }],
};

const supervised = { runtimeMode: "approval-required", interactionMode: "default" } as const;
const startingRunOf = (name: string) => (run: OrchestrationV2Run) =>
  run.userMessageId === MessageId.make(`message:${name}`) && run.status === "starting";
const interruptedRun = (id: OrchestrationV2Run["id"]) => (run: OrchestrationV2Run) =>
  run.id === id && run.status === "interrupted";

const declineSteer = (turn: ProviderAdapter.ProviderAdapterV2SteerInput) =>
  Effect.fail(
    new ProviderAdapter.ProviderAdapterSteerDeclinedError({
      driver,
      providerThreadId: turn.providerThread.id,
      providerTurnId: turn.providerTurnId,
    }),
  );

const nextTurnSelectionHarness = Effect.fn("nextTurnSelectionHarness")(function* (
  name: string,
  canRestart = false,
  canSteer = true,
  interruptTurn: Effect.Effect<void> = Effect.void,
  steeringAcceptsAttachments = true,
  nativeGoals?: boolean,
  onSteer: (
    turn: ProviderAdapter.ProviderAdapterV2SteerInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error> = () => Effect.void,
  extraAdapters: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]> = [],
  steerRequiresNewTurn = false,
  layerOptions: Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2] = {},
) {
  const driver = ProviderDriverKind.make(nativeGoals === undefined ? "codex" : "opencode");
  const cwd = yield* scratchWorkspace(name);
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
  const steered: string[] = [];
  // A steer the provider can only run as its own turn waits here, so a test can Stop meanwhile.
  const steerEntered = yield* Deferred.make<void>();
  const releaseSteer = yield* Deferred.make<void>();
  const steeredSelections: Array<ModelSelection | undefined> = [];
  const interrupted: ProviderTurnId[] = [];
  const capabilities = {
    ...CodexProviderCapabilitiesV2,
    turns: {
      ...CodexProviderCapabilitiesV2.turns,
      supportsActiveSteering: canSteer,
      supportsSteeringByInterruptRestart: canRestart,
      activeSteeringAcceptsAttachments: steeringAcceptsAttachments,
      ...(nativeGoals === undefined ? {} : { supportsNativeGoals: nativeGoals }),
    },
  };
  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const turnUpdated = (
          turn: ProviderAdapter.ProviderAdapterV2TurnInput,
          status: "running" | "interrupted",
        ) =>
          Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: {
              id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver,
                nativeId: `native:${turn.attemptId}`,
                strength: "strong",
              },
              ordinal: turn.providerTurnOrdinal,
              status,
              startedAt: now,
              completedAt: status === "running" ? null : now,
            },
          });
        const startTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
          Effect.gen(function* () {
            started.push(turn);
            yield* turnUpdated(turn, "running");
          });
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
            model: runSelection.model,
            capabilities,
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
              nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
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
          startTurn,
          compactThread: startTurn,
          steerTurn: (turn) =>
            steerRequiresNewTurn
              ? Deferred.succeed(steerEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseSteer)),
                  Effect.andThen(
                    Effect.fail(
                      new ProviderAdapter.ProviderAdapterSteerRunError({
                        driver,
                        providerThreadId: turn.providerThread.id,
                        providerTurnId: turn.providerTurnId,
                        requiresNewTurn: true,
                      }),
                    ),
                  ),
                )
              : Effect.sync(() => {
                  steered.push(turn.message.text);
                  steeredSelections.push(turn.modelSelection);
                }).pipe(Effect.andThen(onSteer(turn))),
          interruptTurn: ({ providerTurnId }) =>
            Effect.sync(() => {
              interrupted.push(providerTurnId);
            }).pipe(
              Effect.andThen(interruptTurn),
              Effect.andThen(
                Effect.forEach(
                  started.filter(
                    (turn) =>
                      ProviderTurnId.make(`provider-turn:${turn.attemptId}`) === providerTurnId,
                  ),
                  (turn) =>
                    turnUpdated(turn, "interrupted").pipe(
                      Effect.andThen(
                        Queue.offer(events, {
                          type: "turn.terminal",
                          driver,
                          providerThreadId: turn.providerThread.id,
                          providerTurnId,
                          runOrdinal: turn.runOrdinal,
                          status: "interrupted",
                          failure: null,
                          threadDisposition: "reusable",
                        }),
                      ),
                    ),
                  { discard: true },
                ),
              ),
            ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  const layer = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([adapter, ...extraAdapters]),
    { runEffectWorker: false, inMemoryCheckpoints: true, ...layerOptions },
  );
  const createThread = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make(`thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make(`project:${name}`),
      title: "Steer with changed options",
      modelSelection: runSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    return threadId;
  });
  const startFirstTurnFrom = Effect.fn("startFirstTurnFrom")(function* (source: "web" | "mcp") {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const threadId = yield* createThread;
    const running = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("first"),
      threadId,
      messageId: MessageId.make("message:first"),
      text: "first",
      attachments: [],
      modelSelection: runSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: source === "web" ? "user" : "agent",
      creationSource: source,
    });
    yield* worker.drain();
    yield* Fiber.join(running);
    // Ingestion checks turn ownership under this lock after committing the running turn.
    yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(threadId, Effect.void);
    return threadId;
  });
  /**
   * Runs `act` and the effects it leaves, waits for the run change `reached` matches, then runs what
   * followed from it. A stop is reported through `events`, which the server reads on its own fiber,
   * so one drain can end before the stopped run has ended or the next one is due to start.
   */
  const drainPastStop = Effect.fn("drainPastStop")(function* <E, R>(
    reached: (run: OrchestrationV2Run) => boolean,
    act: Effect.Effect<unknown, E, R>,
  ) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const recorded = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter((event) => event.type === "run.updated" && reached(event.payload)),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* act;
    yield* worker.drain();
    yield* Fiber.join(recorded);
    yield* worker.drain();
  });
  return {
    cwd,
    events,
    drainPastStop,
    started,
    steered,
    steeredSelections,
    interrupted,
    layer,
    createThread,
    startFirstTurn: startFirstTurnFrom("web"),
    startFirstTurnFrom,
    steerEntered,
    releaseSteer,
  };
});

it.effect.each([
  { notice: "delegated task question", goal: null, steers: true },
  { notice: "delegated task question", goal: null, steers: false, summary: "/review is ready" },
  { notice: "background command", goal: "active", steers: true },
  { notice: "background command", goal: null, steers: false },
] as const)(
  "a $notice notice steers into the running turn: $steers (goal $goal)",
  ({ notice, goal, steers, ...row }) =>
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `notice-steer-${notice.replaceAll(" ", "-")}-${goal ?? "none"}-${steers}`,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:composer-selection"),
              type: "thread.model-selection-updated",
              threadId,
              providerInstanceId: instanceId,
              occurredAt: yield* DateTime.now,
              payload: { ...thread, modelSelection: composerSelection },
            },
          ],
        });
        if (goal !== null) {
          const providerThread = (yield* orchestrator.getThreadProjection(threadId))
            .providerThreads[0]!;
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("event:goal-active"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: { ...providerThread, goal: { objective: "Ship it", status: goal } },
              },
            ],
          });
        }
        const messageId = MessageId.make("message:notice");
        const notification =
          notice === "delegated task question"
            ? {
                source: {
                  kind: "delegated_task" as const,
                  taskIds: [NodeId.make("task:question")],
                  childThreadId: ThreadId.make("thread:question-child"),
                },
                outcome: "updated" as const,
                summary: "summary" in row ? row.summary : "Delegated task has a question",
              }
            : {
                source: { kind: "command" as const },
                outcome: "completed" as const,
                summary: "Background command finished",
              };
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("notice-wake"),
          threadId,
          messageId,
          text: `${notification.summary}\nexit 0: built 12 files`,
          notification,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          demandSourceRunId: started[0]!.runId,
          createdBy: "agent",
          creationSource: "server",
        });
        yield* worker.drain();
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          steered,
          steers ? [`${notification.summary}\nexit 0: built 12 files`] : [],
        );
        assert.lengthOf(started, 1);
        assert.equal(
          after.runs.some((run) => run.status === "queued"),
          !steers,
        );
        const message = after.messages.find((candidate) => candidate.id === messageId);
        assert.deepEqual(message?.notification, notification);
        if (steers) assert.equal(message?.runId, started[0]?.runId);
        assert.deepEqual(after.thread.modelSelection, composerSelection);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("sends a selected held message once and preserves the remaining queue order", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("send-held-message");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* Effect.forEach(["queued-first", "selected", "queued-last"], (text) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(text),
          threadId,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        }),
      );
      const before = yield* orchestrator.getThreadProjection(threadId);
      const selected = before.runs.find(
        (run) => run.userMessageId === MessageId.make("message:selected"),
      )!;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      // Restart recovery cancels the active run and holds every queued message.
      yield* sink.write({
        events: [
          ...before.runs.map((run) => ({
            id: EventId.make(`restart:${run.id}`),
            type: "run.updated" as const,
            threadId,
            runId: run.id,
            occurredAt: now,
            payload:
              run.status === "queued"
                ? { ...run, queueHeld: true }
                : { ...run, status: "cancelled" as const, completedAt: now },
          })),
          ...before.providerTurns.map((turn) => ({
            id: EventId.make(`restart:${turn.id}`),
            type: "provider-turn.updated" as const,
            threadId,
            occurredAt: now,
            payload: { ...turn, status: "cancelled" as const, completedAt: now },
          })),
        ],
      });
      const command = {
        type: "queued-run.start" as const,
        commandId: CommandId.make("send-selected"),
        threadId,
        runId: selected.id,
      };
      yield* orchestrator.dispatch(command);
      yield* worker.drain();
      yield* orchestrator.dispatch(command);
      yield* worker.drain();
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs.find((run) => run.id === selected.id)?.status, "running");
      assert.deepEqual(
        started.map((input) => input.message.text),
        ["first", "selected"],
      );
      assert.equal(started[1]?.runId, selected.id);
      assert.equal(started[1]?.message.messageId, selected.userMessageId);
      assert.deepEqual(started[1]?.modelSelection, runSelection);
      assert.deepEqual(steered, []);
      assert.lengthOf(
        after.messages.filter((message) => message.id === selected.userMessageId),
        1,
      );
      assert.deepEqual(
        after.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
        [MessageId.make("message:queued-first"), MessageId.make("message:queued-last")],
      );
      assert.isFalse(after.runs.some((run) => run.status === "queued" && run.queueHeld));
      const duplicate = yield* orchestrator
        .dispatch({
          ...command,
          commandId: CommandId.make("send-selected-again"),
        })
        .pipe(Effect.flip);
      assert.equal(duplicate._tag, "OrchestratorDispatchError");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(
  (["preparing", "starting", "running"] as const).flatMap((status) =>
    [false, true].map((direct) => ({ status, direct })),
  ),
)("delivers a deferred steer for a $status run (direct: $direct)", ({ status, direct }) =>
  Effect.gen(function* () {
    const restarting = status === "starting" && !direct;
    const { started, steered, layer, startFirstTurn, events } = yield* nextTurnSelectionHarness(
      `deferred-steer-${status}-${direct}`,
      restarting,
      !restarting,
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const before = yield* orchestrator.getThreadProjection(threadId);
      const run = before.runs[0]!;
      const turn = before.providerTurns[0]!;
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("setup-run"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...run, status },
          },
          {
            id: EventId.make("setup-turn"),
            type: "provider-turn.updated",
            threadId,
            occurredAt: now,
            payload: { ...turn, status: "pending" },
          },
        ],
      });
      if (status === "preparing" && !direct) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("edited-steer"),
          threadId,
          messageId: MessageId.make("message:edited-steer"),
          text: "edit this steer",
          attachments: [],
          deliveryIntent: "steer",
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const edited = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === MessageId.make("message:edited-steer"),
        )!;
        assert.equal(edited.steerWhenReadyRunId, run.id);
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("edit-steer-to-compact"),
          modelSelection: composerSelection,
          threadId,
          runId: edited.id,
          text: "/compact",
        });
        const compact = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.id === edited.id,
        )!;
        assert.isUndefined(compact.steerWhenReadyRunId);
        assert.deepEqual(compact.modelSelection, composerSelection);
        assert.equal(compact.queuePosition, edited.queuePosition);
      }
      if (direct) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("earlier-queue"),
          threadId,
          messageId: MessageId.make("message:earlier-queue"),
          text: "earlier queued selection",
          modelSelection: composerSelection,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      }
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queue"),
        threadId,
        messageId: MessageId.make("message:steer-after-setup"),
        text: "steer after setup",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        ...(direct ? { deliveryIntent: "steer" as const } : {}),
        createdBy: "user",
        creationSource: "web",
      });
      const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.userMessageId === MessageId.make("message:steer-after-setup"),
      )!;
      assert.deepEqual(
        queued.modelSelection,
        status === "preparing" && !direct ? composerSelection : runSelection,
      );
      for (const text of ["/compact", "/logout"]) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`queue-${text}`),
          threadId,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const maintenance = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === MessageId.make(`message:${text}`),
        )!;
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make(`promote-${text}`),
          threadId,
          queuedRunId: maintenance.id,
          targetRunId: run.id,
        });
        const promoted = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.id === maintenance.id,
        )!;
        assert.equal(promoted.status, "queued");
        assert.equal(promoted.queuePosition, 1);
      }
      const command = {
        type: "queued-message.promote-to-steer" as const,
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: queued.id,
        targetRunId: run.id,
      };
      if (!direct) {
        yield* orchestrator.dispatch(command);
        yield* orchestrator.dispatch(command);
      }
      let secondQueuedId: typeof queued.id | undefined;
      if (restarting) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("second"),
          threadId,
          messageId: MessageId.make("message:second"),
          text: "second steer",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        secondQueuedId = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === MessageId.make("message:second"),
        )!.id;
        yield* orchestrator.dispatch({
          ...command,
          commandId: CommandId.make("promote-second"),
          queuedRunId: secondQueuedId,
        });
      }
      const secondReDeferred = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === secondQueuedId &&
            event.payload.status === "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const secondPromoted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === secondQueuedId &&
            event.payload.status === "cancelled",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* worker.drain();
      assert.deepEqual(steered, []);
      const promoted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === queued.id &&
            event.payload.status === "cancelled",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("ready-run"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: run,
          },
        ],
      });
      yield* Queue.offer(events, { type: "provider_turn.updated", driver, providerTurn: turn });
      yield* Fiber.join(promoted);
      if (restarting) yield* Fiber.join(secondReDeferred);
      yield* worker.drain();
      if (restarting) {
        yield* Fiber.join(secondPromoted);
        yield* worker.drain();
        assert.deepEqual(
          started.map((turn) => turn.message.text),
          ["first", "steer after setup", "second steer"],
        );
      } else {
        assert.deepEqual(steered, ["steer after setup"]);
        assert.lengthOf(started, 1);
      }
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        after.messages.find((message) => message.id === queued.userMessageId)?.runId,
        run.id,
      );
      assert.equal(after.runs.find((candidate) => candidate.id === run.id)?.status, "running");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a busy run takes steering only from its own demand", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, steered, interrupted, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness("steering-demand", true);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const [first] = (yield* orchestrator.getThreadProjection(threadId)).runs;
        assert.isString(first!.demandId);
        const send = (
          text: string,
          demandId: string | null,
          mode: "steer_active" | "restart_active",
        ) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            threadId,
            commandId: CommandId.make(text),
            messageId: MessageId.make(`message:${text}`),
            text,
            attachments: [],
            dispatchMode: { type: mode, targetRunId: first!.id },
            demandId,
            createdBy: "agent",
            creationSource: "mcp",
          });
        const other = `demand:${"2".repeat(64)}`;
        yield* send("other", other, "steer_active");
        yield* send("other", other, "steer_active");
        yield* send("unknown", null, "restart_active");
        yield* send("same", first!.demandId!, "steer_active");
        yield* worker.drain();
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          started.map((turn) => turn.runId),
          [first!.id],
        );
        assert.deepEqual(
          steered.map((text) => text.split("\n").at(-1)),
          ["same"],
        );
        assert.deepEqual(interrupted, []);
        const queued = projection.runs.filter((run) => run.status === "queued");
        assert.deepEqual(
          queued.map((run) => [run.userMessageId, run.demandId]),
          [
            [MessageId.make("message:other"), other],
            [MessageId.make("message:unknown"), null],
          ],
        );
        const promotion = yield* orchestrator
          .dispatch({
            type: "queued-message.promote-to-steer",
            commandId: CommandId.make("promote-other"),
            threadId,
            queuedRunId: queued[0]!.id,
            targetRunId: first!.id,
          })
          .pipe(Effect.flip);
        assert.equal(promotion._tag, "OrchestratorDispatchError");
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (run) => run.id === queued[0]!.id,
          )?.status,
          "queued",
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

// Chat Doctor restarts a run whose provider went silent from its own thread. That restart must
// reach the run (queued behind a stalled run it never starts) and read as a recovery, not a steer.
it.effect.each([
  { source: "unowned_web", continuation: "none" },
  { source: "unowned_mcp", continuation: "manual" },
  { source: "owned_mcp", continuation: "manual" },
  { source: "unowned_mcp", continuation: "automatic" },
] as const)(
  "a restart naming its running run recovers it ($source, $continuation)",
  ({ source, continuation }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { started, interrupted, layer, startFirstTurnFrom } = yield* nextTurnSelectionHarness(
          `recovery-restart-${source}-${continuation}`,
          true,
        );
        yield* Effect.gen(function* () {
          const engine = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = yield* startFirstTurnFrom(source === "owned_mcp" ? "web" : "mcp");
          const [stalled] = (yield* engine.getThreadProjection(threadId)).runs;
          assert.isDefined(stalled);
          yield* engine.dispatch({
            type: "message.dispatch",
            threadId,
            commandId: CommandId.make("restart-silent"),
            messageId: MessageId.make("message:restart-silent"),
            text: "Automatic restart: continue from where you stopped.",
            attachments: [],
            dispatchMode: { type: "restart_active", targetRunId: stalled.id },
            ...(continuation === "manual"
              ? {
                  manualContinuationOfRunId: stalled.id,
                  senderThreadId: ThreadId.make("thread:doctor"),
                  createdBy: "agent",
                  creationSource: "mcp",
                }
              : continuation === "automatic"
                ? {
                    automaticContinuationOfRunId: stalled.id,
                    createdBy: "user",
                    creationSource: "server",
                  }
                : { createdBy: "user", creationSource: "web" }),
          });
          yield* worker.drain();
          const projection = yield* engine.getThreadProjection(threadId);
          assert.isFalse(projection.runs.some((run) => run.status === "queued"));
          assert.lengthOf(interrupted, 1);
          assert.deepEqual(
            started.map((turn) => turn.runId),
            [stalled.id, stalled.id],
          );
          assert.deepEqual(
            projection.attempts.map((attempt) => attempt.reason),
            ["initial", continuation === "none" ? "steering_restart" : "provider_recovery"],
          );
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect.each(["names another run", "its provider turn already completed"] as const)(
  "a recovery that cannot restart its run is refused, not queued (%s)",
  (situation) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { interrupted, layer, startFirstTurnFrom } = yield* nextTurnSelectionHarness(
          `recovery-refused-${situation.replaceAll(" ", "-")}`,
          true,
        );
        yield* Effect.gen(function* () {
          const engine = yield* Orchestrator.OrchestratorV2;
          const threadId = yield* startFirstTurnFrom("mcp");
          const before = yield* engine.getThreadProjection(threadId);
          const [running] = before.runs;
          assert.isDefined(running);
          if (situation === "its provider turn already completed") {
            const turn = before.providerTurns.findLast(
              (candidate) => candidate.runAttemptId === running.activeAttemptId,
            );
            assert.isDefined(turn);
            const now = yield* DateTime.now;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("recovery-refused:turn-completed"),
                  type: "provider-turn.updated",
                  threadId,
                  occurredAt: now,
                  payload: { ...turn, status: "completed", completedAt: now },
                },
              ],
            });
          }
          const refusal = yield* engine
            .dispatch({
              type: "message.dispatch",
              threadId,
              commandId: CommandId.make("restart-refused"),
              messageId: MessageId.make("message:restart-refused"),
              text: "continue",
              attachments: [],
              dispatchMode: { type: "restart_active", targetRunId: running.id },
              manualContinuationOfRunId:
                situation === "names another run" ? RunId.make("run:not-this-one") : running.id,
              senderThreadId: ThreadId.make("thread:doctor"),
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.flip);
          assert.equal(refusal._tag, "OrchestratorDispatchError");
          assert.deepEqual(interrupted, []);
          assert.lengthOf((yield* engine.getThreadProjection(threadId)).runs, 1);
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect.each([
  { mode: "steer_active", historical: false },
  { mode: "restart_active", historical: true },
  { mode: "queue_after_active", historical: true },
  { mode: "queue_after_active", historical: false },
] as const)(
  "keeps unowned MCP work separate for $mode (historical: $historical)",
  ({ mode, historical }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { started, steered, interrupted, layer, startFirstTurnFrom } =
          yield* nextTurnSelectionHarness("unowned-steering", true);
        yield* Effect.gen(function* () {
          const engine = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = yield* startFirstTurnFrom("mcp");
          const [active] = (yield* engine.getThreadProjection(threadId)).runs;
          assert.isDefined(active);
          assert.isNull(active.demandId);
          const omitDemand = Effect.fn("omitDemand")(function* () {
            const sink = yield* EventSink.EventSinkV2;
            const now = yield* DateTime.now;
            const { runs } = yield* engine.getThreadProjection(threadId);
            yield* sink.write({
              events: runs.map(({ demandId: _owner, ...run }) => ({
                id: EventId.make(`legacy:${runs.length}:${run.id}`),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: run,
              })),
            });
          });
          if (historical) yield* omitDemand();
          const messageId = MessageId.make("unowned");
          yield* engine.dispatch({
            type: "message.dispatch",
            threadId,
            commandId: CommandId.make("send-unowned"),
            messageId,
            text: "continue independently",
            attachments: [],
            dispatchMode:
              mode === "queue_after_active"
                ? { type: mode }
                : { type: mode, targetRunId: active.id },
            ...(historical ? {} : { demandId: null }),
            createdBy: "agent",
            creationSource: "mcp",
          });
          const queued = (yield* engine.getThreadProjection(threadId)).runs.find(
            (run) => run.userMessageId === messageId,
          );
          assert.equal(queued?.status, "queued");
          assert.isNull(queued?.demandId);
          if (mode === "queue_after_active") {
            if (historical) yield* omitDemand();
            const rejection = yield* engine
              .dispatch({
                type: "queued-message.promote-to-steer",
                threadId,
                commandId: CommandId.make("promote"),
                queuedRunId: queued!.id,
                targetRunId: active.id,
              })
              .pipe(Effect.flip);
            assert.include(String(rejection.cause), "separate turn");
          }
          yield* worker.drain();
          assert.lengthOf(started, 1);
          assert.deepEqual(steered, []);
          assert.deepEqual(interrupted, []);
          assert.equal(
            (yield* engine.getThreadProjection(threadId)).runs.find((run) => run.id === queued!.id)
              ?.status,
            "queued",
          );
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect("an owner can steer a historical run directly and by promoting a queued message", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "historical-user-steering",
      );
      yield* Effect.gen(function* () {
        const engine = yield* Orchestrator.OrchestratorV2;
        const threadId = yield* startFirstTurn;
        const [first] = (yield* engine.getThreadProjection(threadId)).runs;
        const { demandId: _owner, ...legacy } = first!;
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [
            {
              id: EventId.make("historical-owner"),
              type: "run.updated",
              threadId,
              runId: legacy.id,
              occurredAt: yield* DateTime.now,
              payload: legacy,
            },
          ],
        });
        for (const delivery of ["steer_active", "queue_after_active"] as const) {
          yield* engine.dispatch({
            type: "message.dispatch",
            threadId,
            commandId: CommandId.make(delivery),
            messageId: MessageId.make(delivery),
            text: delivery,
            attachments: [],
            dispatchMode:
              delivery === "steer_active"
                ? { type: delivery, targetRunId: legacy.id }
                : { type: delivery },
            createdBy: "user",
            creationSource: "mobile",
          });
        }
        const queued = (yield* engine.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "queued",
        )!;
        yield* engine.dispatch({
          type: "queued-message.promote-to-steer",
          threadId,
          commandId: CommandId.make("promote"),
          queuedRunId: queued.id,
          targetRunId: legacy.id,
        });
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        assert.deepEqual(steered, ["steer_active", "queue_after_active"]);
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect.each([
  { source: "web" as const, historical: false },
  { source: "mobile" as const, historical: true },
])(
  "keeps an accepted guest message in its own queued run ($source, historical: $historical)",
  ({ source, historical }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { steered, layer, startFirstTurn } =
          yield* nextTurnSelectionHarness("guest-promotion");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const threadId = yield* startFirstTurn;
          const now = yield* DateTime.now;
          const shareId = GuestShareId.make("share:guest-promotion");
          const guestMessageId = GuestMessageId.make("guest:question");
          const messageId = MessageId.make("accept-guest");
          yield* orchestrator.dispatch({
            type: "thread.guest-share.open",
            commandId: CommandId.make("open"),
            threadId,
            shareId,
            host: "env.t3.test",
            access: "approve",
            expiresAt: DateTime.formatIso(DateTime.add(now, { hours: 24 })),
          });
          yield* orchestrator.dispatch({
            type: "thread.guest-share.redeem",
            commandId: CommandId.make("redeem"),
            threadId,
            shareId,
            guestName: "Guest",
          });
          yield* orchestrator.dispatch({
            type: "thread.guest-message.submit",
            commandId: CommandId.make("submit"),
            threadId,
            shareId,
            guestMessageId,
            text: "Review this separately",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(messageId),
            threadId,
            messageId,
            guestMessageId,
            text: "",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: source,
          });
          const before = yield* orchestrator.getThreadProjection(threadId);
          const active = before.runs.find((run) => run.status === "running");
          const queued = before.runs.find((run) => run.userMessageId === messageId);
          assert.isDefined(active);
          assert.isDefined(queued);
          assert.isString(queued.demandId);
          assert.notEqual(queued.demandId, active.demandId);
          assert.equal(
            before.messages.find((message) => message.id === messageId)?.context?.guest
              ?.guestMessageId,
            guestMessageId,
          );
          if (historical) {
            const sink = yield* EventSink.EventSinkV2;
            yield* sink.write({
              events: before.runs.map(({ demandId: _owner, ...run }) => ({
                id: EventId.make(`legacy:${run.id}`),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: run,
              })),
            });
          }
          const rejection = yield* orchestrator
            .dispatch({
              type: "queued-message.promote-to-steer",
              commandId: CommandId.make("promote-guest"),
              threadId,
              queuedRunId: queued.id,
              targetRunId: active.id,
            })
            .pipe(Effect.flip);
          assert.equal(rejection._tag, "OrchestratorDispatchError");
          assert.include(String(rejection.cause), "must run as a separate turn");
          const after = yield* orchestrator.getThreadProjection(threadId);
          const pending = after.runs.find((run) => run.id === queued.id);
          assert.equal(pending?.status, "queued");
          assert.equal(pending?.demandId, historical ? undefined : queued.demandId);
          assert.equal(
            after.messages.find((message) => message.id === messageId)?.runId,
            queued.id,
          );
          yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
          assert.deepEqual(steered, []);
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect("force sends multiple queued messages and can force send a requeued message again", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "multiple-promoted-messages",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const queue = (text: string, commandId: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(commandId),
          threadId,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      for (const text of ["one", "two", "remaining"]) yield* queue(text, `queue-${text}`);
      const promote = Effect.fn("test.promote")(function* (text: string, commandId: string) {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const queued = projection.runs.find(
          (run) =>
            run.status === "queued" && run.userMessageId === MessageId.make(`message:${text}`),
        )!;
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make(commandId),
          threadId,
          queuedRunId: queued.id,
          targetRunId: started[0]!.runId,
        });
      });
      yield* promote("one", "promote-one");
      yield* promote("two", "promote-two");
      yield* worker.drain();
      assert.deepEqual(steered, ["one", "two"]);

      const requeuedId = MessageId.make("message:one");
      const unchangedId = MessageId.make("message:two");
      for (const messageId of [requeuedId, unchangedId]) {
        yield* orchestrator.dispatch({
          type: "thread.message.star",
          commandId: CommandId.make(`star:${messageId}`),
          threadId,
          messageId,
          starred: true,
        });
      }

      // The completion-race fallback redispatches the same message into the queue.
      const redispatch = yield* queue("one", "requeue-one");
      assert.deepEqual(
        redispatch.storedEvents.find(({ event }) => event.type === "thread.message-stars-updated")
          ?.event.payload,
        [unchangedId],
      );
      const requeued = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        requeued.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === "message:one",
        )?.status,
        "pending",
      );
      assert.deepEqual(requeued.thread.starredMessageIds, [unchangedId]);
      yield* promote("one", "promote-one-again");
      yield* worker.drain();
      assert.deepEqual(steered, ["one", "two", "one"]);
      assert.lengthOf(started, 1);
      const final = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        final.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
        [MessageId.make("message:remaining")],
      );
      for (const text of ["one", "two"]) {
        const items = final.turnItems.filter(
          (item) => item.type === "user_message" && item.messageId === `message:${text}`,
        );
        assert.lengthOf(items, 1);
        assert.equal(items[0]?.status, "completed");
      }
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps a message queued when send now races with a running turn", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness("send-queued-race");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queue"),
        threadId,
        messageId: MessageId.make("message:queued"),
        text: "queued",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const before = yield* orchestrator.getThreadProjection(threadId);
      const queued = before.runs.find((run) => run.status === "queued")!;
      const error = yield* orchestrator
        .dispatch({
          type: "queued-run.start",
          commandId: CommandId.make("send-now"),
          threadId,
          runId: queued.id,
        })
        .pipe(Effect.flip);
      yield* worker.drain();
      assert.equal(error._tag, "OrchestratorDispatchError");
      assert.equal(started.length, 1);
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(after.runs, before.runs);
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #19210 a provider that can restart the turn must still steer, since restarting ends its native subagents
it.effect(
  "steers a changed turn-scoped selection into a running turn the provider could restart",
  () =>
    Effect.gen(function* () {
      const { started, steered, steeredSelections, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness("steering-selection-change", true);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const steer = (id: string, selection: ModelSelection) =>
          orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(id),
              threadId,
              messageId: MessageId.make(`message:${id}`),
              text: id,
              attachments: [],
              modelSelection: selection,
              dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(Effect.andThen(worker.drain()));

        yield* steer("steer-changed", composerSelection);
        const changed = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, ["steer-changed"]);
        assert.equal(started.length, 1);
        assert.lengthOf(changed.attempts, 1);
        assert.equal(changed.runs[0]?.status, "running");
        assert.deepEqual(changed.runs[0]?.modelSelection, runSelection);
        assert.deepEqual(changed.thread.modelSelection, composerSelection);

        yield* steer("steer-reverted", runSelection);
        const reverted = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, ["steer-changed", "steer-reverted"]);
        assert.lengthOf(reverted.attempts, 1);
        assert.deepEqual(reverted.thread.modelSelection, runSelection);

        const otherSelection = {
          instanceId: ProviderInstanceId.make("codex-work"),
          model: "other",
        };
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [
            {
              id: EventId.make("switched-away"),
              type: "thread.provider-switched",
              threadId,
              providerInstanceId: otherSelection.instanceId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...reverted.thread,
                providerInstanceId: otherSelection.instanceId,
                modelSelection: otherSelection,
              },
            },
          ],
        });
        yield* steer("steer-back", runSelection);
        const back = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, ["steer-changed", "steer-reverted", "steer-back"]);
        // The adapter gets each steer's selection so it can switch the live turn, and back.
        assert.deepEqual(steeredSelections, [composerSelection, runSelection, runSelection]);
        assert.equal(back.thread.providerInstanceId, instanceId);
        assert.deepEqual(back.thread.modelSelection, runSelection);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("restarts the turn for an image when native steering takes text only", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-text-only-attachment",
      true,
      true,
      Effect.void,
      false,
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const before = yield* orchestrator.getThreadProjection(threadId);
      const originalStart = before.runs[0]!.startedAt;
      assert.isNotNull(originalStart);
      // A feedback card the run showed before the restart, still waiting for the user.
      const card = {
        type: "feedback_request.record" as const,
        threadId,
        runId: before.runs[0]!.id,
        nodeId: before.runs[0]!.rootNodeId!,
        turnItemId: TurnItemId.make("turn-item:feedback-request:steer"),
        preview: {
          kind: "bug" as const,
          subject: "general",
          expected: "a",
          actual: "b",
          workaround: "",
          trace: null,
        },
      };
      yield* orchestrator.dispatch({
        ...card,
        commandId: CommandId.make("feedback-pending"),
        feedbackStatus: "pending",
      });
      yield* TestClock.adjust("10 seconds");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer-image"),
        threadId,
        messageId: MessageId.make("message:steer-image"),
        text: "look at this",
        attachments: [
          {
            type: "image",
            id: ChatAttachmentId.make("steer-image"),
            name: "screenshot.png",
            mimeType: "image/png",
            sizeBytes: 4,
          },
        ],
        modelSelection: runSelection,
        dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs[0]?.id, before.runs[0]?.id);
      assert.deepEqual(after.runs[0]?.startedAt, originalStart);
      assert.equal(after.attempts[0]?.status, "superseded");
      const restartedAt = yield* DateTime.now;
      assert.deepEqual(after.attempts[1]?.startedAt, restartedAt);
      assert.deepEqual(
        after.nodes.find((node) => node.id === after.runs[0]?.rootNodeId)?.startedAt,
        restartedAt,
      );
      assert.deepEqual(steered, []);
      assert.deepEqual(
        started.map((turn) => [turn.message.text, turn.message.attachments.length]),
        [
          ["first", 0],
          ["look at this", 1],
        ],
      );
      // The restart replaced the root, and the user's answer can still close the card.
      assert.notEqual(after.runs[0]?.rootNodeId, card.nodeId);
      yield* orchestrator.dispatch({
        ...card,
        commandId: CommandId.make("feedback-sent"),
        feedbackStatus: "sent",
      });
      const closed = (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.id === card.turnItemId,
      );
      assert.deepInclude(closed, {
        status: "completed",
        feedbackStatus: "sent",
        nodeId: card.nodeId,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["complete", "stop-before-end", "deleted"] as const)(
  "starts a steer that missed the turn in its place on the saved next-turn selection: %s",
  (timing) =>
    Effect.gen(function* () {
      const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `steering-selection-follow-up-${timing}`,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "late steer",
          attachments: [],
          modelSelection: composerSelection,
          dispatchMode: { type: "steer_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("queued-later"),
          threadId,
          messageId: MessageId.make("message:queued-later"),
          text: "queued later",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        if (timing === "stop-before-end") {
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop"),
            threadId,
            runId: first.runId,
            holdQueue: true,
          });
        }
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: first.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        if (timing === "deleted") {
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const pendingSteers = (yield* outbox.listByCommandId(CommandId.make("steer"))).filter(
            (effect) => effect.request.type === "provider-turn.steer",
          );
          assert.deepEqual(
            pendingSteers.map((effect) => effect.status),
            ["pending"],
          );
          yield* orchestrator.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("delete"),
            threadId,
          });
          yield* worker.drain();
          assert.deepEqual(
            (yield* outbox.listByCommandId(CommandId.make("steer")))
              .filter((effect) => effect.status !== "succeeded")
              .map((effect) => [effect.request.type, effect.status]),
            [],
          );
          // The worker's fallback for the missed steer was accepted, not merely skipped.
          const fallback = yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:steer-follow-up:${pendingSteers[0]!.id}`),
            threadId,
            messageId: MessageId.make("message:steer"),
            text: "late steer",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.isTrue(fallback.replayed);
          assert.equal(started.length, 1);
          return;
        }
        yield* worker.drain();
        if (timing === "stop-before-end") {
          const queued = (yield* orchestrator.getThreadProjection(threadId)).runs
            .filter((run) => run.status === "queued")
            .toSorted((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0));
          assert.deepEqual(
            queued.map((run) => [run.userMessageId, run.queueHeld === true]),
            [
              [MessageId.make("message:steer"), true],
              [MessageId.make("message:queued-later"), true],
            ],
          );
          return;
        }
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, []);
        assert.equal(started.length, 2);
        assert.equal(started[1]?.message.messageId, MessageId.make("message:steer"));
        assert.deepEqual(started[1]?.modelSelection, composerSelection);
        assert.deepEqual(projection.thread.modelSelection, composerSelection);
        const message = projection.turnItems.find(
          (item) =>
            item.type === "user_message" && item.messageId === MessageId.make("message:steer"),
        );
        assert.equal(message?.runId, started[1]!.runId);
        assert.isAbove(
          message!.ordinal,
          Math.max(
            ...projection.turnItems
              .filter((item) => item.runId === first.runId)
              .map((item) => item.ordinal),
          ),
        );
      }).pipe(Effect.provide(layer));
    }),
);

const declinedSteerTimings = [
  "complete",
  "stop-before-decline",
  "stop-after-decline",
  "queued-model",
  "two-steers",
] as const;

it.effect.each(declinedSteerTimings)(
  "persists a declined steer without blocking the worker: %s",
  (timing) =>
    Effect.gen(function* () {
      let beforeDecline: Effect.Effect<void> = Effect.void;
      const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `steering-declined-${timing}`,
        false,
        true,
        Effect.void,
        true,
        undefined,
        (turn) =>
          Effect.suspend(() => beforeDecline).pipe(
            Effect.andThen(
              Effect.fail(
                new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                }),
              ),
            ),
          ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const stop = orchestrator
          .dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop"),
            threadId,
            runId: first.runId,
            holdQueue: true,
          })
          .pipe(Effect.asVoid, Effect.orDie);
        if (timing === "stop-before-decline") beforeDecline = stop;
        const steerSelection = { ...runSelection, model: "steer-model" };
        if (timing === "queued-model") {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("queued-model"),
            threadId,
            messageId: MessageId.make("message:queued-model"),
            text: "already queued",
            attachments: [],
            modelSelection: composerSelection,
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          beforeDecline = Effect.forEach(["queued-later", "steer-later", "queued-last"], (id) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(id),
              threadId,
              messageId: MessageId.make(`message:${id}`),
              text: id,
              attachments: [],
              dispatchMode:
                id === "steer-later"
                  ? { type: "steer_active", targetRunId: first.runId }
                  : { type: "queue_after_active" },
              createdBy: "user",
              creationSource: "web",
            }),
          ).pipe(Effect.asVoid, Effect.orDie);
        }
        if (timing === "two-steers") {
          // The second steer arrives before the first is declined.
          beforeDecline = orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("steer-second"),
              threadId,
              messageId: MessageId.make("message:steer-second"),
              text: "second",
              attachments: [],
              dispatchMode: { type: "steer_active", targetRunId: first.runId },
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(
              Effect.andThen(Effect.sync(() => (beforeDecline = Effect.void))),
              Effect.asVoid,
              Effect.orDie,
            );
        }
        const messageId = MessageId.make("message:declined");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId,
          messageId,
          text: "follow up",
          attachments: [],
          ...(timing === "queued-model" ? { modelSelection: steerSelection } : {}),
          dispatchMode: { type: "steer_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        const pending = yield* orchestrator.getThreadProjection(threadId);
        const queued = pending.runs.find(
          (run) => run.userMessageId === messageId && run.id !== first.runId,
        );
        const effects = yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(
          CommandId.make("steer"),
        );
        assert.deepEqual(
          effects.map((effect) => [effect.request.type, effect.status]),
          [["provider-turn.steer", "succeeded"]],
        );
        assert.equal(started.length, 1);
        if (timing === "stop-before-decline") {
          assert.isUndefined(queued);
          return;
        }
        assert.equal(queued?.status, "queued");
        assert.equal(queued?.userMessageId, messageId);
        if (timing === "queued-model") {
          assert.deepEqual(queued?.modelSelection, steerSelection);
          assert.deepEqual(
            pending.runs
              .filter((run) => run.status === "queued")
              .toSorted(
                (left, right) =>
                  (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
              )
              .map((run) => run.userMessageId),
            [
              MessageId.make("message:queued-model"),
              messageId,
              MessageId.make("message:queued-later"),
              MessageId.make("message:steer-later"),
              MessageId.make("message:queued-last"),
            ],
          );
          return;
        }
        if (timing === "two-steers") {
          assert.deepEqual(
            pending.runs
              .filter((run) => run.status === "queued")
              .toSorted(
                (left, right) =>
                  (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
              )
              .map((run) => run.userMessageId),
            [messageId, MessageId.make("message:steer-second")],
          );
          return;
        }
        if (timing === "stop-after-decline") {
          yield* stop;
          yield* worker.drain();
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          const held = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(held.runs.find((run) => run.id === queued?.id)?.queueHeld, true);
          assert.equal(started.length, 1);
          return;
        }
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const turn = pending.providerTurns[0]!;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: first.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        assert.equal(started.length, 2);
        assert.equal(started[1]?.message.messageId, messageId);
        assert.equal(started[1]?.runId, queued?.id);
      }).pipe(Effect.provide(layer));
    }),
);

const wakeMessageId = MessageId.make("message:wake");
const isWake = (command: { readonly type: string }) =>
  command.type === "message.dispatch" && "delegatedCompletion" in command;

const wakeTaskId = NodeId.make("task:wake");

/** A finished task of the running first turn, which takes its result while it runs. */
const finishedTask = Effect.fn("finishedTask")(function* (
  threadId: ThreadId,
  turn: ProviderAdapter.ProviderAdapterV2TurnInput,
  taskId: NodeId,
  state: "pending" | "claimed",
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
    (run) => run.id === turn.runId,
  )!;
  const now = yield* DateTime.now;
  return {
    id: EventId.make(`event:${taskId}`),
    type: "subagent.updated" as const,
    threadId,
    runId: turn.runId,
    nodeId: taskId,
    occurredAt: now,
    payload: {
      id: taskId,
      threadId,
      runId: turn.runId,
      demandId: parentRun.demandId ?? null,
      parentNodeId: turn.rootNodeId,
      origin: "app_owned" as const,
      createdBy: "agent" as const,
      driver,
      providerInstanceId: instanceId,
      providerThreadId: null,
      childThreadId: null,
      nativeTaskRef: null,
      prompt: "Do background work",
      title: "Background test",
      model: null,
      completionWake: "always" as const,
      completionDelivery: { state, observedByRunId: null },
      status: "completed" as const,
      result: "done",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  };
});

/** Ends a task of the running first turn and sends its result, which steers into that turn. */
const sendWakeIntoTurn = Effect.fn("sendWakeIntoTurn")(function* (
  threadId: ThreadId,
  turn: ProviderAdapter.ProviderAdapterV2TurnInput,
  waitsForSeat = false,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make("event:wake:cohort"),
        type: "run.delegated-completion-updated",
        threadId,
        runId: turn.runId,
        occurredAt: yield* DateTime.now,
        payload: {
          runId: turn.runId,
          delegatedCompletion: {
            disposition: "open",
            nextGeneration: 2,
            delivery: { generation: 1, messageId: wakeMessageId, taskIds: [wakeTaskId] },
          },
        },
      },
      yield* finishedTask(threadId, turn, wakeTaskId, "claimed"),
    ],
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("wake"),
    threadId,
    messageId: wakeMessageId,
    text: "Delegated task completed",
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    delegatedCompletion: { parentRunId: turn.runId, generation: 1, taskIds: [wakeTaskId] },
    ...(waitsForSeat ? { deliversResult: true } : {}),
    createdBy: "agent",
    creationSource: "server",
  });
});

/** Completes the running first turn and starts what queued behind it. */
const completeTurn = Effect.fn("completeTurn")(function* (
  threadId: ThreadId,
  first: ProviderAdapter.ProviderAdapterV2TurnInput,
  events: Queue.Enqueue<ProviderAdapter.ProviderAdapterV2Event>,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
  const settled = yield* orchestrator.streamDomainEvents.pipe(
    Stream.filter(
      (event) =>
        event.type === "run.updated" &&
        event.payload.id === first.runId &&
        event.payload.status === "completed",
    ),
    Stream.take(1),
    Stream.runDrain,
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* Queue.offer(events, {
    type: "provider_turn.updated",
    driver,
    providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
  });
  yield* Queue.offer(events, {
    type: "turn.terminal",
    driver,
    providerThreadId: turn.providerThreadId,
    providerTurnId: turn.id,
    runOrdinal: first.runOrdinal,
    status: "completed",
    failure: null,
    threadDisposition: "reusable",
  });
  yield* Fiber.join(settled);
  yield* worker.drain();
  yield* orchestrator.resumeQueuedRuns;
  yield* worker.drain();
});

const wakeEffects = Effect.gen(function* () {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  return (yield* outbox.listByCommandId(CommandId.make("wake"))).map((effect) => [
    effect.request.type,
    effect.status,
    effect.attemptCount,
  ]);
});
const queuedMessageIds = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    return queuedRunsInDeliveryOrder(projection).map((run) => run.userMessageId);
  });

const sendUserMessage = Effect.fn("sendUserMessage")(function* (
  threadId: ThreadId,
  id: string,
  dispatchMode:
    | { readonly type: "queue_after_active" }
    | { readonly type: "steer_active"; readonly targetRunId: RunId },
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(id),
    threadId,
    messageId: MessageId.make(`message:${id}`),
    text: id,
    attachments: [],
    modelSelection: runSelection,
    dispatchMode,
    createdBy: "user",
    creationSource: "web",
  });
});
/** Resolves once the continuation worker has handled every request this thread made before. */
const continuationsHandled = Effect.fn("continuationsHandled")(function* (threadId: ThreadId) {
  const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const handled = yield* Deferred.make<void>();
  yield* requests.offer({
    threadId,
    providerThreadId: ProviderThreadId.make(`provider-thread:${threadId}`),
    driver,
    detail: null,
    messageId: MessageId.make("message:sentinel"),
    dispatchIfCurrent: () => Deferred.succeed(handled, undefined).pipe(Effect.as(Option.none())),
  });
  yield* Deferred.await(handled);
});

// regression: #41509 a declined steer of a delegated completion wake must still queue the wake
it.effect.each([false, true])(
  "queues a delegated completion wake whose steer the provider declined (waits for a seat: %s)",
  (waitsForSeat) =>
    Effect.gen(function* () {
      const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "steering-declined-delegated-completion",
        false,
        true,
        Effect.void,
        true,
        undefined,
        declineSteer,
      );
      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        yield* sendWakeIntoTurn(threadId, started[0]!, waitsForSeat);
        yield* worker.drain();
        assert.deepEqual(
          yield* wakeEffects,
          [["provider-turn.steer", "succeeded", 1]],
          "the declined steer's queue fallback was rejected",
        );
        assert.deepEqual(yield* queuedMessageIds(threadId), [wakeMessageId]);

        yield* completeTurn(threadId, started[0]!, events);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const wake = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === wakeMessageId && run.id !== started[0]!.runId,
        );
        // The turn gave its seat up when it ended, so only the line may start a result it never read.
        assert.deepEqual(
          [started[1]?.message.messageId, wake?.queueHeldByRepoCap],
          waitsForSeat ? [undefined, true] : [wakeMessageId, undefined],
        );
      }).pipe(Effect.provide(layer));
    }),
);

// regression: AB#24007 a refused steer fallback retried in the effect outbox, then was lost
it.effect("queues a wake behind the running turn that could only run it as its own", () =>
  Effect.gen(function* () {
    const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-wake-needs-turn",
      false,
      true,
      Effect.void,
      true,
      undefined,
      (turn) =>
        Effect.fail(
          new ProviderAdapter.ProviderAdapterSteerRunError({
            driver,
            providerThreadId: turn.providerThread.id,
            providerTurnId: turn.providerTurnId,
            requiresNewTurn: true,
          }),
        ),
      [],
      false,
      { runContinuationWorker: true },
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const queued = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "run.created" && event.payload.userMessageId === wakeMessageId,
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* sendWakeIntoTurn(threadId, started[0]!);
      yield* worker.drain();
      assert.deepEqual(yield* wakeEffects, [["provider-turn.steer", "succeeded", 1]]);
      yield* Fiber.join(queued);

      yield* completeTurn(threadId, started[0]!, events);
      assert.deepEqual(
        started.map((turn) => turn.message.messageId),
        [MessageId.make("message:first"), wakeMessageId],
      );
    }).pipe(Effect.provide(layer));
  }),
);

// regression: AB#24007 a declined wake of a turned-off provider stayed open with nothing to send it
it.effect("drops a declined wake once its provider is turned off", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-declined-wake-disabled",
      false,
      true,
      Effect.void,
      true,
      undefined,
      declineSteer,
      [],
      false,
      {
        runContinuationWorker: true,
        wrapThreadDispatch: (dispatch) => (command) =>
          isWake(command)
            ? Effect.fail(
                new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                  projectId: ProjectId.make("project:wake"),
                  instanceId,
                }),
              )
            : dispatch(command),
      },
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const dropped = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "subagent.updated" &&
            event.payload.completionDelivery?.state === "disposed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* sendWakeIntoTurn(threadId, started[0]!);
      yield* worker.drain();
      assert.deepEqual(yield* wakeEffects, [["provider-turn.steer", "succeeded", 1]]);
      const seen = yield* Fiber.join(dropped).pipe(
        Effect.timeoutOption("30 seconds"),
        TestClock.withLive,
      );
      assert.isTrue(Option.isSome(seen), "the turned-off provider's wake stayed open");
      assert.isUndefined((yield* orchestrator.getThreadShell(threadId))?.undeliveredResults);
    }).pipe(Effect.provide(layer));
  }),
);

// regression: AB#24007 a refused steer fallback had a second retry loop and never showed its reason
it.effect("keeps one retry loop for a declined wake the chat refuses, and shows why", () =>
  Effect.gen(function* () {
    const noAccount = "Auto found no account for this model.";
    let refusing = true;
    const attempts: string[] = [];
    const attempted = yield* Queue.unbounded<void>();
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-declined-wake-refused",
      false,
      true,
      Effect.void,
      true,
      undefined,
      (turn) => (turn.message.messageId === wakeMessageId ? declineSteer(turn) : Effect.void),
      [],
      false,
      {
        runContinuationWorker: true,
        wrapThreadDispatch: (dispatch) => (command) => {
          if (!isWake(command)) return dispatch(command);
          attempts.push(command.commandId);
          Queue.offerUnsafe(attempted, undefined);
          return refusing
            ? Effect.fail(
                new Orchestrator.OrchestratorAutoRouteUnavailableError({
                  commandId: command.commandId,
                  detail: noAccount,
                }),
              )
            : dispatch(command);
        },
      },
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const shownHold = Effect.map(
        orchestrator.getThreadShell(threadId),
        (shell) => shell?.undeliveredResults?.held,
      );
      /** Whether the wake was tried; when it was, also waits for what its refusal leads to. */
      const triedAgain = Queue.take(attempted).pipe(
        Effect.timeoutOption("30 seconds"),
        TestClock.withLive,
        Effect.map(Option.isSome),
        Effect.tap((tried) => (tried ? continuationsHandled(threadId) : Effect.void)),
      );
      /** No time passes here, so only an offer can try the wake again. */
      const triesAgainAtOnce = Effect.fnUntraced(function* <E>(
        cause: string,
        act: Effect.Effect<unknown, E, Orchestrator.OrchestratorV2>,
      ) {
        yield* Queue.clear(attempted);
        const before = attempts.length;
        yield* act.pipe(Effect.orDie);
        yield* worker.drain();
        assert.isTrue(yield* triedAgain, `${cause} did not try the wake again`);
        assert.lengthOf(attempts, before + 1);
      });
      /** No wait between two tries is longer than this. */
      const passLongestWait = TestClock.adjust("5 minutes").pipe(Effect.andThen(triedAgain));
      const firstTurn = started[0]!.runId;

      yield* sendWakeIntoTurn(threadId, started[0]!);
      yield* worker.drain();
      assert.deepEqual(yield* wakeEffects, [["provider-turn.steer", "succeeded", 1]]);
      assert.isTrue(yield* triedAgain, "the declined steer was not queued");
      assert.isTrue(yield* triedAgain, "the refused wake was not handed over");
      // A refusal this young is not shown yet, and is as easily ended by a message.
      yield* triesAgainAtOnce(
        "the early message",
        sendUserMessage(threadId, "early", { type: "queue_after_active" }),
      );
      yield* triesAgainAtOnce("a restart", orchestrator.recoverDelegatedTasks);
      assert.isUndefined(yield* shownHold);

      for (let step = 0; step < 3 && (yield* shownHold) === undefined; step += 1) {
        assert.isTrue(yield* passLongestWait, "the refused wake was not tried again");
      }
      assert.equal((yield* shownHold)?.reason, noAccount);
      yield* triesAgainAtOnce(
        "the accepted steer",
        sendUserMessage(threadId, "steer", { type: "steer_active", targetRunId: firstTurn }),
      );
      assert.deepEqual(steered.slice(-1), ["steer"]);
      yield* triesAgainAtOnce(
        "the queued message",
        sendUserMessage(threadId, "later", { type: "queue_after_active" }),
      );

      refusing = false;
      yield* Queue.clear(attempted);
      const before = attempts.length;
      assert.isTrue(yield* passLongestWait);
      assert.lengthOf(attempts, before + 1);
      assert.lengthOf(new Set(attempts), attempts.length);
      assert.isUndefined(yield* shownHold);
      // The chat took the wake after the queued messages, so it runs after them, and once.
      assert.deepEqual(yield* queuedMessageIds(threadId), [
        MessageId.make("message:early"),
        MessageId.make("message:later"),
        wakeMessageId,
      ]);
    }).pipe(Effect.provide(layer));
  }),
);

// regression: AB#24007 a declined wake whose last result was read started a turn with no text
it.effect.each([
  { last: "read after the turn declined the wake", sibling: false },
  { last: "read after the turn declined the wake", sibling: true },
  { last: "read before the steer failed", sibling: true },
  { last: "read while the wake waited in the queue", sibling: true },
  { last: "dropped after the turn declined the wake", sibling: true },
] as const)("ends a wake whose last result was $last (a sibling waits: $sibling)", (test) =>
  Effect.gen(function* () {
    const steering = yield* Deferred.make<void>();
    const answerSteer = yield* Deferred.make<void>();
    const tries: Array<{ readonly fallback: boolean; readonly taskIds: ReadonlyArray<string> }> =
      [];
    let refusing = test.last !== "read while the wake waited in the queue";
    const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-emptied-wake",
      false,
      true,
      Effect.void,
      true,
      undefined,
      (turn) =>
        turn.message.messageId === wakeMessageId
          ? Deferred.succeed(steering, undefined).pipe(
              Effect.andThen(Deferred.await(answerSteer)),
              Effect.andThen(declineSteer(turn)),
            )
          : Effect.void,
      [],
      false,
      {
        runContinuationWorker: true,
        wrapThreadDispatch: (dispatch) => (command) => {
          if (command.type !== "message.dispatch" || command.delegatedCompletion === undefined)
            return dispatch(command);
          const { taskIds } = command.delegatedCompletion;
          // The worker builds its follow-up before it runs it, so count what runs.
          return Effect.suspend(() => {
            if (refusing)
              return Effect.fail(
                new Orchestrator.OrchestratorAutoRouteUnavailableError({
                  commandId: command.commandId,
                  detail: "Auto found no account for this model.",
                }),
              );
            tries.push({
              fallback: command.commandId.startsWith("command:steer-follow-up:"),
              taskIds,
            });
            return dispatch(command);
          });
        },
      },
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      const siblingId = NodeId.make("task:sibling");

      yield* sendWakeIntoTurn(threadId, first);
      const steer = yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(steering);
      // A result that finishes while the wake is under way waits for it.
      if (test.sibling)
        yield* (yield* EventSink.EventSinkV2).write({
          events: [yield* finishedTask(threadId, first, siblingId, "pending")],
        });
      const answered = Deferred.succeed(answerSteer, undefined).pipe(
        Effect.andThen(Fiber.join(steer)),
        Effect.andThen(continuationsHandled(threadId)),
      );
      if (test.last !== "read before the steer failed") yield* answered;

      refusing = false;
      const { runs, subagents } = yield* orchestrator.getThreadProjection(threadId);
      const commandId = CommandId.make("last-result");
      yield* orchestrator.dispatch(
        test.last === "dropped after the turn declined the wake"
          ? {
              type: "delegated_task.completion-delivery.dispose",
              commandId,
              parentThreadId: threadId,
              taskId: wakeTaskId,
            }
          : {
              type: "delegated_task.completion-delivery.observe",
              commandId,
              threadId,
              taskId: wakeTaskId,
              observedByRunId: first.runId,
              observedByAttemptId: runs.find((run) => run.id === first.runId)!.activeAttemptId,
              providerInstanceId: instanceId,
              resultFingerprint: Orchestrator.terminalTaskResultFingerprint(
                subagents.find((task) => task.id === wakeTaskId)!,
              )!,
              source: "explicit",
            },
      );
      yield* answered;
      // No wait between two tries is longer than this.
      yield* TestClock.adjust("5 minutes");
      yield* continuationsHandled(threadId);
      yield* worker.drain();
      yield* completeTurn(threadId, first, events);

      const told = test.sibling ? [siblingId] : [];
      assert.deepEqual(
        started.map((turn) => turn.message.messageId),
        [MessageId.make("message:first")],
      );
      // A steer that fails after the read still sends its wake on once; nothing tries it again.
      const sentOn =
        test.last === "read before the steer failed" ||
        test.last === "read while the wake waited in the queue"
          ? [{ fallback: true, taskIds: [wakeTaskId] }]
          : [];
      assert.deepEqual(tries, [
        ...sentOn,
        ...told.map((taskId) => ({ fallback: false, taskIds: [taskId] })),
      ]);
      assert.lengthOf(steered, 1 + told.length);
      for (const taskId of told) assert.include(steered[1], taskId);
      const ended = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(
        ended.runs.find((run) => run.id === first.runId)?.delegatedCompletion?.delivery,
      );
      assert.isUndefined((yield* orchestrator.getThreadShell(threadId))?.undeliveredResults);
    }).pipe(Effect.provide(layer));
  }),
);

// regression: AB#24007 a wake whose steer used up its tries stayed in the turn that never read it
it.effect.each([
  { failure: "the provider keeps failing without saying why", unclear: true, tries: 5 },
  { failure: "the first record of the miss fails", failOnce: "miss", unclear: false, tries: 2 },
  { failure: "the last try cannot record the miss", failOnce: "miss", unclear: true, tries: 6 },
  { failure: "the last try cannot read the wake", failOnce: "wake", unclear: true, tries: 6 },
] as const)("queues a wake when $failure", ({ tries, unclear, ...test }) =>
  Effect.gen(function* () {
    let failNext = "failOnce" in test ? test.failOnce : undefined;
    let failRead = false;
    const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-wake-used-up",
      false,
      true,
      Effect.void,
      true,
      undefined,
      (turn) =>
        unclear
          ? Effect.fail(
              new ProviderAdapter.ProviderAdapterSteerRunError({
                driver,
                providerThreadId: turn.providerThread.id,
                providerTurnId: turn.providerTurnId,
                cause: "turn is not active",
              }),
            )
          : declineSteer(turn),
      [],
      false,
      {
        runContinuationWorker: true,
        wrapThreadDispatch: (dispatch) => (command) =>
          Effect.suspend(() => {
            if (command.type === "delegated_task.completion-delivery.miss" && failNext === "miss") {
              failNext = undefined;
              failRead = true;
            }
            return dispatch(command);
          }),
        wrapProjectionStore: (store) => ({
          ...store,
          getThreadRecords: (threadId, fields, filter) =>
            Effect.suspend(() => {
              // Only a steer that is given up reads these together.
              if (failNext === "wake" && fields.join() === "messages,runs,attempts") {
                failNext = undefined;
                failRead = true;
              }
              if (!failRead) return store.getThreadRecords(threadId, fields, filter);
              failRead = false;
              return Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }));
            }),
        }),
      },
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* sendWakeIntoTurn(threadId, started[0]!);
      if (unclear)
        yield* sendUserMessage(threadId, "person", {
          type: "steer_active",
          targetRunId: started[0]!.runId,
        });
      // The chat's steers run one after another, so the person's five tries follow the wake's.
      for (let attempt = 0; attempt < tries + 5; attempt += 1) {
        yield* worker.drain();
        yield* TestClock.adjust("30 seconds");
      }
      assert.deepEqual(
        yield* wakeEffects,
        [["provider-turn.steer", "succeeded", tries]],
        "the wake's steer gave up without sending the wake on",
      );
      assert.deepEqual(yield* queuedMessageIds(threadId), [wakeMessageId]);
      // Only a wake is known to be safe to tell twice; a person's message waits for the turn's end.
      if (unclear)
        assert.deepEqual(
          (yield* outbox.listByCommandId(CommandId.make("person"))).map((effect) => effect.status),
          ["failed"],
        );

      yield* completeTurn(threadId, started[0]!, events);
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(
        runs.filter((run) => run.userMessageId === wakeMessageId),
        1,
      );
      assert.include(
        started.map((turn) => turn.message.messageId),
        wakeMessageId,
      );
    }).pipe(Effect.provide(layer));
  }),
);

// regression: AB#24007 one failed read was stored as a refusal, so no later try could queue it
it.effect("queues a person's declined message after the first try to queue it fails", () =>
  Effect.gen(function* () {
    let failFollowUp = true;
    let failRead = false;
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-person-follow-up-read-fails",
      false,
      true,
      Effect.void,
      true,
      undefined,
      declineSteer,
      [],
      false,
      {
        wrapThreadDispatch: (dispatch) => (command) =>
          Effect.suspend(() => {
            if (command.commandId.startsWith("command:steer-follow-up:") && failFollowUp) {
              failFollowUp = false;
              failRead = true;
            }
            return dispatch(command);
          }),
        wrapProjectionStore: (store) => ({
          ...store,
          getThreadRecords: (threadId, fields, filter) =>
            Effect.suspend(() => {
              if (!failRead) return store.getThreadRecords(threadId, fields, filter);
              failRead = false;
              return Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }));
            }),
        }),
      },
    );
    yield* Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* sendUserMessage(threadId, "person", {
        type: "steer_active",
        targetRunId: started[0]!.runId,
      });
      for (let attempt = 0; attempt < 5; attempt += 1) {
        yield* worker.drain();
        yield* TestClock.adjust("30 seconds");
      }
      assert.isFalse(failFollowUp);
      assert.deepEqual(
        (yield* outbox.listByCommandId(CommandId.make("person"))).map((effect) => [
          effect.status,
          effect.attemptCount,
        ]),
        [["succeeded", 2]],
      );
      assert.deepEqual(yield* queuedMessageIds(threadId), [MessageId.make("message:person")]);
    }).pipe(Effect.provide(layer));
  }),
);

// regression: AB#24007 a wake whose offer failed after its commit had no retry until a restart
it.effect("sends a reserved wake later when its offer fails, and keeps what was committed", () =>
  Effect.gen(function* () {
    let failOffers = false;
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-wake-offer-fails",
      false,
      true,
      Effect.void,
      true,
      undefined,
      undefined,
      [],
      false,
      {
        runContinuationWorker: true,
        wrapProjectionStore: (store) => ({
          ...store,
          getRunIdsWithCompletionDelivery: (threadId) =>
            Effect.suspend(() =>
              failOffers
                ? Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }))
                : store.getRunIdsWithCompletionDelivery(threadId),
            ),
        }),
      },
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      const siblingId = NodeId.make("task:sibling");
      yield* orchestrator.recoverDelegatedTasks;
      yield* sendWakeIntoTurn(threadId, first);
      yield* (yield* EventSink.EventSinkV2).write({
        events: [yield* finishedTask(threadId, first, siblingId, "pending")],
      });

      failOffers = true;
      yield* worker.drain();
      assert.deepEqual(
        yield* wakeEffects,
        [["provider-turn.steer", "succeeded", 1]],
        "an offer that failed after the commit failed the accepted wake",
      );
      yield* sendUserMessage(threadId, "later", { type: "queue_after_active" });
      const keepWake = orchestrator.dispatch({
        type: "delegated_task.wake-policy",
        commandId: CommandId.make("wake-policy"),
        parentThreadId: threadId,
        taskId: siblingId,
        completionWake: "always",
      });
      yield* keepWake;
      yield* keepWake;
      assert.deepEqual(yield* queuedMessageIds(threadId), [MessageId.make("message:later")]);
      assert.lengthOf(steered, 1);

      failOffers = false;
      const sent = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "message.updated" &&
            event.payload.delegatedCompletion?.taskIds.includes(siblingId) === true,
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("5 minutes");
      const seen = yield* Fiber.join(sent).pipe(
        Effect.timeoutOption("30 seconds"),
        TestClock.withLive,
      );
      assert.isTrue(Option.isSome(seen), "nothing sent the reserved wake again");
      yield* worker.drain();
      assert.lengthOf(steered, 2);
      assert.include(steered[1], siblingId);

      yield* TestClock.adjust("10 minutes");
      yield* continuationsHandled(threadId);
      yield* worker.drain();
      assert.lengthOf(steered, 2);
    }).pipe(Effect.provide(layer));
  }),
);

// regression: AB#24007 a steer that failed late took the run its wake had moved to for its own
it.effect("sends a wake once when its steer fails after the wake was queued", () =>
  Effect.gen(function* () {
    const { events, started, steerEntered, releaseSteer, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness(
        "steering-wake-fails-late",
        false,
        true,
        Effect.void,
        true,
        undefined,
        undefined,
        [],
        true,
        { runContinuationWorker: true },
      );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const next = (reached: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(reached),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* sendWakeIntoTurn(threadId, started[0]!);
      const steering = yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(steerEntered);

      // The turn ends before its run does, so the next accepted message sends the unread wake.
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      const turnEnded = yield* next(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "completed",
      );
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Fiber.join(turnEnded);
      const wakeQueued = yield* next(
        (event) => event.type === "run.created" && event.payload.userMessageId === wakeMessageId,
      );
      yield* sendUserMessage(threadId, "later", { type: "queue_after_active" });
      yield* Fiber.join(wakeQueued);

      yield* Deferred.succeed(releaseSteer, undefined);
      yield* Fiber.join(steering);
      yield* continuationsHandled(threadId);
      assert.deepEqual(yield* wakeEffects, [["provider-turn.steer", "succeeded", 1]]);
      const queuedOnce = [wakeMessageId, MessageId.make("message:later")];
      assert.deepEqual(yield* queuedMessageIds(threadId), queuedOnce);

      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      const wake = {
        threadId,
        parentRunId: started[0]!.runId,
        generation: 1,
        messageId: wakeMessageId,
      };
      const late = [
        ...runs.map((run) => ({
          ...wake,
          type: "delegated_task.completion-delivery.miss" as const,
          commandId: CommandId.make(`late-miss:${run.id}`),
          missedByRunId: run.id,
        })),
        {
          ...wake,
          type: "delegated_task.completion-delivery.hold" as const,
          commandId: CommandId.make("late-hold"),
          since: "2026-12-31T10:00:00.000Z",
          reason: null,
        },
      ];
      for (const command of late) {
        assert.lengthOf((yield* orchestrator.dispatch(command)).storedEvents, 0, command.commandId);
      }
      assert.isUndefined((yield* orchestrator.getThreadShell(threadId))?.undeliveredResults?.held);
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #26695 cancelling a Copilot prompt to steer it kills its background agents
it.effect("queues a steer until the turn ends when the provider cannot steer it", () =>
  Effect.gen(function* () {
    const { events, started, steered, interrupted, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("steering-unsupported", false, false);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      const messageId = MessageId.make("message:steer");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId,
        text: "follow up",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "steer",
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();

      const held = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(steered, []);
      assert.deepEqual(interrupted, []);
      assert.equal(started.length, 1);
      assert.equal(held.runs.find((run) => run.id === first.runId)?.status, "running");
      const queued = held.runs.find((run) => run.userMessageId === messageId);
      assert.equal(queued?.status, "queued");

      const settled = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === first.runId &&
            event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const turn = held.providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();

      assert.deepEqual(interrupted, []);
      assert.equal(started.length, 2);
      assert.equal(started[1]?.runId, queued?.id);
      assert.equal(started[1]?.message.text, "follow up");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "refuses a limited caller's steer into a turn started before its thread was lowered",
  () =>
    Effect.gen(function* () {
      const { steered, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness("steer-above-limit");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        // Codex keeps its session, and its running turn the full-access policy it started with.
        yield* orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("lower"),
          threadId,
          runtimeMode: "approval-required",
        });
        const activeDemandId =
          (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.demandId ?? null;
        const steer = {
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "follow up",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "steer",
          demandId: activeDemandId,
          createdBy: "agent",
          creationSource: "mcp",
        } as const;
        const refused = yield* orchestrator
          .dispatch(steer)
          .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
        assert.ok(refused._tag === "OrchestratorThreadAboveModeLimitError");
        assert.equal(refused.runtimeMode, "full-access");
        yield* worker.drain();
        assert.deepEqual(steered, []);

        // The refusal records nothing, and a caller without the limit still reaches the turn.
        yield* orchestrator.dispatch(steer);
        yield* worker.drain();
        assert.lengthOf(steered, 1);

        // The turn's own record decides: one that started within the limit takes the steer.
        const attempt = (yield* orchestrator.getThreadProjection(threadId)).attempts[0]!;
        assert.deepEqual(attempt.startedModes, {
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("started-supervised"),
              type: "run-attempt.updated",
              threadId,
              occurredAt: yield* DateTime.now,
              payload: { ...attempt, startedModes: supervised },
            },
          ],
        });
        yield* orchestrator
          .dispatch({
            ...steer,
            commandId: CommandId.make("steer-within"),
            messageId: MessageId.make("message:steer-within"),
          })
          .pipe(Effect.provideService(DispatchModeLimit, supervised));
        yield* worker.drain();
        assert.lengthOf(steered, 2);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("queues a limited caller's steer into a turn that is not running yet", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness("steer-not-ready");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* startFirstTurn;
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("turn-not-ready"),
            type: "provider-turn.updated",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: { ...turn, status: "pending" },
          },
        ],
      });
      const activeDemandId =
        (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.demandId ?? null;
      const steer = (name: string) =>
        ({
          type: "message.dispatch",
          commandId: CommandId.make(name),
          threadId,
          messageId: MessageId.make(`message:${name}`),
          text: "follow up",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
          demandId: activeDemandId,
          createdBy: "agent",
          creationSource: "mcp",
        }) as const;
      const queuedBy = Effect.fn("queuedBy")(function* (name: string) {
        return (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make(`message:${name}`),
        )!;
      });
      // Every MCP caller carries a limit; one at full access parks its steer like the owner.
      yield* orchestrator.dispatch(steer("parked")).pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
      );
      const parked = yield* queuedBy("parked");
      assert.equal(parked.steerWhenReadyRunId, started[0]!.runId);

      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower"),
        threadId,
        runtimeMode: "approval-required",
      });
      // A parked steer is delivered by the server itself, which carries no caller limit.
      yield* orchestrator
        .dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("edit-parked"),
          threadId,
          runId: parked.id,
          text: "rewritten",
        })
        .pipe(Effect.provideService(DispatchModeLimit, supervised));
      assert.isUndefined((yield* queuedBy("parked")).steerWhenReadyRunId);

      yield* orchestrator
        .dispatch(steer("steer"))
        .pipe(Effect.provideService(DispatchModeLimit, supervised));
      const queued = yield* queuedBy("steer");
      assert.isUndefined(queued.steerWhenReadyRunId);

      yield* orchestrator
        .dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: queued.id,
          targetRunId: started[0]!.runId,
        })
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      const kept = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.id === queued.id,
      )!;
      assert.equal(kept.status, "queued");
      assert.isUndefined(kept.steerWhenReadyRunId);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("refuses a limited caller's answer to a turn started above its limit", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness("answer-above");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* startFirstTurn;
      const now = yield* DateTime.now;
      const requestId = RuntimeRequestId.make("request:question");
      const session = (yield* orchestrator.getThreadProjection(threadId)).providerSessions[0]!;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("question"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: requestId,
              nodeId: started[0]!.rootNodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: { type: "live", providerSessionId: session.id },
              createdAt: now,
              resolvedAt: null,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower"),
        threadId,
        runtimeMode: "approval-required",
      });
      const respond = {
        type: "runtime-request.respond",
        commandId: CommandId.make("respond"),
        threadId,
        requestId,
        decision: "accept",
      } as const;
      const refused = yield* orchestrator
        .dispatch(respond)
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.ok(refused._tag === "OrchestratorThreadAboveModeLimitError");
      assert.equal(refused.runtimeMode, "full-access");

      yield* orchestrator.dispatch(respond);
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runtimeRequests[0]?.status,
        "resolved",
      );
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #39404 a later agent message steers ahead of one queued behind /compact
it.effect("delivers agent messages queued behind /compact before a later one steers", () =>
  Effect.gen(function* () {
    const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "agent-order-after-compact",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const nextRunning = Effect.fn("nextRunning")(function* () {
        return yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      });
      const lock = (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(
        threadId,
        Effect.void,
      );
      const finishTurn = Effect.fn("finishTurn")(function* (index: number) {
        const turnInput = started[index]!;
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
          (candidate) => candidate.runAttemptId === turnInput.attemptId,
        )!;
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === turnInput.runId &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: turnInput.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
      });
      yield* finishTurn(0);
      const compactRunning = yield* nextRunning();
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("compact"),
        threadId,
        messageId: MessageId.make("message:compact"),
        text: "/compact",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(compactRunning);
      yield* lock;
      const sendFromAgent = (codeword: string) =>
        Effect.gen(function* () {
          const active = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (run) => run.status === "running",
          )!;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send-${codeword}`),
            threadId,
            messageId: MessageId.make(`message:${codeword}`),
            text: codeword,
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: active.id },
            deliveryIntent: "auto",
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: ThreadId.make("thread:orchestrator"),
          });
          yield* worker.drain();
        });
      yield* sendFromAgent("ALPHA");
      yield* sendFromAgent("BRAVO");
      const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.filter(
        (run) => run.status === "queued",
      );
      assert.lengthOf(queued, 2);
      assert.deepEqual(steered, []);

      const alphaRunning = yield* nextRunning();
      yield* finishTurn(1);
      yield* Fiber.join(alphaRunning);
      yield* lock;
      assert.deepEqual(
        started.map((turn) => turn.message.text.split("\n").at(-1)),
        ["first", "/compact", "ALPHA"],
      );

      yield* sendFromAgent("CHARLIE");
      const delivered = [...steered, ...started.slice(3).map((turn) => turn.message.text)]
        .map((text) => text.split("\n").at(-1))
        .filter((text) => text === "BRAVO" || text === "CHARLIE");
      // Whatever reaches the agent so far does so in send order: CHARLIE never before BRAVO.
      assert.deepEqual(delivered, ["BRAVO", "CHARLIE"].slice(0, delivered.length));
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #41455 one sender's queued message holds back another sender's automatic steer
it.effect("an agent's automatic send steers past another sender's queued message", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "agent-steer-past-other-sender",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const active = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "running",
      )!;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send-first"),
        threadId,
        messageId: MessageId.make("message:queued-first"),
        text: "queued first",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("thread:sender-a"),
      });
      yield* worker.drain();
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send-urgent"),
        threadId,
        messageId: MessageId.make("message:urgent"),
        text: "urgent",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: active.id },
        deliveryIntent: "auto",
        demandId: active.demandId ?? null,
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("thread:sender-c"),
      });
      yield* worker.drain();

      assert.lengthOf(started, 1);
      assert.deepEqual(
        steered.map((text) => text.split("\n").at(-1)),
        ["urgent"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #33454 a steer that restarts a completion wake run left its cohort claimed forever
const restartCompletionWake = Effect.fn("restartCompletionWake")(function* (
  harness: Pick<
    Effect.Success<ReturnType<typeof nextTurnSelectionHarness>>,
    "events" | "started" | "startFirstTurn"
  >,
  siblingFinishesFirst: boolean,
  userRunBeforeWake = false,
  intentNamesTarget = false,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const sink = yield* EventSink.EventSinkV2;
  const threadId = yield* harness.startFirstTurn;
  const watchRun = (runId: string, status: string) =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === runId &&
          event.payload.status === status,
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
  const watchTurnRunning = (ordinal: number) =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) =>
          event.type === "provider-turn.updated" &&
          event.payload.status === "running" &&
          event.payload.ordinal === ordinal,
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
  const finishTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
    Effect.gen(function* () {
      const providerTurn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
        (candidate) => candidate.runAttemptId === turn.attemptId,
      )!;
      const settled = yield* watchRun(turn.runId, "completed");
      yield* Queue.offer(harness.events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: {
          ...providerTurn,
          status: "completed",
          completedAt: yield* DateTime.now,
        },
      });
      yield* Queue.offer(harness.events, {
        type: "turn.terminal",
        driver,
        providerThreadId: providerTurn.providerThreadId,
        providerTurnId: providerTurn.id,
        runOrdinal: turn.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();
    });

  const origin = harness.started[0]!;
  const firstTaskId = NodeId.make("task:steered-wake-first");
  const siblingTaskId = NodeId.make("task:steered-wake-sibling");
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [firstTaskId, siblingTaskId].map((taskId) => ({
      id: EventId.make(`event:seed:${taskId}`),
      type: "subagent.updated" as const,
      threadId,
      runId: origin.runId,
      nodeId: taskId,
      occurredAt: now,
      payload: {
        id: taskId,
        threadId,
        runId: origin.runId,
        parentNodeId: origin.rootNodeId,
        origin: "app_owned" as const,
        createdBy: "agent" as const,
        driver,
        providerInstanceId: instanceId,
        providerThreadId: null,
        childThreadId: null,
        remoteChild: {
          environmentId: EnvironmentId.make("environment:box"),
          threadId: ThreadId.make(`thread:remote:${taskId}`),
          label: "box",
        },
        nativeTaskRef: null,
        prompt: "Do background work",
        title: null,
        model: null,
        completionWake: "always" as const,
        completionDelivery: { state: "pending" as const, observedByRunId: null },
        status: "running" as const,
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    })),
  });
  yield* finishTurn(origin);
  // The wake queues behind a user run that started after the origin run finished.
  if (userRunBeforeWake) {
    const userRunning = yield* watchTurnRunning(2);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:user-run"),
      threadId,
      messageId: MessageId.make("message:user-run"),
      text: "unrelated question",
      attachments: [],
      modelSelection: runSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(userRunning);
  }

  const completeTask = (taskId: NodeId) =>
    orchestrator.dispatch({
      type: "delegated_task.remote.complete",
      commandId: CommandId.make(`command:remote-complete:${taskId}`),
      parentThreadId: threadId,
      taskId,
      status: "completed",
      result: `${taskId} finished`,
      stoppedThere: "ran-out",
    });
  yield* completeTask(firstTaskId);
  const firstDelivery = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
    (run) => run.id === origin.runId,
  )!.delegatedCompletion!.delivery!;
  assert.deepEqual(firstDelivery.taskIds, [firstTaskId]);
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("command:first-wake"),
    threadId,
    messageId: firstDelivery.messageId,
    text: "Delegated task completed",
    attachments: [],
    modelSelection: runSelection,
    dispatchMode: { type: "queue_after_active" },
    delegatedCompletion: {
      parentRunId: origin.runId,
      generation: firstDelivery.generation,
      taskIds: firstDelivery.taskIds,
    },
    createdBy: "agent",
    creationSource: "server",
  });
  const wakeOrdinal = userRunBeforeWake ? 3 : 2;
  const wakeRunning = yield* watchTurnRunning(wakeOrdinal);
  if (userRunBeforeWake) yield* finishTurn(harness.started[1]!);
  yield* orchestrator.resumeQueuedRuns;
  yield* worker.drain();
  yield* Fiber.join(wakeRunning);
  const wake = harness.started[wakeOrdinal - 1]!;
  assert.equal(wake.message.messageId, firstDelivery.messageId);
  if (userRunBeforeWake) {
    // The wake's run holds a compaction, so the origin run's records are older than the window.
    const compactedAt = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:wake-compaction"),
          type: "turn-item.updated" as const,
          threadId,
          runId: wake.runId,
          nodeId: wake.rootNodeId,
          occurredAt: compactedAt,
          payload: {
            id: TurnItemId.make("item:wake-compaction"),
            threadId,
            runId: wake.runId,
            nodeId: wake.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1_000,
            status: "completed" as const,
            title: null,
            startedAt: compactedAt,
            completedAt: compactedAt,
            updatedAt: compactedAt,
            type: "compaction" as const,
            driver,
          },
        },
      ],
    });
  }

  if (siblingFinishesFirst) {
    yield* completeTask(siblingTaskId);
  }

  // The provider cannot steer natively, so the steer restarts the wake run.
  const steeredRunning = yield* watchTurnRunning(wakeOrdinal + 1);
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("command:steer-wake"),
    threadId,
    messageId: MessageId.make("message:steer-wake"),
    text: "also check the logs",
    attachments: [],
    modelSelection: runSelection,
    ...(intentNamesTarget
      ? { dispatchMode: { type: "start_immediately" as const }, deliveryIntent: "restart" as const }
      : { dispatchMode: { type: "steer_active" as const, targetRunId: wake.runId } }),
    createdBy: "user",
    creationSource: "web",
  });
  yield* worker.drain();
  yield* Fiber.join(steeredRunning);
  const steered = harness.started[wakeOrdinal]!;
  assert.equal(steered.runId, wake.runId);
  assert.equal(
    (yield* orchestrator.getThreadProjection(threadId)).attempts.find(
      (attempt) => attempt.id === steered.attemptId,
    )?.reason,
    "steering_restart",
  );
  return {
    threadId,
    origin,
    wake,
    steered,
    firstTaskId,
    siblingTaskId,
    watchRun,
    finishTurn,
    completeTask,
  };
});

it.effect("wakes the parent for a sibling result after a steer restarts the completion wake", () =>
  Effect.gen(function* () {
    const harness = yield* nextTurnSelectionHarness("steered-completion-wake", true, false);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const {
        threadId,
        origin,
        wake,
        steered,
        firstTaskId,
        siblingTaskId,
        watchRun,
        finishTurn,
        completeTask,
      } = yield* restartCompletionWake(harness, false);

      // A follow-up queued behind the wake starts once the terminal-run listener has settled it.
      const followUp = MessageId.make("message:follow-up");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:follow-up"),
        threadId,
        messageId: followUp,
        text: "follow up",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const followUpRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === followUp,
      )!;
      const followUpStarted = yield* watchRun(followUpRun.id, "starting");
      yield* finishTurn(steered);
      yield* Fiber.join(followUpStarted);
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.id === wake.runId,
        )?.status,
        "completed",
      );

      yield* completeTask(siblingTaskId);
      const final = yield* orchestrator.getThreadProjection(threadId);
      const tasks = new Map(
        final.subagents.map((task) => [task.id, task.completionDelivery?.state]),
      );
      assert.deepInclude(
        final.runs.find((run) => run.id === origin.runId)?.delegatedCompletion?.delivery ?? {},
        { generation: 2, taskIds: [siblingTaskId] },
        "the sibling finished after the steered wake but no new completion wake was reserved",
      );
      assert.equal(tasks.get(siblingTaskId), "claimed");
      assert.equal(
        tasks.get(firstTaskId),
        "delivered",
        "the steered wake run's own task stays claimed after that run completed",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([false, true])(
  "settles a steered completion wake whose parent run is before the last compaction (restart by intent: %s)",
  (intentNamesTarget) =>
    Effect.gen(function* () {
      const harness = yield* nextTurnSelectionHarness(
        `steered-wake-after-compaction-${intentNamesTarget}`,
        true,
        false,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, steered, firstTaskId, finishTurn } = yield* restartCompletionWake(
          harness,
          false,
          true,
          intentNamesTarget,
        );
        yield* finishTurn(steered);
        const tasks = (yield* orchestrator.getThreadProjection(threadId)).subagents;
        assert.equal(
          tasks.find((task) => task.id === firstTaskId)?.completionDelivery?.state,
          "delivered",
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "offers the next completion wake when a steer restarts a wake a sibling finished behind",
  () =>
    Effect.gen(function* () {
      const harness = yield* nextTurnSelectionHarness(
        "steered-completion-wake-behind",
        true,
        false,
      );
      const offers: ProviderContinuationRequests.ProviderContinuationRequest[] = [];
      const requests = Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
        offer: (request) => Effect.sync(() => void offers.push(request)),
        take: Effect.never,
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, origin, firstTaskId, siblingTaskId } = yield* restartCompletionWake(
          harness,
          true,
        );
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const delivery = projection.runs.find((run) => run.id === origin.runId)?.delegatedCompletion
          ?.delivery;
        assert.deepInclude(delivery ?? {}, { generation: 2, taskIds: [siblingTaskId] });
        const tasks = new Map(
          projection.subagents.map((task) => [task.id, task.completionDelivery?.state]),
        );
        assert.equal(tasks.get(firstTaskId), "delivered");
        assert.equal(tasks.get(siblingTaskId), "claimed");
        assert.deepEqual(offers.at(-1)?.delegatedCompletion, {
          parentRunId: origin.runId,
          generation: 2,
          messageId: delivery!.messageId,
        });
      }).pipe(Effect.provide(harness.layer.pipe(Layer.provide(requests))));
    }),
);

// Codex flushes held drafts after the final answer; reserve their pre-steer position before turn end.
it.effect("keeps a held commentary draft before the steer when turn end flushes it", () =>
  Effect.gen(function* () {
    const { events, started, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("steering-held-draft");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      const now = yield* DateTime.now;
      const assistantItem = (id: string, text: string, streaming: boolean) =>
        ({
          type: "turn_item.updated",
          driver,
          turnItem: {
            id: TurnItemId.make(id),
            threadId,
            runId: first.runId,
            nodeId: first.rootNodeId,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: streaming ? "running" : "completed",
            title: null,
            startedAt: now,
            completedAt: streaming ? null : now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make(`message:${id}`),
            text,
            streaming,
          },
        }) satisfies ProviderAdapter.ProviderAdapterV2Event;
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );

      yield* Queue.offer(events, assistantItem("draft", "Let me look at the", true));
      const commentaryWritten = yield* watch(
        (event) => event.type === "turn-item.updated" && event.payload.id === "commentary",
      );
      yield* Queue.offer(events, assistantItem("commentary", "Checking the popover.", false));
      yield* Fiber.join(commentaryWritten);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId: MessageId.make("message:steer"),
        text: "fix the popover",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: first.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();

      const settled = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === first.runId &&
          event.payload.status === "completed",
      );
      yield* Queue.offer(events, assistantItem("answer", "All fixed.", false));
      yield* Queue.offer(events, assistantItem("draft", "Let me look at the", false));
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();

      const items = (yield* orchestrator.getThreadProjection(threadId)).turnItems
        .toSorted((left, right) => left.ordinal - right.ordinal)
        .flatMap((item) =>
          item.type === "user_message"
            ? [String(item.messageId)]
            : item.type === "assistant_message"
              ? [String(item.id)]
              : [],
        );
      assert.deepEqual(items, ["message:first", "draft", "commentary", "message:steer", "answer"]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["auto", "deferred", "promote-edited"] as const)(
  "rejects expanded steering input before commit: %s",
  (delivery) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { started, steered, interrupted, layer, startFirstTurn } =
          yield* nextTurnSelectionHarness(`oversized-steer-${delivery}`, true);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const sink = yield* EventSink.EventSinkV2;
          const threadId = yield* startFirstTurn;
          const first = started[0]!;
          const citation = serializeAssistantCitation({
            version: 1,
            environmentId: EnvironmentId.make("env"),
            threadId,
            messageId: MessageId.make("assistant"),
            text: "\u0001".repeat(8_000),
            start: 0,
            end: 8_000,
            prefix: "",
            suffix: "",
          });
          const text = `${"x".repeat(80_000)}${citation}`;
          // Context excerpts are not part of the limit, matching the web composer's check.
          const largeContextText =
            "Read [one](t3-context://v1/terminal/one) and [two](t3-context://v1/terminal/two)";
          const context = {
            version: 1 as const,
            records: (["one", "two"] as const).map((id) => ({
              version: 1 as const,
              kind: "terminal" as const,
              contextId: ComposerContextId.make(id),
              label: id,
              terminalId: "terminal",
              terminalLabel: "Terminal",
              lineStart: 1,
              lineEnd: 1,
              text: "y".repeat(COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS),
            })),
          };
          assert.isBelow(text.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
          assert.isAbove(
            expandAssistantCitationsForProvider(text).length,
            PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
          );
          assert.isAbove(
            projectComposerContextForProvider({
              text: largeContextText,
              records: context.records,
            }).length,
            PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
          );
          if (delivery === "deferred") {
            const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("turn-not-ready"),
                  type: "provider-turn.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...turn, status: "pending" },
                },
              ],
            });
          }
          const commandId = CommandId.make("oversized-steer");
          let command: Parameters<typeof orchestrator.dispatch>[0] = {
            type: "message.dispatch",
            commandId,
            threadId,
            messageId: MessageId.make("oversized"),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            deliveryIntent: delivery === "deferred" ? "steer" : "auto",
            createdBy: "user",
            creationSource: "mobile",
          };
          if (delivery === "promote-edited") {
            yield* orchestrator.dispatch({
              ...command,
              commandId: CommandId.make("queue"),
              text: "Initially valid queued message",
              dispatchMode: { type: "queue_after_active" },
              deliveryIntent: undefined,
            });
            const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
              (run) => run.status === "queued",
            )!;
            yield* orchestrator.dispatch({
              type: "queued-run.edit",
              commandId: CommandId.make("edit"),
              threadId,
              runId: queued.id,
              text,
            });
            command = {
              type: "queued-message.promote-to-steer",
              commandId,
              threadId,
              queuedRunId: queued.id,
              targetRunId: first.runId,
            };
          }
          const before = yield* orchestrator.getThreadProjection(threadId);
          const sequence = yield* orchestrator.getThreadEventSequence(threadId);
          const error = yield* orchestrator.dispatch(command).pipe(Effect.flip);
          assert.instanceOf(error, Orchestrator.OrchestratorCommandRejectedError);
          assert.equal(
            userFacingDispatchErrorMessage(error),
            "Message exceeds 120,000 characters after expanding quotes. Shorten it and try again.",
          );
          assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
          assert.deepEqual(yield* sink.readByCommandId({ commandId }).pipe(Stream.runCollect), []);
          yield* worker.drain();
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
          assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), before);
          assert.deepEqual(steered, []);
          assert.deepEqual(interrupted, []);
          assert.lengthOf(started, 1);
          if (delivery === "auto") {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("large-context-steer"),
              threadId,
              messageId: MessageId.make("large-context"),
              text: largeContextText,
              context,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              deliveryIntent: "auto",
              createdBy: "user",
              creationSource: "mobile",
            });
            yield* worker.drain();
            assert.lengthOf(steered, 1);
          }
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect("steers a promoted queued message with the selection it was queued with", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "promote-queued-selection",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queued"),
        threadId,
        messageId: MessageId.make("message:queued"),
        text: "queued",
        attachments: [],
        modelSelection: composerSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: queuedRun.id,
        targetRunId: started[0]!.runId,
      });
      yield* worker.drain();

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(steered, ["queued"]);
      assert.deepEqual(projection.thread.modelSelection, composerSelection);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("steers a promoted scheduled delivery with the thread's current selection", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "promote-scheduled-selection",
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const activeDemandId =
          (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.demandId ?? null;
        // Bound scheduled tasks send like ScheduledTaskService: no model of their own.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("scheduled"),
          threadId,
          messageId: MessageId.make("message:scheduled"),
          scheduledTaskId: ScheduledTaskId.make("task:scheduled"),
          text: "scheduled",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          demandId: activeDemandId,
          createdBy: "user",
          creationSource: "web",
        });
        const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "queued",
        )!;
        assert.deepEqual(queuedRun.modelSelection, runSelection);
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("select-composer"),
          threadId,
          modelSelection: composerSelection,
        });
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: queuedRun.id,
          targetRunId: started[0]!.runId,
        });
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, [
          '[T3 Code: scheduled task "task:scheduled" sent this prompt, not the user typing in this chat.]\n\nscheduled',
        ]);
        assert.deepEqual(projection.thread.modelSelection, composerSelection);
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("steers a deferred agent message on a pick made while it waited", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, steered, steeredSelections, layer, startFirstTurn, events } =
        yield* nextTurnSelectionHarness("deferred-agent-steer-selection");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("turn-not-ready"),
              type: "provider-turn.updated",
              threadId,
              occurredAt: yield* DateTime.now,
              payload: { ...turn, status: "pending" },
            },
          ],
        });
        const activeDemandId =
          (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.demandId ?? null;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("agent-steer"),
          threadId,
          messageId: MessageId.make("message:agent-steer"),
          text: "agent steer",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
          demandId: activeDemandId,
          createdBy: "agent",
          creationSource: "mcp",
        });
        const deferred = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "queued",
        )!;
        assert.equal(deferred.steerWhenReadyRunId, started[0]!.runId);
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("select-composer"),
          threadId,
          modelSelection: composerSelection,
        });
        const promoted = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === deferred.id &&
              event.payload.status === "cancelled",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(events, { type: "provider_turn.updated", driver, providerTurn: turn });
        yield* Fiber.join(promoted);
        yield* worker.drain();

        assert.lengthOf(steered, 1);
        assert.deepEqual(steeredSelections, [composerSelection]);
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).thread.modelSelection,
          composerSelection,
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

const claudeSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-test",
};
const claudeAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
  instanceId: claudeSelection.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("the Claude instance never starts a turn here"),
};

// Queues a scheduled delivery behind the Codex turn, stops that turn (Stop holds the queue), then
// switches the thread to Claude: a thread changes instance only while no run is active.
const scheduledDeliveryAfterClaudeSwitch = (name: string, text: string) =>
  Effect.gen(function* () {
    const harness = yield* nextTurnSelectionHarness(
      name,
      false,
      true,
      Effect.void,
      true,
      undefined,
      undefined,
      [claudeAdapter],
    );
    const queueAndSwitch = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* harness.startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("scheduled"),
        threadId,
        messageId: MessageId.make("message:scheduled"),
        scheduledTaskId: ScheduledTaskId.make("task:scheduled"),
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      assert.equal(queuedRun.providerInstanceId, instanceId);
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const first = harness.started[0]!;
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: first.runId,
        holdQueue: true,
      });
      yield* worker.drain();
      const stopped = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.equal(stopped.find((run) => run.id === first.runId)?.status, "interrupted");
      const held = stopped.find((run) => run.id === queuedRun.id);
      assert.equal(held?.status, "queued");
      assert.isTrue(held?.queueHeld);
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("select-claude"),
        threadId,
        modelSelection: claudeSelection,
      });
      return { threadId, queuedRun };
    });
    return { ...harness, queueAndSwitch };
  });

it.effect("checks an edited scheduled /goal against the thread's current provider", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { layer, queueAndSwitch } = yield* scheduledDeliveryAfterClaudeSwitch(
        "edit-scheduled-goal",
        "scheduled",
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, queuedRun } = yield* queueAndSwitch;
        const editError = yield* orchestrator
          .dispatch({
            type: "queued-run.edit",
            commandId: CommandId.make("edit"),
            threadId,
            runId: queuedRun.id,
            text: "/goal pause",
          })
          .pipe(Effect.flip);

        assert.match(String(editError.cause), /Claude goals cannot be paused or resumed/);
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).messages.find(
            (message) => message.id === queuedRun.userMessageId,
          )?.text,
          "scheduled",
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("checks a queued scheduled /goal against the thread's current provider at start", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, layer, queueAndSwitch } = yield* scheduledDeliveryAfterClaudeSwitch(
        "start-scheduled-goal",
        "/goal pause",
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const { threadId, queuedRun } = yield* queueAndSwitch;
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume"),
          threadId,
        });
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        const failure = projection.turnItems.find(
          (item) => item.type === "error" && item.runId === queuedRun.id,
        );
        assert.equal(started.length, 1);
        assert.equal(projection.runs.find((run) => run.id === queuedRun.id)?.status, "failed");
        assert.equal(
          failure?.type === "error" ? failure.failure.code : null,
          "queued_start_failed",
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("marks the model switch on a promoted message that restarts the turn", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "promote-restart-switch",
      true,
      false,
    );
    const otherSelection = { ...runSelection, model: "other-model" };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queued"),
        threadId,
        messageId: MessageId.make("message:queued"),
        text: "queued",
        attachments: [],
        modelSelection: otherSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: queuedRun.id,
        targetRunId: started[0]!.runId,
      });
      yield* worker.drain();

      const promoted = (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.type === "user_message" && item.messageId === "message:queued",
      );
      assert.deepEqual(promoted?.type === "user_message" ? promoted.modelSwitch : undefined, {
        from: runSelection,
        to: otherSelection,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps a queued message queued when promoted into a run that Stop reached", () =>
  Effect.gen(function* () {
    const { drainPastStop, started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("steering-after-stop");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queued"),
        threadId,
        messageId: MessageId.make("message:queued"),
        text: "queued",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      // The worker has not delivered the interrupt yet, so the run still reads as running.
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: first.runId,
        holdQueue: true,
      });

      const promoteError = yield* orchestrator
        .dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: queuedRun.id,
          targetRunId: first.runId,
        })
        .pipe(Effect.flip);
      yield* drainPastStop(interruptedRun(first.runId), Effect.void);

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(promoteError._tag, "OrchestratorDispatchError");
      assert.deepEqual(steered, []);
      const queued = projection.runs.find((run) => run.id === queuedRun.id);
      assert.equal(queued?.status, "queued");
      assert.isTrue(queued?.queueHeld);
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #32891 a restart that Stop already reached is lost
it.effect.each([false, true])(
  "refuses a steer after Stop (provider turn ready: %s)",
  (providerTurnReady) =>
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness("restart-after-stop");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        // The worker has not delivered the interrupt yet, so the run still reads as running.
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId: first.runId,
        });
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        if (!providerTurnReady) {
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("turn-not-ready"),
                type: "provider-turn.updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: { ...turn, status: "pending" },
              },
            ],
          });
        }
        const steerError = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("steer"),
            threadId,
            messageId: MessageId.make("message:steer"),
            text: "steer",
            attachments: [],
            modelSelection: runSelection,
            dispatchMode: { type: "steer_active", targetRunId: first.runId },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.flip);
        assert.equal(steerError._tag, "OrchestratorDispatchError");
        assert.include(String(steerError.cause), "is stopping and cannot be steered");
        if (!providerTurnReady) {
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("restore-ready-turn"),
                type: "provider-turn.updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: turn,
              },
            ],
          });
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("restart"),
          threadId,
          messageId: MessageId.make("message:restart"),
          text: "restart",
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "restart_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();

        assert.deepEqual(steered, []);
        assert.deepEqual(
          started.map((turn) => turn.message.text),
          ["first", "restart"],
        );
      }).pipe(Effect.provide(layer));
    }),
);

// regression: #32891 a restart that arrives after the turn ended is lost
it.effect.each([
  { status: "completed", settled: true },
  { status: "completed", settled: false },
  { status: "interrupted", settled: true },
  { status: "interrupted", settled: false },
  { status: "cancelled", settled: false },
] as const)(
  "starts a restart that missed the turn ($status, run settled: $settled) as a new turn",
  ({ status, settled: runSettled }) =>
    Effect.gen(function* () {
      const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `restart-after-${status}-${runSettled ? "settled" : "unsettled"}`,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        const turnEnded = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.payload.id === turn.id &&
              event.payload.status === status,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status, completedAt: yield* DateTime.now },
        });
        yield* Fiber.join(turnEnded);
        const settleRun = Effect.gen(function* () {
          const settled = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === first.runId &&
                event.payload.status !== "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* Queue.offer(events, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            runOrdinal: first.runOrdinal,
            status,
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(settled);
          yield* worker.drain();
        });
        if (runSettled) yield* settleRun;

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("restart"),
          threadId,
          messageId: MessageId.make("message:restart"),
          text: "restart",
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "restart_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        if (!runSettled) {
          const restartLeftQueue = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.userMessageId === "message:restart" &&
                event.payload.status !== "queued",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* settleRun;
          yield* Fiber.join(restartLeftQueue);
          yield* worker.drain();
        }

        assert.deepEqual(steered, []);
        assert.deepEqual(
          started.map((turn) => turn.message.text),
          ["first", "restart"],
        );
      }).pipe(Effect.provide(layer));
    }),
);

// regression: #32891 a restart into a failed provider turn is lost
it.effect("queues a restart sent into a provider turn that failed before its run settled", () =>
  Effect.gen(function* () {
    const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "restart-after-failed-unsettled",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      const turnFailed = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.payload.id === turn.id &&
            event.payload.status === "failed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "failed", completedAt: yield* DateTime.now },
      });
      yield* Fiber.join(turnFailed);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart"),
        threadId,
        messageId: MessageId.make("message:restart"),
        text: "restart",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "restart_active", targetRunId: first.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        projection.runs.find((run) => run.userMessageId === "message:restart")?.status,
        "queued",
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("queues a plain send behind the stopped queue and releases its hold", () =>
  Effect.gen(function* () {
    const interruptReached = yield* Deferred.make<void>();
    const releaseInterrupt = yield* Deferred.make<void>();
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "plain-send-after-stop",
      false,
      true,
      Deferred.succeed(interruptReached, undefined).pipe(
        Effect.andThen(Deferred.await(releaseInterrupt)),
      ),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const send = (id: string, delivery: "queue" | "auto") =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(`message:${id}`),
          text: id,
          attachments: [],
          modelSelection: runSelection,
          ...(delivery === "queue"
            ? { dispatchMode: { type: "queue_after_active" } }
            : { dispatchMode: { type: "start_immediately" }, deliveryIntent: "auto" }),
          createdBy: "user",
          creationSource: "web",
        });
      yield* send("queued", "queue");
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: started[0]!.runId,
        holdQueue: true,
      });
      // The provider has not stopped yet, so a plain send still resolves to a steer.
      yield* send("sent", "auto");
      // Once the stop settles, the run-update reactor promotes the queue on
      // its own fiber, so read the queue while the provider is still stopping.
      const draining = yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(interruptReached);

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(started.length, 1);
      const queued = projection.runs
        .filter((run) => run.status === "queued")
        .sort((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0));
      assert.deepEqual(
        queued.map(
          (run) => projection.messages.find((message) => message.id === run.userMessageId)?.text,
        ),
        ["queued", "sent"],
      );
      // The user sent it, so the queue they stopped runs again once the provider stops.
      assert.isFalse(queued.some((run) => run.queueHeld === true));
      yield* Deferred.succeed(releaseInterrupt, undefined);
      yield* Fiber.join(draining);
      assert.deepEqual(steered, []);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "ends the run as interrupted when the provider finishes before an accepted Stop reaches it",
  () =>
    Effect.gen(function* () {
      const interruptReached = yield* Deferred.make<void>();
      const releaseInterrupt = yield* Deferred.make<void>();
      const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "stop-loses-to-completion",
        false,
        true,
        Deferred.succeed(interruptReached, undefined).pipe(
          Effect.andThen(Deferred.await(releaseInterrupt)),
        ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId: first.runId,
          reason: USER_STOP_REASON,
        });
        const draining = yield* worker.drain().pipe(Effect.forkScoped);
        yield* Deferred.await(interruptReached);
        const completed = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: first.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(completed);
        yield* Deferred.succeed(releaseInterrupt, undefined);
        yield* Fiber.join(draining);
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        const run = projection.runs.find((candidate) => candidate.id === first.runId);
        assert.equal(run?.status, "interrupted");
        assert.isNotNull(run?.checkpointId);
        assert.deepEqual(
          projection.turnItems.flatMap((item) =>
            item.type === "run_interrupt_result" ? [item.message] : [],
          ),
          ["Stopped by user"],
        );
      }).pipe(Effect.provide(layer));
    }),
);

const goalHarness = Effect.fn("goalHarness")(function* (name: string, nativeGoals?: boolean) {
  const harness = yield* nextTurnSelectionHarness(
    name,
    false,
    true,
    Effect.void,
    true,
    nativeGoals,
  );
  const send = (id: string, text: string, delivery: "queue" | "auto", freshContext = false) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        threadId: ThreadId.make(`thread:${name}`),
        messageId: MessageId.make(`message:${id}`),
        text,
        attachments: [],
        modelSelection: runSelection,
        ...(freshContext ? { freshContext } : {}),
        ...(delivery === "queue"
          ? { dispatchMode: { type: "queue_after_active" } }
          : { dispatchMode: { type: "start_immediately" }, deliveryIntent: "auto" }),
        createdBy: "user",
        creationSource: "web",
      });
    });
  const read = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
      const textOf = (run: (typeof projection.runs)[number]) =>
        projection.messages.find((message) => message.id === run.userMessageId)?.text;
      return {
        queue: projection.runs
          .filter((run) => run.status === "queued")
          .toSorted((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0))
          .map(textOf),
        started: harness.started.map((turn) => turn.message.text),
        stopRequested: projection.turnItems.some(
          (item) =>
            item.type === "run_interrupt_request" && item.runId === harness.started[0]?.runId,
        ),
      };
    });
  return { ...harness, send, read };
});

it.effect.each([undefined, false, true])(
  "goal dispatch stops the active turn only with native support: %s",
  (nativeGoals) =>
    Effect.gen(function* () {
      const { steered, layer, startFirstTurn, send, read } = yield* goalHarness(
        "goal-steer",
        nativeGoals,
      );
      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        yield* send("queued", "queued", "queue");
        yield* send("goal", "/goal all tests pass", "auto");
        yield* worker.drain();

        assert.deepEqual(steered, []);
        assert.deepEqual(yield* read(threadId), {
          queue: nativeGoals === false ? ["queued", "/goal all tests pass"] : ["queued"],
          started: nativeGoals === false ? ["first"] : ["first", "/goal all tests pass"],
          stopRequested: nativeGoals !== false,
        });
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("starts a goal that names no model on the thread's model ahead of a queued pick", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn, read } = yield* goalHarness("goal-ahead-of-pick");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      for (const [id, text, modelSelection] of [
        ["picked", "picked", composerSelection],
        ["goal", "/goal all tests pass", undefined],
      ] as const) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(`message:${id}`),
          text,
          attachments: [],
          ...(modelSelection === undefined ? {} : { modelSelection }),
          dispatchMode:
            id === "picked" ? { type: "queue_after_active" } : { type: "start_immediately" },
          ...(id === "picked" ? {} : { deliveryIntent: "auto" as const }),
          createdBy: "user",
          creationSource: "web",
        });
      }
      yield* worker.drain();

      assert.deepEqual(yield* read(threadId), {
        queue: ["picked"],
        started: ["first", "/goal all tests pass"],
        stopRequested: true,
      });
      assert.deepEqual(started[1]?.modelSelection, runSelection);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("restarts by stopping the running turn when the provider cannot interrupt-restart", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn, send, read } = yield* goalHarness(
      "restart-without-interrupt-restart",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart"),
        threadId,
        messageId: MessageId.make("message:restart"),
        text: "do this instead",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "restart_active", targetRunId: started[0]!.runId },
        demandSourceRunId: started[0]!.runId,
        createdBy: "agent",
        creationSource: "server",
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: ["queued"],
        started: ["first", "do this instead"],
        stopRequested: true,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("starts a restart that stops the running turn ahead of an older held queue", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn, send, read } =
      yield* goalHarness("restart-past-held-queue");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop"),
        threadId,
      });
      yield* worker.drain();
      const secondRunning = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const sharedDemandId = `demand:${"3".repeat(64)}`;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("second"),
        threadId,
        messageId: MessageId.make("message:second"),
        text: "second",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        demandId: sharedDemandId,
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();
      yield* Fiber.join(secondRunning);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart"),
        threadId,
        messageId: MessageId.make("message:restart"),
        text: "do this instead",
        attachments: [],
        dispatchMode: { type: "restart_active", targetRunId: started[1]!.runId },
        demandId: sharedDemandId,
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();

      const { queue, started: startedTexts } = yield* read(threadId);
      assert.deepEqual(
        { queue, started: startedTexts },
        {
          queue: ["queued"],
          started: [
            "first",
            ...["second", "do this instead"].map(
              (text) =>
                `[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n${text}`,
            ),
          ],
        },
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("reports a restart that stops the running turn as restarted", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* goalHarness("restart-send-delivery");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const threadId = yield* startFirstTurn;
      const activeDemandId =
        (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.demandId ?? null;
      const input = {
        projectId: ProjectId.make("project:restart-send-delivery"),
        commandId: CommandId.make("restart"),
        threadId,
        messageId: MessageId.make("message:restart"),
        text: "do this instead",
        attachments: [],
        mode: "restart",
        demandId: activeDemandId,
        createdBy: "agent",
        creationSource: "mcp",
      } as const;
      const sent = yield* threadManagement.sendToThread(input);
      // Stop holds the replacement before it starts; a replay must still report the restart.
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-after-restart"),
        threadId,
      });
      const replayed = yield* threadManagement.sendToThread(input);

      assert.equal(started.length, 1);
      assert.deepEqual([sent.delivery, replayed.delivery], ["restarted", "restarted"]);
    }).pipe(
      Effect.provide(
        ThreadManagementService.layer.pipe(
          Layer.provideMerge(layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        ),
      ),
    );
  }),
);

it.effect("sendToThread accepts a manual continuation that resumes a stopped run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { layer, events, started, drainPastStop, startFirstTurn } =
        yield* nextTurnSelectionHarness("manual-continuation-resume");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadManagement = yield* ThreadManagementService.ThreadManagementService;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        // The provider ended the turn on its own, so no Stop holds the run.
        yield* drainPastStop(
          interruptedRun(first.runId),
          Effect.gen(function* () {
            const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: { ...turn, status: "interrupted", completedAt: yield* DateTime.now },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: turn.providerThreadId,
              providerTurnId: turn.id,
              runOrdinal: first.runOrdinal,
              status: "interrupted",
              failure: null,
              threadDisposition: "reusable",
            });
          }),
        );

        const sent = yield* threadManagement.sendToThread({
          projectId: ProjectId.make("project:manual-continuation-resume"),
          commandId: CommandId.make("resume-stopped"),
          threadId,
          messageId: MessageId.make("message:resume-stopped"),
          text: "Continue where you left off.",
          attachments: [],
          mode: "auto",
          manualContinuationOfRunId: first.runId,
          createdBy: "agent",
          creationSource: "mcp",
        });

        assert.equal(sent.delivery, "started");
        assert.notEqual(sent.run.id, first.runId);
        assert.isNull(sent.turnItem);
        assert.isTrue(
          sent.projection.turnItems.some(
            (item) => item.type === "notification" && item.runId === sent.run.id,
          ),
        );
      }).pipe(
        Effect.provide(
          ThreadManagementService.layer.pipe(
            Layer.provideMerge(layer),
            Layer.provide(ServerSettings.layerTest()),
            Layer.provide(
              CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            ),
          ),
        ),
      );
    }),
  ),
);

it.effect(
  "sendToThread reports an agent's continuation of a run a person stopped as not resumed",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { layer, started, startFirstTurn } = yield* nextTurnSelectionHarness(
          "manual-continuation-person-stop",
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadManagement = yield* ThreadManagementService.ThreadManagementService;
          const threadId = yield* startFirstTurn;
          const first = started[0]!;
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop-before-resume"),
            threadId,
          });
          yield* worker.drain();

          const refused = yield* threadManagement
            .sendToThread({
              projectId: ProjectId.make("project:manual-continuation-person-stop"),
              commandId: CommandId.make("resume-stopped"),
              threadId,
              messageId: MessageId.make("message:resume-stopped"),
              text: "Continue where you left off.",
              attachments: [],
              mode: "auto",
              manualContinuationOfRunId: first.runId,
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.flip);

          assert.deepEqual(
            { tag: refused._tag, turnsStarted: started.length },
            { tag: "ThreadManagementRunNotResumedError", turnsStarted: 1 },
          );
        }).pipe(
          Effect.provide(
            ThreadManagementService.layer.pipe(
              Layer.provideMerge(layer),
              Layer.provide(ServerSettings.layerTest()),
              Layer.provide(
                CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
              ),
            ),
          ),
        );
      }),
    ),
);

it.effect("sendToThread accepts a manual continuation that restarts a running run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { layer, startFirstTurnFrom } = yield* nextTurnSelectionHarness(
        "manual-continuation-restart",
        true,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadManagement = yield* ThreadManagementService.ThreadManagementService;
        const threadId = yield* startFirstTurnFrom("mcp");
        const [stalled] = (yield* orchestrator.getThreadProjection(threadId)).runs;
        assert.isDefined(stalled);

        const sent = yield* threadManagement.sendToThread({
          projectId: ProjectId.make("project:manual-continuation-restart"),
          commandId: CommandId.make("restart-stalled"),
          threadId,
          messageId: MessageId.make("message:restart-stalled"),
          text: "Recover the silent run.",
          attachments: [],
          mode: "restart",
          manualContinuationOfRunId: stalled.id,
          senderThreadId: ThreadId.make("thread:doctor"),
          createdBy: "agent",
          creationSource: "mcp",
        });

        assert.equal(sent.delivery, "restarted");
        assert.equal(sent.run.id, stalled.id);
        assert.isNull(sent.turnItem);
      }).pipe(
        Effect.provide(
          ThreadManagementService.layer.pipe(
            Layer.provideMerge(layer),
            Layer.provide(ServerSettings.layerTest()),
            Layer.provide(
              CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            ),
          ),
        ),
      );
    }),
  ),
);

it.effect("replays an accepted steer after its target turn completes", () =>
  Effect.gen(function* () {
    const name = "steer-retry-after-completion";
    const { events, started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness(name);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const threadId = yield* startFirstTurn;
      const activeDemandId =
        (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.demandId ?? null;
      const input = {
        projectId: ProjectId.make(`project:${name}`),
        commandId: CommandId.make("steer"),
        threadId,
        messageId: MessageId.make("message:steer"),
        text: "Please report the test result",
        attachments: [],
        mode: "steer",
        demandId: activeDemandId,
        createdBy: "agent",
        creationSource: "mcp",
      } as const;
      const accepted = yield* threadManagement.sendToThread(input);
      assert.equal(accepted.delivery, "steered");
      yield* worker.drain();

      const waiting = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === accepted.run.id &&
            event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: accepted.run.ordinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(waiting);
      yield* worker.drain();

      const replayed = yield* threadManagement.sendToThread(input);
      assert.equal(replayed.dispatch.replayed, true);
      assert.equal(replayed.delivery, accepted.delivery);
      assert.equal(replayed.message.id, accepted.message.id);
      assert.equal(replayed.run.id, accepted.run.id);
      assert.equal(replayed.run.status, "completed");

      const fresh = yield* threadManagement
        .sendToThread({
          ...input,
          commandId: CommandId.make("fresh-steer"),
          messageId: MessageId.make("message:fresh-steer"),
        })
        .pipe(Effect.flip);
      assert.equal(fresh._tag, "ThreadManagementNoSteerableRunError");
      yield* worker.drain();
      assert.deepEqual(steered, [
        `[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n${input.text}`,
      ]);
      assert.lengthOf(started, 1);
    }).pipe(
      Effect.provide(
        ThreadManagementService.layer.pipe(
          Layer.provideMerge(layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        ),
      ),
    );
  }),
);

it.effect("queues a goal clear without stopping work when no goal drives it", () =>
  Effect.gen(function* () {
    const { steered, layer, startFirstTurn, send, read } = yield* goalHarness("goal-clear");
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* send("clear", "/goal clear", "auto");
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: ["queued", "/goal clear"],
        started: ["first"],
        stopRequested: false,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("promoting a queued /context moves it first and does not steer", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn, send, read } =
      yield* goalHarness("slash-promote");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* send("context", "/context", "queue");
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === MessageId.make("message:context"),
      )!;
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: queuedRun.id,
        targetRunId: started[0]!.runId,
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: ["/context", "queued"],
        started: ["first"],
        stopRequested: false,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("restarts the turn for a slash command sent as an explicit restart", () =>
  Effect.gen(function* () {
    const { started, steered, interrupted, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("slash-restart", true);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart-context"),
        threadId,
        messageId: MessageId.make("message:restart-context"),
        text: "/context",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "restart_active", targetRunId: started[0]!.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.lengthOf(interrupted, 1);
      assert.deepEqual(
        started.map((turn) => turn.message.text),
        ["first", "/context"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("promotes a queued goal by stopping the running turn", () =>
  Effect.gen(function* () {
    const { drainPastStop, started, steered, layer, startFirstTurn, send, read } =
      yield* goalHarness("goal-promote");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* send("goal", "/goal ship it", "queue");
      const goalRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === MessageId.make("message:goal"),
      )!;
      yield* drainPastStop(
        startingRunOf("goal"),
        orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: goalRun.id,
          targetRunId: started[0]!.runId,
        }),
      );

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: ["queued"],
        started: ["first", "/goal ship it"],
        stopRequested: true,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("stops the running turn for a goal an agent steers into it", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn, read } = yield* goalHarness("goal-raw-steer");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      // Agent sends carry a raw steer target and no delivery intent.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("goal"),
        threadId,
        messageId: MessageId.make("message:goal"),
        text: "/goal ship it",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
        demandSourceRunId: started[0]!.runId,
        createdBy: "agent",
        creationSource: "server",
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: [],
        started: ["first", "/goal ship it"],
        stopRequested: true,
      });
    }).pipe(Effect.provide(layer));
  }),
);

// A fresh message skips compaction as its own turn, which steering a running turn would not.
it.effect.each(["next", "/goal ship it", "fresh next"])(
  "promoting %s into a compaction stops it and sends it next",
  (promoted) =>
    Effect.gen(function* () {
      const { events, drainPastStop, layer, send, read, started, steered, startFirstTurn } =
        yield* goalHarness(`compaction-promote-${promoted.length}`);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        yield* send("compact", "/compact", "queue");
        yield* send("queued", "queued", "queue");
        yield* send("next", promoted, "queue", promoted.startsWith("fresh"));
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === started[0]!.runId &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const compacting = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.payload.status === "running" &&
              event.payload.runAttemptId !== started[0]!.attemptId,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: started[0]!.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        yield* Fiber.join(compacting);
        const compactRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make("message:compact"),
        )!;
        const nextRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make("message:next"),
        )!;
        yield* drainPastStop(
          startingRunOf("next"),
          orchestrator.dispatch({
            type: "queued-message.promote-to-steer",
            commandId: CommandId.make("promote"),
            threadId,
            queuedRunId: nextRun.id,
            targetRunId: compactRun.id,
          }),
        );

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, []);
        assert.isTrue(
          projection.turnItems.some(
            (item) => item.type === "run_interrupt_request" && item.runId === compactRun.id,
          ),
        );
        assert.deepEqual((yield* read(threadId)).queue, ["queued"]);
        assert.deepEqual(
          started.map((turn) => turn.message.text),
          ["first", "/compact", promoted],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("stops a turn that is still starting when a goal is sent into it", () =>
  Effect.gen(function* () {
    const { cwd, drainPastStop, layer, send, started } = yield* goalHarness("goal-during-start");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:goal-during-start");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:goal-during-start"),
        title: "Goal during start",
        modelSelection: runSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* send("first", "first", "auto");
      yield* drainPastStop(startingRunOf("goal"), send("goal", "/goal all tests pass", "auto"));

      const projection = yield* orchestrator.getThreadProjection(threadId);
      const statusOf = (text: string) =>
        projection.runs.find(
          (run) =>
            projection.messages.find((message) => message.id === run.userMessageId)?.text === text,
        )?.status;
      assert.equal(statusOf("first"), "interrupted");
      assert.deepEqual(
        started.map((turn) => turn.message.text),
        ["/goal all tests pass"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("stops the running turn when a goal clear ends the goal driving it", () =>
  Effect.gen(function* () {
    const { events, drainPastStop, layer, startFirstTurn, send, read, steered } =
      yield* goalHarness("goal-clear-active");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* startFirstTurn;
      const providerThread = (yield* orchestrator.getThreadProjection(threadId))
        .providerThreads[0]!;
      const goalSeen = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider-thread.updated" && event.payload.goal?.status === "active",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Queue.offer(events, {
        type: "provider_thread.updated",
        driver,
        providerThread: {
          ...providerThread,
          goal: { objective: "all tests pass", status: "active" },
        },
      });
      yield* Fiber.join(goalSeen);
      yield* drainPastStop(startingRunOf("clear"), send("clear", "/goal clear", "auto"));

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: [],
        started: ["first", "/goal clear"],
        stopRequested: true,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a side chat that opens with /goal gets its context on the next question", () =>
  Effect.gen(function* () {
    const { events, layer, started, startFirstTurn } = yield* goalHarness("side-chat-goal");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const parentId = yield* startFirstTurn;
      const sideChatId = ThreadId.make("thread:side-chat-goal-child");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("side-chat"),
        sourceThreadId: parentId,
        targetThreadId: sideChatId,
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        createdBy: "user",
        creationSource: "web",
      });
      const ask = (id: string, text: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId: sideChatId,
          messageId: MessageId.make(`message:${id}`),
          text,
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
      const sideChatEvent = (matches: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter((event) => event.threadId === sideChatId && matches(event)),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
      const running = yield* sideChatEvent(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      const settled = yield* sideChatEvent(
        (event) => event.type === "run.updated" && event.payload.status === "completed",
      );
      yield* ask("goal", "/goal clear");
      yield* worker.drain();
      yield* Fiber.join(running);
      const turn = (yield* orchestrator.getThreadProjection(sideChatId)).providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: started[1]!.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();
      yield* ask("question", "What is the main thread doing?");
      yield* worker.drain();

      const [first, goal, question] = started.map((turn) => turn.message.text);
      assert.deepEqual([first, goal], ["first", "/goal clear"]);
      assert.include(question, "You are in a side chat beside the main thread.");
      assert.include(question, "- User: first");
      assert.isTrue(question?.endsWith("What is the main thread doing?"));
    }).pipe(Effect.provide(layer));
  }),
);
it.effect("preserves a queued message's model options when promoting it to a steer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "steering-queued-selection",
        true,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const queuedSelection = {
          ...runSelection,
          options: [{ id: "effort", value: "medium" }],
        };
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("queued"),
          threadId,
          messageId: MessageId.make("message:queued"),
          text: "queued with medium effort",
          attachments: [],
          modelSelection: queuedSelection,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const before = yield* orchestrator.getThreadProjection(threadId);
        const queued = before.runs.find((run) => run.status === "queued")!;
        assert.deepEqual(queued.modelSelection, queuedSelection);
        assert.deepEqual(before.thread.modelSelection, runSelection);

        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: queued.id,
          targetRunId: started[0]!.runId,
        });
        yield* worker.drain();

        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, ["queued with medium effort"]);
        assert.lengthOf(started, 1);
        assert.deepEqual(after.thread.modelSelection, queuedSelection);
        assert.deepEqual(after.runs[0]?.modelSelection, runSelection);
        assert.equal(after.runs.find((run) => run.id === queued.id)?.status, "cancelled");
      }).pipe(Effect.provide(layer));
    }),
  ),
);
it.effect.each([false, true])(
  "a fresh managed send that loses to archive only replays an already accepted send (%s)",
  (alreadyAccepted) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { layer, createThread } = yield* nextTurnSelectionHarness(
          "managed-send-archive",
          true,
        );
        const management = ThreadManagementService.layer.pipe(
          Layer.provideMerge(layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        );
        const files = ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-archive-attachment-",
        }).pipe(
          Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
        );
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const threadId = yield* createThread;
          const fs = yield* FileSystem.FileSystem;
          const { attachmentsDir } = yield* ServerConfig.ServerConfig;
          const contents = "Pending document";
          const extracted = "Extracted text";
          const upload: ChatAttachment = {
            type: "file",
            id: ChatAttachmentId.make(createPendingAttachmentId("docx")),
            name: "notes.docx",
            mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            sizeBytes: contents.length,
          };
          const pathOf = (attachment: ChatAttachment) => {
            const path = resolveAttachmentPath({ attachmentsDir, attachment });
            assert.isNotNull(path);
            return path;
          };
          const pendingPath = pathOf(upload);
          yield* fs.writeFileString(pendingPath, contents);
          yield* fs.writeFileString(pendingPath + ".txt", extracted);
          const expectContents = (path: string) =>
            Effect.gen(function* () {
              assert.equal(yield* fs.readFileString(path), contents);
              assert.equal(yield* fs.readFileString(path + ".txt"), extracted);
            });
          const input = {
            threadId,
            projectId: ProjectId.make("project:managed-send-archive"),
            commandId: CommandId.make("fresh-after-archive"),
            messageId: MessageId.make("fresh-after-archive"),
            mode: "queue" as const,
            text: "Run next",
            attachments: [upload],
            createdBy: "agent" as const,
            creationSource: "mcp" as const,
          };
          const reached = yield* Deferred.make<ChatAttachment>();
          const proceed = yield* Deferred.make<void>();
          const dispatch = orchestrator.dispatch;
          let pauseFirst = true;
          using _pause = vi.spyOn(orchestrator, "dispatch").mockImplementation((command) => {
            if (
              command.type !== "message.dispatch" ||
              command.commandId !== input.commandId ||
              !pauseFirst
            )
              return dispatch(command);
            pauseFirst = false;
            return Deferred.succeed(reached, command.attachments[0]!).pipe(
              Effect.andThen(Deferred.await(proceed)),
              Effect.andThen(dispatch(command)),
            );
          });
          const sending = yield* ThreadMessageIntake.sendToThread(input).pipe(
            Effect.result,
            Effect.forkChild,
          );
          const firstCopy = pathOf(yield* Deferred.await(reached));
          assert.notEqual(firstCopy, pendingPath);
          yield* expectContents(firstCopy);
          const winner = alreadyAccepted
            ? yield* ThreadMessageIntake.sendToThread(input)
            : undefined;
          if (winner !== undefined) {
            const completedAt = yield* DateTime.now;
            const sink = yield* EventSink.EventSinkV2;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("winning-send-completed"),
                  type: "run.updated",
                  threadId,
                  runId: winner.run.id,
                  occurredAt: completedAt,
                  payload: { ...winner.run, status: "completed", completedAt },
                },
              ],
            });
          }
          yield* threads.dispatch({
            type: "thread.archive",
            threadId,
            commandId: CommandId.make("archive-winning-race"),
          });
          yield* Deferred.succeed(proceed, undefined);
          const result = yield* Fiber.join(sending);
          assert.isFalse(yield* fs.exists(firstCopy));
          assert.isFalse(yield* fs.exists(firstCopy + ".txt"));
          yield* expectContents(pendingPath);
          if (winner !== undefined) {
            assert.ok(Result.isSuccess(result));
            assert.isTrue(result.success.dispatch.replayed);
            assert.equal(result.success.run.id, winner.run.id);
            assert.deepEqual(result.success.message.attachments, winner.message.attachments);
            yield* expectContents(pathOf(winner.message.attachments[0]!));
            return;
          }
          assert.ok(Result.isFailure(result));
          assert.equal(result.failure._tag, "ThreadManagementThreadArchivedError");
          assert.isUndefined(yield* threads.acceptedCommandSequence(input.commandId));
          assert.isFalse(
            (yield* threads.getThreadProjection(threadId)).messages.some(
              (message) => message.id === input.messageId,
            ),
          );
          yield* threads.dispatch({
            type: "thread.unarchive",
            threadId,
            commandId: CommandId.make("unarchive-and-retry"),
          });
          const accepted = yield* ThreadMessageIntake.sendToThread(input);
          assert.equal(accepted.message.id, input.messageId);
          const storedPath = pathOf(accepted.message.attachments[0]!);
          assert.notEqual(storedPath, pendingPath);
          yield* expectContents(storedPath);
          const keptFiles = (yield* fs.readDirectory(attachmentsDir)).toSorted();
          assert.isTrue((yield* ThreadMessageIntake.sendToThread(input)).dispatch.replayed);
          assert.deepEqual((yield* fs.readDirectory(attachmentsDir)).toSorted(), keptFiles);
          yield* expectContents(pendingPath);
        }).pipe(Effect.provide(Layer.mergeAll(management, files)));
      }),
    ),
);
it.effect.each(["steer", "restart"] as const)(
  "an accepted %s send replays after its run settles",
  (mode) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { layer, startFirstTurn } = yield* nextTurnSelectionHarness(
          "receipt-after-settle",
          true,
        );
        const management = ThreadManagementService.layer.pipe(
          Layer.provideMerge(layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        );
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          const threadId = yield* startFirstTurn;
          const [run] = (yield* threads.getThreadProjection(threadId)).runs;
          assert.isDefined(run);
          assert(typeof run.demandId === "string");
          const input = {
            mode,
            projectId: ProjectId.make("project:receipt-after-settle"),
            threadId,
            commandId: CommandId.make("ordinary-send"),
            messageId: MessageId.make("ordinary-send"),
            text: "Continue",
            attachments: [],
            demandId: run.demandId,
            createdBy: "agent" as const,
            creationSource: "mcp" as const,
          };
          assert.isUndefined(yield* threads.acceptedCommandSequence(input.commandId));
          const first = yield* threads.sendToThread(input);
          assert.equal(
            yield* threads.acceptedCommandSequence(input.commandId),
            first.dispatch.sequence,
          );
          assert.equal(first.delivery, mode === "restart" ? "restarted" : "steered");
          const sink = yield* EventSink.EventSinkV2;
          const now = yield* DateTime.now;
          const snapshot = yield* threads.getThreadProjection(threadId);
          yield* sink.write({
            events: snapshot.runs.map((row) => ({
              id: EventId.make(`settled:${row.id}`),
              type: "run.updated",
              threadId,
              runId: row.id,
              occurredAt: now,
              payload: { ...row, status: "completed", completedAt: now },
            })),
          });
          const retry = yield* threads.sendToThread(input);
          assert.equal(retry.delivery, first.delivery);
          assert.equal(retry.run.id, first.run.id);
          assert.isTrue(retry.dispatch.replayed);
          yield* threads.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("archive-after-completion"),
            threadId,
          });
          const archived = yield* threads.sendToThread(input);
          assert.equal(archived.delivery, first.delivery);
          assert.equal(archived.run.id, first.run.id);
          assert.isTrue(archived.dispatch.replayed);
          const fresh = yield* Effect.flip(
            threads.sendToThread({
              ...input,
              commandId: CommandId.make("new-after-archive"),
              messageId: MessageId.make("new-after-archive"),
            }),
          );
          assert.equal(fresh._tag, "ThreadManagementThreadArchivedError");
          assert.lengthOf(
            (yield* threads.getThreadProjection(threadId)).messages.filter(
              (row) => row.id === input.messageId,
            ),
            1,
          );
        }).pipe(Effect.provide(management));
      }),
    ),
);
it.effect("starts a stop-and-send that arrives after the provider turn completed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { events, started, interrupted, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness("restart-after-turn-completed", true);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const turnCompleted = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider-turn.updated" && event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Fiber.join(turnCompleted);

        // The composer still showed the turn running when the user chose Stop and send.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("restart"),
          threadId,
          messageId: MessageId.make("message:restart"),
          text: "late stop and send",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "restart",
          createdBy: "user",
          creationSource: "web",
        });
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: first.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();

        assert.deepEqual(interrupted, []);
        assert.equal(started.length, 2);
        assert.equal(started[1]?.message.messageId, MessageId.make("message:restart"));
      }).pipe(Effect.provide(layer));
    }),
  ),
);
it.effect("queues a steer the provider can only run as its own turn behind the running turn", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { events, started, steered, layer, startFirstTurn, releaseSteer } =
        yield* nextTurnSelectionHarness(
          "steering-requires-new-turn",
          false,
          true,
          Effect.void,
          true,
          undefined,
          undefined,
          [],
          true,
        );
      yield* Deferred.succeed(releaseSteer, undefined);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const steerId = MessageId.make("message:skill");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer-skill"),
          threadId,
          messageId: steerId,
          text: "$zebra-probe",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();

        const queued = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, []);
        assert.equal(started.length, 1);
        assert.equal(queued.runs.find((run) => run.id === first.runId)?.status, "running");
        const next = queued.runs.find((run) => run.userMessageId === steerId);
        assert.equal(next?.status, "queued");
        assert.equal(queued.messages.find((message) => message.id === steerId)?.runId, next?.id);

        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const turn = queued.providerTurns[0]!;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: first.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();

        assert.deepEqual(steered, []);
        assert.equal(started.length, 2);
        assert.equal(started[1]?.message.messageId, steerId);
      }).pipe(Effect.provide(layer));
    }),
  ),
);
it.effect.each([
  { queued: true, settled: false, label: "behind a queued message" },
  { queued: false, settled: false, label: "alone" },
  { queued: false, settled: true, label: "after the stopped turn ended" },
])("holds a steer that raced Stop and has to wait for a new turn, $label", ({ queued, settled }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { events, drainPastStop, started, layer, startFirstTurn, steerEntered, releaseSteer } =
        yield* nextTurnSelectionHarness(
          "steering-requires-new-turn-stop",
          false,
          true,
          Effect.void,
          true,
          undefined,
          undefined,
          [],
          true,
        );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const skillId = MessageId.make("message:skill");
        const laterId = MessageId.make("message:later");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer-skill"),
          threadId,
          messageId: skillId,
          text: "$zebra-probe",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        if (queued) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("queue-later"),
            threadId,
            messageId: laterId,
            text: "later",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
        }
        const steering = yield* worker.runOnce().pipe(Effect.forkScoped);
        yield* Deferred.await(steerEntered);
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId: first.runId,
          holdQueue: true,
        });
        if (settled) {
          const interrupted = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === first.runId &&
                event.payload.status === "interrupted",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
          yield* Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...turn, status: "interrupted", completedAt: yield* DateTime.now },
          });
          yield* Queue.offer(events, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            runOrdinal: first.runOrdinal,
            status: "interrupted",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(interrupted);
        }
        const finishSteer = Deferred.succeed(releaseSteer, undefined).pipe(
          Effect.andThen(Fiber.join(steering)),
        );
        if (settled) yield* finishSteer.pipe(Effect.andThen(worker.drain()));
        else yield* drainPastStop(interruptedRun(first.runId), finishSteer);
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(started.length, 1, "nothing may start after Stop");
        const waiting = queued ? [skillId, laterId] : [skillId];
        for (const messageId of waiting) {
          const run = projection.runs.find((candidate) => candidate.userMessageId === messageId);
          assert.equal(run?.status, "queued");
          assert.isTrue(run?.queueHeld, `${messageId} must stay held after Stop`);
        }
        assert.deepEqual(
          queuedRunsInDeliveryOrder(projection).map((run) => run.userMessageId),
          waiting,
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);
it.effect("sends a promoted message first when it cannot steer the running turn", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn, releaseSteer } =
        yield* nextTurnSelectionHarness(
          "steering-requires-new-turn-promote",
          false,
          true,
          Effect.void,
          true,
          undefined,
          undefined,
          [],
          true,
        );
      yield* Deferred.succeed(releaseSteer, undefined);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const earlierId = MessageId.make("message:earlier");
        const skillId = MessageId.make("message:skill");
        for (const [messageId, text] of [
          [earlierId, "earlier"],
          [skillId, "$zebra-probe"],
        ] as const) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`queue-${text}`),
            threadId,
            messageId,
            text,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
        }
        const queued = yield* orchestrator.getThreadProjection(threadId);
        const skillRun = queued.runs.find((run) => run.userMessageId === skillId)!;
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote-skill"),
          threadId,
          queuedRunId: skillRun.id,
          targetRunId: first.runId,
        });
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, []);
        assert.deepEqual(
          queuedRunsInDeliveryOrder(projection).map((run) => run.userMessageId),
          [skillId, earlierId],
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);
it.effect("a web on-return compaction and its owner message share one demand", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { layer, startFirstTurn } = yield* nextTurnSelectionHarness("compact-owner");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = yield* startFirstTurn;
        const trigger = MessageId.make("owner-prompt");
        for (const [id, text] of [
          ["auto-compact", "/compact"],
          [trigger, "Continue"],
          ["manual-compact", "/compact"],
        ] as const) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId,
            messageId: MessageId.make(id),
            text,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            ...(id === "auto-compact"
              ? { idleCompaction: "onReturn" as const, compactionForMessageId: trigger }
              : {}),
            dispatchMode: { type: "queue_after_active" },
          });
        }
        const { runs } = yield* orchestrator.getThreadProjection(threadId);
        const owner = runs.find((run) => run.userMessageId === trigger)?.demandId;
        assert.isString(owner);
        assert.equal(runs.find((run) => run.userMessageId === "auto-compact")?.demandId, owner);
        assert.notEqual(
          runs.find((run) => run.userMessageId === "manual-compact")?.demandId,
          owner,
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);
it.effect("stops the running turn and starts a goal sent into it next", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { drainPastStop, steered, layer, startFirstTurn, send, read } =
        yield* goalHarness("goal-steer");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = yield* startFirstTurn;
        yield* send("queued", "queued", "queue");
        yield* drainPastStop(startingRunOf("goal"), send("goal", "/goal all tests pass", "auto"));
        const runs = (yield* orchestrator.getThreadProjection(threadId)).runs;
        const goal = runs.find((run) => run.userMessageId === MessageId.make("message:goal"));
        assert.isString(goal?.demandId);
        assert.notEqual(goal?.demandId, runs[0]!.demandId);

        assert.deepEqual(steered, []);
        assert.deepEqual(yield* read(threadId), {
          queue: ["queued"],
          started: ["first", "/goal all tests pass"],
          stopRequested: true,
        });
      }).pipe(Effect.provide(layer));
    }),
  ),
);
it.effect("an agent's auto send steers past its own explicitly queued message", () =>
  Effect.gen(function* () {
    const name = "agent-auto-after-explicit-queue";
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(name);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const manager = yield* ThreadManagementService.ThreadManagementService;
      const threadId = yield* startFirstTurn;
      const activeDemandId =
        (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.demandId ?? null;
      const send = (text: string, mode: "auto" | "queue") =>
        manager.sendToThread({
          projectId: ProjectId.make(`project:${name}`),
          threadId,
          commandId: CommandId.make(text),
          messageId: MessageId.make(text),
          text,
          attachments: [],
          mode,
          demandId: activeDemandId,
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("thread:sender"),
        });
      const later = yield* send("later", "queue");
      const now = yield* send("now", "auto");
      yield* worker.drain();

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        {
          later: later.delivery,
          now: now.delivery,
          targetsRunningTurn: now.run.id === started[0]?.runId,
          adapterReceived: steered.map((text) => text.split("\n").at(-1)),
          queuedRunIds: projection.runs
            .filter((run) => run.status === "queued")
            .map((run) => run.id),
        },
        {
          later: "queued",
          now: "steered",
          targetsRunningTurn: true,
          adapterReceived: ["now"],
          queuedRunIds: [later.run.id],
        },
      );
    }).pipe(
      Effect.provide(
        ThreadManagementService.layer.pipe(
          Layer.provideMerge(layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        ),
      ),
    );
  }),
);

it.effect(
  "agent auto message steers an active run on the same demand and queues behind a different demand",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { steered, layer, startFirstTurn } =
          yield* nextTurnSelectionHarness("agent-demand-steer");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = yield* startFirstTurn;
          const activeRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          assert.isString(activeRun.demandId);

          // Same demand steers the live run directly.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("agent-same-demand-auto"),
            threadId,
            messageId: MessageId.make("message:agent-same-demand"),
            text: "Add this detail to the current task",
            attachments: [],
            modelSelection: runSelection,
            dispatchMode: { type: "start_immediately" },
            deliveryIntent: "auto",
            demandId: activeRun.demandId ?? null,
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          assert.deepEqual(steered, [
            "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\nAdd this detail to the current task",
          ]);
          assert.equal((yield* orchestrator.getThreadProjection(threadId)).runs.length, 1);

          // A different demand queues behind the active run so demands never mix.
          const otherDemand = `demand:${"f".repeat(64)}`;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("agent-other-demand-auto"),
            threadId,
            messageId: MessageId.make("message:agent-other-demand"),
            text: "Unrelated request",
            attachments: [],
            modelSelection: runSelection,
            dispatchMode: { type: "start_immediately" },
            deliveryIntent: "auto",
            demandId: otherDemand,
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          assert.deepEqual(steered, [
            "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\nAdd this detail to the current task",
          ]);
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(projection.runs.length, 2);
          assert.equal(projection.runs[1]!.status, "queued");
          assert.equal(projection.runs[1]!.demandId, otherDemand);
        }).pipe(Effect.provide(layer));
      }),
    ),
);

// The phone installed from the released build keeps sending these commands whatever the server
// becomes, so each recorded one must still decode and still do its job (packages/contracts/fixtures).
const decodePhoneCommand = Schema.decodeUnknownSync(OrchestrationV2Command);
const phoneClientCommands = new Map<string, OrchestrationV2Command>(
  phoneClientVersions.flatMap((version) =>
    loadPhoneJourneys(version)
      .filter((entry) => entry.schema === "OrchestrationV2Command")
      .map((entry) => [entry.journey, decodePhoneCommand(entry.payload)] as const),
  ),
);

it.effect("replays the released phone's approve, deny and send against the server", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness("phone-client");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = yield* startFirstTurn;
      const now = yield* DateTime.now;
      const session = (yield* orchestrator.getThreadProjection(threadId)).providerSessions[0]!;
      const approve = phoneClientCommands.get("approve");
      const deny = phoneClientCommands.get("deny");
      const send = phoneClientCommands.get("project-action");
      assert.ok(approve?.type === "runtime-request.respond");
      assert.ok(deny?.type === "runtime-request.respond");
      assert.ok(send?.type === "message.dispatch");
      assert.equal(approve.threadId, threadId);
      yield* (yield* EventSink.EventSinkV2).write({
        events: [approve, deny].map((command) => ({
          id: EventId.make(`seed:${command.requestId}`),
          type: "runtime-request.updated" as const,
          threadId,
          occurredAt: now,
          payload: {
            id: command.requestId,
            nodeId: started[0]!.rootNodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command" as const,
            status: "pending" as const,
            responseCapability: { type: "live" as const, providerSessionId: session.id },
            createdAt: now,
            resolvedAt: null,
          },
        })),
      });

      for (const command of [approve, deny]) {
        yield* orchestrator.dispatch(command);
        const request = (yield* orchestrator.getThreadProjection(threadId)).runtimeRequests.find(
          (row) => row.id === command.requestId,
        );
        assert.equal(request?.status, "resolved", `${command.commandId} resolves its request`);
        const effects = yield* outbox.listByCommandId(command.commandId);
        assert.deepEqual(
          effects.map((effect) => effect.request.type),
          ["runtime-request.respond"],
          `${command.commandId} hands its decision to the waiting run`,
        );
      }

      yield* orchestrator.dispatch(send);
      const sent = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === send.messageId,
      );
      assert.equal(sent?.status, "queued");
    }).pipe(Effect.provide(layer));
  }),
);
