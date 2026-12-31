import { assert, it, vi } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2RestartHold,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import { hasConfirmedProviderStart } from "./QueuedRunOrder.ts";
import { runAbortNextTurnNote } from "./RestartBackgroundNote.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ServerSettings from "../serverSettings.ts";

const messagesById =
  (projection: OrchestrationV2ThreadProjection) =>
  (_threadId: ThreadId, messageIds: ReadonlyArray<MessageId>) =>
    Effect.succeed(
      new Map(
        projection.messages
          .filter((message) => messageIds.includes(message.id))
          .map((message) => [message.id, message]),
      ),
    );

it.effect("expires orphaned runtime requests before command readiness", () => {
  const threadId = ThreadId.make("thread_recovery_requests");
  let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
    null;
  const committed = vi.fn(
    (input: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0]) => {
      committedInput = input;
      return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
    },
  );
  const projection = {
    thread: { id: threadId },
    runtimeRequests: [
      {
        id: RuntimeRequestId.make("request_orphaned"),
        nodeId: NodeId.make("node_orphaned"),
        status: "pending",
        responseCapability: { type: "not_resumable", reason: "old process" },
      },
    ],
    providerSessions: [],
    providerThreads: [],
    runs: [],
    nodes: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const layer = ProviderRuntimeRecovery.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed([threadId]),
          getRuntimeRecoveryProjection: () => Effect.succeed(projection),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          lastCommittedAt: Effect.succeed(null),
          commitCommand: committed,
        }),
        IdAllocator.layer,
        Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
          runRecoveryOnce: Effect.succeed(false),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({
          reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).recover;
    const command = committedInput;
    assert.isNotNull(command);
    if (command === null) return;
    assert.equal(command?.events[0]?.type, "runtime-request.updated");
    if (command?.events[0]?.type === "runtime-request.updated") {
      assert.equal(command.events[0].payload.status, "expired");
      assert.equal(command.events[0].payload.responseCapability.type, "not_resumable");
    }
  }).pipe(Effect.provide(layer));
});

it.effect("preserves async questions across startup and shutdown", () => {
  const threadId = ThreadId.make("async-recovery-thread");
  const nodeId = NodeId.make("async-recovery-node");
  const projection = {
    thread: { id: threadId },
    runtimeRequests: [
      {
        id: RuntimeRequestId.make("async-recovery-request"),
        nodeId,
        status: "pending",
        responseCapability: { type: "message" },
      },
    ],
    providerSessions: [],
    providerThreads: [],
    runs: [],
    nodes: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const commitCommand = vi.fn(() => Effect.die("an async question needs no process-loss write"));
  const layer = ProviderRuntimeRecovery.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed([threadId]),
          getRuntimeRecoveryProjection: () => Effect.succeed(projection),
        }),
        Layer.mock(EventSink.EventSinkV2)({ lastCommittedAt: Effect.succeed(null), commitCommand }),
        IdAllocator.layer,
        Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
          runRecoveryOnce: Effect.succeed(false),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({
          reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          cancelUnsettled: () => Effect.succeed([]),
          signalCancellations: () => Effect.void,
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    assert.equal((yield* recovery.reconcile("startup")).closedRequests, 0);
    assert.equal((yield* recovery.reconcile("startup")).closedRequests, 0);
    assert.isFalse(commitCommand.mock.calls.length > 0);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "preserves a replayable waiting run while cancelling its process-bound background work",
  () => {
    const threadId = ThreadId.make("thread_waiting_checkpoint");
    const runId = RunId.make("run_waiting_checkpoint");
    const providerThreadId = ProviderThreadId.make("provider_thread_waiting_checkpoint");
    const providerInstanceId = ProviderInstanceId.make("claude");
    const backgroundItemId = TurnItemId.make("turn_item_waiting_checkpoint");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: { id: threadId },
      runtimeRequests: [],
      providerSessions: [],
      providerThreads: [
        {
          id: providerThreadId,
          driver: ProviderDriverKind.make("claude"),
          providerInstanceId,
          status: "idle",
          pendingBackgroundTasks: [
            { taskId: String(backgroundItemId), description: "Finish background task" },
          ],
        },
      ],
      runs: [{ id: runId, status: "waiting", providerInstanceId, providerThreadId }],
      attempts: [],
      nodes: [],
      subagents: [],
      messages: [],
      turnItems: [
        {
          id: backgroundItemId,
          runId,
          nodeId: null,
          providerThreadId,
          type: "command_execution",
          status: "running",
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({
                committed: true,
                cancelledEffectCount: 0,
              } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            listByCommandId: () =>
              Effect.succeed([
                {
                  request: { type: "checkpoint.capture", runId },
                  status: "running",
                },
              ] as never),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 1, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const summary =
        yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
      assert.equal(summary.terminalizedRuns, 0);
      assert.equal(summary.requeuedEffects, 1);

      const command = committedInput;
      assert.isNotNull(command);
      if (command === null) return;

      assert.isFalse(command.events.some((event) => event.type === "run.updated"));
      const recorded = command.events.flatMap((event) =>
        event.type === "run.background-work-cancelled" ? [event.payload] : [],
      );

      assert.deepEqual(
        recorded.map((entry) => ({
          runId: entry.runId,
          kinds: entry.restartCancelledBackgroundWork.map((work) => work.kind),
        })),
        [{ runId, kinds: ["shell"] }],
      );
      assert.isTrue(
        command.events.some(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.id === backgroundItemId &&
            event.payload.status === "cancelled",
        ),
      );
      assert.isTrue(
        command.events.some(
          (event) =>
            event.type === "provider-thread.updated" &&
            event.payload.id === providerThreadId &&
            event.payload.pendingBackgroundTasks?.length === 0,
        ),
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "records cancelled work on the provider thread that lost it after a provider switch",
  () => {
    const threadId = ThreadId.make("thread_switch_note");
    const claudeRunId = RunId.make("run_switch_note_claude");
    const codexRunId = RunId.make("run_switch_note_codex");
    const claudeThreadId = ProviderThreadId.make("provider_thread_switch_note_claude");
    const codexThreadId = ProviderThreadId.make("provider_thread_switch_note_codex");
    const claude = ProviderInstanceId.make("claude");
    const codex = ProviderInstanceId.make("codex");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;

    const projection = {
      thread: { id: threadId },
      runtimeRequests: [],
      providerSessions: [],
      providerThreads: [
        {
          id: claudeThreadId,
          ownerNodeId: null,
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claude,
          status: "idle",
          pendingBackgroundTasks: [{ taskId: "task-claude", description: "Watch the build" }],
        },
        {
          id: codexThreadId,
          ownerNodeId: null,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: codex,
          status: "idle",
        },
      ],
      providerTurns: [],
      runs: [
        {
          id: claudeRunId,
          ordinal: 1,
          status: "completed",
          providerInstanceId: claude,
          providerThreadId: claudeThreadId,
        },
        {
          id: codexRunId,
          ordinal: 2,
          status: "completed",
          providerInstanceId: codex,
          providerThreadId: codexThreadId,
        },
      ],
      attempts: [],
      nodes: [],
      subagents: [],
      messages: [],
      turnItems: [
        {
          id: TurnItemId.make("turn_item_switch_note_subagent"),
          runId: claudeRunId,
          nodeId: null,
          providerThreadId: claudeThreadId,
          nativeItemRef: null,
          type: "subagent",
          title: "Background subagent",
          status: "running",
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
      const recorded = (committedInput?.events ?? []).flatMap((event) =>
        event.type === "run.background-work-cancelled" ? [event.payload] : [],
      );

      assert.deepEqual(
        recorded.map((entry) => ({
          runId: entry.runId,
          kinds: entry.restartCancelledBackgroundWork.map((work) => work.kind),
        })),
        [{ runId: claudeRunId, kinds: ["subagent", "task"] }],
      );
      const notices = (committedInput?.events ?? []).flatMap((event) =>
        event.type === "turn-item.updated" && event.payload.type === "system_notice"
          ? [event.payload]
          : [],
      );
      assert.deepEqual(
        notices.map((notice) => [notice.runId, notice.title, notice.message]),
        [
          [
            claudeRunId,
            "Server restarted",
            [
              "The server restarted and stopped background work before it finished:",
              "- subagent: Background subagent",
              "- task: Watch the build (id task-claude)",
              "This chat was waiting on it.",
            ].join("\n"),
          ],
        ],
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect("cancels a stale waiting run when no checkpoint capture can finish it", () => {
  const threadId = ThreadId.make("thread_stale_waiting");
  const runId = RunId.make("run_stale_waiting");
  let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
    null;
  const projection = {
    thread: { id: threadId },
    runtimeRequests: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runs: [
      {
        id: runId,
        status: "waiting",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
    ],
    attempts: [],
    nodes: [],
    subagents: [],
    messages: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const layer = ProviderRuntimeRecovery.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed([threadId]),
          getRuntimeRecoveryProjection: () => Effect.succeed(projection),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          lastCommittedAt: Effect.succeed(null),
          commitCommand: (input) => {
            committedInput = input;
            return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
          },
        }),
        IdAllocator.layer,
        Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
          runRecoveryOnce: Effect.succeed(false),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({
          listByCommandId: () => Effect.succeed([]),
          reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const summary =
      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
    assert.equal(summary.terminalizedRuns, 1);
    const runEvent = committedInput?.events.find((event) => event.type === "run.updated");
    assert.equal(runEvent?.type === "run.updated" ? runEvent.payload.status : null, "cancelled");
  }).pipe(Effect.provide(layer));
});

it.effect("reads and commits each thread under its command lock at shutdown", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread_shutdown_locked");
    const threadCommands = yield* ThreadCommandExecutor.make;
    const lockedAt = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (step: string) =>
      threadCommands.activeKeys.pipe(
        Effect.flatMap((keys) =>
          Ref.update(lockedAt, (steps) => (keys.includes(threadId) ? [...steps, step] : steps)),
        ),
      );
    const projection = {
      thread: { id: threadId },
      runtimeRequests: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      runs: [
        {
          id: RunId.make("run_shutdown_locked"),
          status: "running",
          activeAttemptId: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      ],
      attempts: [],
      nodes: [],
      subagents: [],
      messages: [],
      turnItems: [],
    } as unknown as OrchestrationV2ThreadProjection;
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(ThreadCommandExecutor.ThreadCommandExecutor, threadCommands),
          ServerSettings.layerTest(),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            // Shutdown does not drain admitted commands, which plan from this read under the lock.
            getRuntimeRecoveryProjection: () => record("read").pipe(Effect.as(projection)),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            commitCommand: () =>
              record("commit").pipe(
                Effect.as({ committed: true, cancelledEffectCount: 0 } as never),
              ),
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            listByCommandId: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    const summary = yield* recovery.reconcile("shutdown");

    assert.equal(summary.terminalizedRuns, 1);
    assert.deepEqual(yield* Ref.get(lockedAt), ["read", "commit"]);
  }),
);
it.effect("takes a shutdown group's locks while a command holds one and waits for another", () =>
  Effect.gen(function* () {
    // A fork holds its source and waits for its target, which another command just created as a
    // root, so the target sorts first by lineage, age and id.
    const rootId = ThreadId.make("thread_c_root");
    const sourceId = ThreadId.make("thread_b_fork_source");
    const targetId = ThreadId.make("thread_a_fork_target");
    const createdAt = DateTime.makeUnsafe("2026-11-18T10:00:00.000Z");
    const threads = {
      [rootId]: { parentThreadId: null, rootThreadId: rootId },
      [sourceId]: { parentThreadId: rootId, rootThreadId: rootId },
      [targetId]: { parentThreadId: null, rootThreadId: targetId },
    };
    const threadCommands = yield* ThreadCommandExecutor.make;
    // Nested locking signals once it holds its first lock; withLocks holds none while it waits.
    const locking = yield* Deferred.make<void>();
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(ThreadCommandExecutor.ThreadCommandExecutor, {
            ...threadCommands,
            withLock: (threadId, effect) =>
              threadCommands.withLock(
                threadId,
                Deferred.succeed(locking, undefined).pipe(Effect.andThen(effect)),
              ),
            withLocks: (threadIds, effect) =>
              Deferred.succeed(locking, undefined).pipe(
                Effect.andThen(threadCommands.withLocks(threadIds, effect)),
              ),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([sourceId, targetId]),
            getThread: (threadId) =>
              Effect.succeed({
                id: threadId,
                createdAt,
                lineage: {
                  ...threads[threadId as keyof typeof threads],
                  relationshipToParent: null,
                },
              } as never),
            getRuntimeRecoveryProjection: (threadId) =>
              Effect.succeed({
                thread: { id: threadId },
                runtimeRequests: [],
                providerSessions: [],
                providerThreads: [],
                providerTurns: [],
                runs: [],
                attempts: [],
                nodes: [],
                subagents: [],
                messages: [],
                turnItems: [],
              } as unknown as OrchestrationV2ThreadProjection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            withProviderBatch: (effect) => effect,
            commitCommand: () =>
              Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never),
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            listByCommandId: () => Effect.succeed([]),
            cancelUnsettled: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    const shutdown = yield* threadCommands.withLock(
      sourceId,
      recovery.reconcile("shutdown").pipe(
        Effect.forkChild,
        Effect.tap(() =>
          Deferred.await(locking).pipe(
            Effect.andThen(threadCommands.withLock(targetId, Effect.void)),
          ),
        ),
      ),
    );
    yield* Fiber.join(shutdown);
  }),
);
it.effect.each([
  "none",
  "same turn",
  "interrupted during drain",
  "earlier turn interrupted during drain",
  "next turn interrupted during drain",
  "next turn",
  "missing turn",
] as const)(
  "tells the thread a running run stopped when the server went down (guard %s)",
  (scenario) => {
    const guard = scenario !== "none";
    const threadId = ThreadId.make("thread_restart_notice");
    const runId = RunId.make("run_restart_notice");
    const rootNodeId = NodeId.make("node_restart_notice");
    const toolNodeId = NodeId.make("node_restart_edit");
    const providerThreadId = ProviderThreadId.make("provider_thread_restart_notice");
    const providerTurnId = ProviderTurnId.make("turn_restart_notice");
    const heldRunId = RunId.make("run_restart_waits_for_memory");
    const heldNodeId = NodeId.make("node_restart_waits_for_memory");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: {
        id: threadId,
        lineage: { relationshipToParent: null },
        launchedFrom: { threadId: ThreadId.make("launcher") },
      },
      runtimeRequests: [],
      providerSessions: [],
      providerThreads: [
        {
          id: ProviderThreadId.make("provider_thread_restart_notice"),
          ownerNodeId: null,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "active",
          pendingBackgroundTasks: [{ taskId: "task-cut", description: "Watch CI" }],
        },
      ],
      providerTurns:
        scenario === "missing turn"
          ? []
          : [
              {
                id: providerTurnId,
                providerThreadId,
                nodeId: rootNodeId,
                runAttemptId: RunAttemptId.make("attempt_restart_notice"),
                ordinal: 1,
                status:
                  scenario === "next turn" ||
                  scenario === "next turn interrupted during drain" ||
                  scenario === "earlier turn interrupted during drain"
                    ? "completed"
                    : "running",
              },
              ...(scenario === "next turn" ||
              scenario === "next turn interrupted during drain" ||
              scenario === "earlier turn interrupted during drain"
                ? [
                    {
                      id: ProviderTurnId.make("continued-turn"),
                      providerThreadId,
                      nodeId: rootNodeId,
                      runAttemptId: RunAttemptId.make("attempt_restart_notice"),
                      ordinal: 2,
                      status: "running",
                    },
                  ]
                : []),
            ],
      runs: [
        {
          id: runId,
          threadId,
          rootNodeId,
          status: "running",
          activeAttemptId: RunAttemptId.make("attempt_restart_notice"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerThreadId: ProviderThreadId.make("provider_thread_restart_notice"),
        },
        // An automatic start still waiting for memory started nothing, so it keeps its place.
        {
          id: heldRunId,
          status: "preparing",
          rootNodeId: heldNodeId,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerThreadId: ProviderThreadId.make("provider_thread_restart_notice"),
          memoryAdmission: { waitingSince: DateTime.makeUnsafe(0) },
        },
      ],
      attempts: [
        {
          id: RunAttemptId.make("attempt_restart_notice"),
          runId,
          rootNodeId,
          status: "running",
        },
      ],
      nodes: [
        { id: rootNodeId, runId, status: "running" },
        { id: heldNodeId, runId: heldRunId, status: "pending" },
      ],
      subagents: [],
      messages: [],
      // Its workspace setup, which an automatic retry reopened, runs once its turn comes.
      turnItems: [
        ...(guard
          ? [
              {
                id: "guard-request",
                threadId,
                runId,
                nodeId: rootNodeId,
                providerThreadId,
                providerTurnId:
                  scenario === "earlier turn interrupted during drain"
                    ? ProviderTurnId.make("continued-turn")
                    : providerTurnId,
                type: "run_interrupt_request",
                status: "completed",
                startedAt: DateTime.makeUnsafe("2026-12-25T10:01:00.000Z"),
                completedAt: DateTime.makeUnsafe("2026-12-25T10:01:00.000Z"),
                updatedAt: DateTime.makeUnsafe("2026-12-25T10:01:00.000Z"),
                message: "Guard stopped",
                guardAbort: {
                  cause: {
                    kind: "loop_guard",
                    code: "thrash_circuit_breaker",
                    role: "interactive",
                    observedCount: 3,
                    limit: 3,
                  },
                  inFlightAtAbort: scenario === "next turn interrupted during drain" ? 0 : 1,
                  ...(scenario === "next turn interrupted during drain"
                    ? {}
                    : { inFlightCalls: [{ tool: "file_change", input: "edit" }] }),
                  calls: [{ tool: "file_change", input: "edit", status: "unknown" }],
                },
              },
            ]
          : []),
        {
          id: "turn-item:held-workspace-setup",
          type: "command_execution",
          status: "running",
          threadId,
          runId: heldRunId,
          nodeId: heldNodeId,
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const drained = {
      ...projection,
      providerTurns:
        scenario === "missing turn"
          ? []
          : [
              ...projection.providerTurns,
              {
                ...projection.providerTurns[0],
                id: ProviderTurnId.make("stale-turn"),
                runAttemptId: RunAttemptId.make("earlier-attempt"),
                ordinal: 2,
              },
            ],
      nodes: [
        {
          id: toolNodeId,
          threadId,
          runId,
          rootNodeId,
          parentNodeId: rootNodeId,
          providerThreadId,
          providerTurnId:
            scenario === "next turn interrupted during drain"
              ? ProviderTurnId.make("continued-turn")
              : providerTurnId,
          kind: "tool_call",
          status: "completed",
        },
      ],
      turnItems: [
        ...(scenario === "interrupted during drain"
          ? [
              {
                id: "declined-before-guard",
                type: "command_execution",
                input: "declined",
                threadId,
                runId,
                providerThreadId,
                providerTurnId,
                nodeId: rootNodeId,
                parentItemId: null,
                ordinal: 2,
                status: "cancelled",
                completedAt: DateTime.makeUnsafe("2026-12-25T10:00:00.000Z"),
                updatedAt: DateTime.makeUnsafe("2026-12-25T10:00:00.000Z"),
              },
              {
                id: "interrupted-before-guard",
                type: "command_execution",
                input: "earlier",
                threadId,
                runId,
                providerThreadId,
                providerTurnId,
                nodeId: rootNodeId,
                parentItemId: null,
                ordinal: 3,
                status: "interrupted",
                completedAt: DateTime.makeUnsafe("2026-12-25T10:00:30.000Z"),
                updatedAt: DateTime.makeUnsafe("2026-12-25T10:00:30.000Z"),
              },
            ]
          : []),
        {
          id: "drained",
          type: "file_change",
          fileName: "file.ts",
          diffStr: "SENTINEL",
          threadId,
          runId,
          providerThreadId,
          providerTurnId:
            scenario === "next turn interrupted during drain"
              ? ProviderTurnId.make("continued-turn")
              : providerTurnId,
          nodeId: toolNodeId,
          parentItemId: null,
          ordinal: 4,
          status:
            scenario === "interrupted during drain" ||
            scenario === "earlier turn interrupted during drain" ||
            scenario === "next turn interrupted during drain"
              ? "interrupted"
              : "completed",
          completedAt: DateTime.makeUnsafe("2026-12-25T10:01:02.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-25T10:01:02.000Z"),
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
            getThreadRecords: () => Effect.succeed(drained),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            // The crashed server's last commit, an hour before this restart.
            lastCommittedAt: Effect.succeed(DateTime.makeUnsafe(0)),
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      yield* TestClock.adjust("1 hour");
      const summary =
        yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
      assert.equal(summary.terminalizedRuns, 1);
      assert.deepEqual(
        committedInput?.events.flatMap((event) =>
          event.type === "run.updated" ? [event.payload.id] : [],
        ),
        [runId],
      );
      assert.deepEqual(
        (committedInput?.events ?? []).filter(
          (event) => "runId" in event && event.runId === heldRunId,
        ),
        [],
        "a run waiting for memory keeps its records, its workspace setup included",
      );
      const run = committedInput?.events.find((event) => event.type === "run.updated");
      assert.equal(run?.payload.status, guard ? "interrupted" : "cancelled");
      assert.lengthOf(
        (committedInput?.events ?? []).filter(
          (event) =>
            event.type === "turn-item.updated" && event.payload.type === "run_interrupt_result",
        ),
        guard ? 1 : 0,
      );
      assert.equal(run?.payload.abort?.cause.code, guard ? "thrash_circuit_breaker" : undefined);
      if (guard) {
        assert.deepEqual(
          run?.payload.abort?.calls,
          scenario === "same turn"
            ? [{ tool: "file_change", input: "edit", status: "completed" }]
            : scenario === "interrupted during drain"
              ? [
                  { tool: "command_execution", input: "execute", status: "unknown" },
                  { tool: "command_execution", input: "execute", status: "unknown" },
                  { tool: "file_change", input: "edit", status: "unknown" },
                ]
              : scenario === "next turn interrupted during drain"
                ? [{ tool: "file_change", input: "edit", status: "unknown" }]
                : [],
        );
        assert.equal(
          run?.payload.abort?.inFlightAtAbort,
          scenario === "missing turn" ||
            scenario === "interrupted during drain" ||
            scenario === "earlier turn interrupted during drain" ||
            scenario === "next turn interrupted during drain"
            ? 1
            : 0,
        );
        assert.deepEqual(
          run?.payload.abort?.inFlightCalls,
          scenario === "missing turn" ||
            scenario === "interrupted during drain" ||
            scenario === "earlier turn interrupted during drain" ||
            scenario === "next turn interrupted during drain"
            ? [{ tool: "file_change", input: "edit" }]
            : undefined,
        );
        if (
          scenario === "interrupted during drain" ||
          scenario === "earlier turn interrupted during drain"
        ) {
          const note = runAbortNextTurnNote(run!.payload.abort!);
          assert.isDefined(note);
          assert.include(note!, "1 call was in flight at the stop (file_change:edit)");
          assert.notInclude(note!, "command_execution:execute");
        }
        assert.deepEqual(
          committedInput?.effects.map((effect) => effect.request.type),
          ["run.abort-notify"],
        );
      }
      assert.lengthOf(
        (committedInput?.effects ?? []).filter(
          (effect) => effect.request.type === "run.abort-notify",
        ),
        guard ? 1 : 0,
      );
      assert.equal(
        run?.type === "run.updated" && run.payload.completedAt !== null
          ? DateTime.toEpochMillis(run.payload.completedAt)
          : null,
        0,
        "a crash-cut run stops at the old server's last commit, not at this restart",
      );
      const notices = (committedInput?.events ?? []).flatMap((event) =>
        event.type === "turn-item.updated" &&
        event.payload.type === "system_notice" &&
        event.payload.runId === runId
          ? [event.payload]
          : [],
      );
      assert.isTrue(
        (committedInput?.events ?? []).some(
          (event) => event.type === "run.background-work-cancelled" && event.runId === runId,
        ),
      );
      assert.equal(notices.length, 1, "a cut run gets one notice, which also covers its lost work");
      assert.equal(notices[0]?.status, "completed");
      assert.include(notices[0]?.message ?? "", "restarted");
    }).pipe(Effect.provide(layer));
  },
);
it.effect(
  "recovery closes a secret card but leaves link and feedback cards and an unread steer open",
  () => {
    const threadId = ThreadId.make("thread_secret_recovery");
    const runId = RunId.make("run_secret_recovery");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: { id: threadId },
      runtimeRequests: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [
        { runAttemptId: RunAttemptId.make("attempt_secret_recovery"), status: "running" },
      ],
      runs: [
        {
          id: runId,
          status: "running",
          activeAttemptId: RunAttemptId.make("attempt_secret_recovery"),
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      ],
      attempts: [],
      nodes: [],
      subagents: [],
      messages: [],
      turnItems: [
        {
          id: "turn-item:secret-request:recovery",
          threadId,
          runId,
          nodeId: null,
          type: "secret_request",
          status: "waiting",
          secretStatus: "pending",
          label: "GitHub token",
          reason: "Used as GH_TOKEN.",
        },
        {
          id: "turn-item:link-request:recovery",
          threadId,
          runId,
          nodeId: null,
          type: "link_request",
          status: "waiting",
          linkStatus: "pending",
          url: "https://box.example.ts.net",
          reason: "Run the suite there.",
        },
        {
          id: "turn-item:feedback-request:recovery",
          threadId,
          runId,
          nodeId: null,
          type: "feedback_request",
          status: "waiting",
          feedbackStatus: "pending",
        },
        {
          id: "turn-item:steer:recovery",
          threadId,
          runId,
          nodeId: null,
          type: "user_message",
          status: "pending",
          inputIntent: "steer",
          messageId: "message:steer:recovery",
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            listByCommandId: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
      const cards = (committedInput?.events ?? []).flatMap((event) =>
        event.type === "turn-item.updated" ? [event.payload] : [],
      );
      const secret = cards.find((card) => card.type === "secret_request");
      assert.equal(secret?.status, "cancelled");
      assert.equal(secret?.type === "secret_request" ? secret.secretStatus : null, "cancelled");
      // Nothing in memory waits on a link or feedback card; the user can still answer it.
      // Claude never reported reading the steer, so the orchestrator queues it.
      assert.deepEqual(
        cards.filter(
          (card) =>
            card.type === "link_request" ||
            card.type === "feedback_request" ||
            card.type === "user_message",
        ),
        [],
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([
  "queued",
  "preparing",
  "starting",
  "starting-other-request",
  "starting-own-request",
  "starting-scheduled",
  "starting-steered",
  "running",
  "running-delegated",
  "running-delegated-capped",
  "running-delegated-snoozed",
  "running-delegated-stopped",
  "running-resume",
] as const)("recovers $0 work after restart", (scenario) => {
  const status = scenario.startsWith("starting")
    ? "starting"
    : scenario.startsWith("running")
      ? "running"
      : scenario;
  const resent = scenario === "starting-scheduled" || scenario === "running-delegated";
  const terminalized =
    status === "preparing" ||
    scenario === "starting-own-request" ||
    scenario === "starting-steered" ||
    scenario === "running-delegated-capped" ||
    scenario === "running-delegated-snoozed" ||
    scenario === "running-delegated-stopped" ||
    scenario === "running-resume";
  const startedAt =
    status === "running" || scenario === "starting-steered"
      ? DateTime.makeUnsafe("2026-11-01T19:34:40.403Z")
      : null;
  const threadId = ThreadId.make("thread_queued_restart");
  const runId = RunId.make("run_queued_restart");
  const attemptId = RunAttemptId.make("attempt_queued_restart");
  const steeredAttemptId = RunAttemptId.make("attempt_queued_restart_steered");
  const rootNodeId = NodeId.make("node_queued_restart");
  let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
    null;
  const written: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
  const projection = {
    thread: {
      id: threadId,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      snoozedUntil:
        scenario === "running-delegated-snoozed"
          ? DateTime.makeUnsafe("2099-07-25T09:00:00.000Z")
          : null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      ...(scenario === "running-resume"
        ? {
            limitRecovery: {
              runId: RunId.make("run_queued_restart_limited"),
              resetAt: "2026-11-01T19:34:00.000Z",
              autoResume: true,
            },
          }
        : {}),
    },
    runtimeRequests: scenario.endsWith("request")
      ? [
          {
            id: RuntimeRequestId.make("pending-recovery-request"),
            nodeId:
              scenario === "starting-own-request" ? rootNodeId : NodeId.make("other-run-request"),
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
          },
        ]
      : [],
    providerSessions: [],
    providerThreads: [],
    providerTurns:
      scenario === "starting-steered"
        ? [
            {
              id: ProviderTurnId.make("provider_turn_queued_restart_steered"),
              runAttemptId: steeredAttemptId,
              status: "interrupted",
            },
          ]
        : [],
    runs: [
      {
        id: runId,
        status,
        startedAt,
        rootNodeId,
        activeAttemptId: attemptId,
        userMessageId: MessageId.make("message_queued_restart"),
        queuePosition: 1,
        providerInstanceId: ProviderInstanceId.make("codex"),
        ...(scenario === "running-resume"
          ? { usageLimitContinuationOfRunId: RunId.make("run_queued_restart_limited") }
          : {}),
        ...(status === "preparing"
          ? {
              workspacePreparation: {
                type: "worktree",
                baseRef: "parent-local-commit",
                startFromOrigin: false,
              },
            }
          : {}),
      },
    ],
    attempts: [
      ...(scenario === "starting-steered"
        ? [{ id: steeredAttemptId, runId, rootNodeId, status: "interrupted" }]
        : []),
      {
        id: attemptId,
        runId,
        rootNodeId,
        status: status === "running" ? "running" : "pending",
        startedAt: status === "running" ? startedAt : null,
      },
    ],
    nodes: [
      ...(scenario === "starting-other-request"
        ? [
            {
              id: NodeId.make("other-run-request"),
              runId: RunId.make("earlier-run"),
              status: "waiting",
            },
          ]
        : []),
      {
        id: rootNodeId,
        runId,
        status: status === "running" ? "running" : "pending",
        startedAt: status === "running" ? startedAt : null,
      },
    ],
    subagents: [],
    messages:
      status === "starting" || status === "running"
        ? [
            {
              id: MessageId.make("message_queued_restart"),
              ...(scenario.startsWith("running-delegated")
                ? { createdBy: "agent", creationSource: "mcp" }
                : scenario === "running-resume"
                  ? { createdBy: "agent", creationSource: "server" }
                  : { createdBy: "user" }),
              ...(scenario === "starting-scheduled" ? { scheduledTaskId: "scheduled-task" } : {}),
            },
          ]
        : [],
    turnItems:
      scenario === "running-delegated-stopped"
        ? [
            {
              id: TurnItemId.make("turn_item_queued_restart_stop"),
              type: "run_interrupt_request",
              runId,
              nodeId: rootNodeId,
              status: "completed",
            },
          ]
        : [],
  } as unknown as OrchestrationV2ThreadProjection;
  const layer = ProviderRuntimeRecovery.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed([threadId]),
          // Like the store, recovery state carries only provider turns that have not ended.
          getRuntimeRecoveryProjection: () =>
            Effect.succeed({
              ...projection,
              providerTurns: projection.providerTurns.filter((turn) => turn.status === "running"),
            }),
          getMessagesById: (requestedThreadId, messageIds) =>
            Effect.succeed(
              new Map(
                projection.messages
                  .filter(
                    (message) => requestedThreadId === threadId && messageIds.includes(message.id),
                  )
                  .map((message) => [message.id, message]),
              ),
            ),
          getThreadRecords: () => Effect.succeed(projection),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          lastCommittedAt: Effect.succeed(null),
          commitCommand: (input) => {
            committedInput = input;
            return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
          },
          writeWithEffects: (input) => {
            written.push(...input.effects);
            return Effect.succeed([]);
          },
        }),
        IdAllocator.layer,
        Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
          runRecoveryOnce: Effect.succeed(false),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({
          // Three earlier restarts each cut a resend the worker had claimed.
          listByCommandId: () =>
            Effect.succeed(
              scenario === "running-delegated-capped"
                ? ([1, 1, 1].map((attemptCount) => ({ attemptCount })) as never)
                : [],
            ),
          reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const summary =
      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
    assert.equal(summary.terminalizedRuns, terminalized ? 1 : 0);
    const command = committedInput;
    assert.isNotNull(command);
    if (command === null) return;
    const runEvent = command.events.find((event) => event.type === "run.updated");
    const attemptEvent = command.events.find((event) => event.type === "run-attempt.updated");
    const nodeEvent = command.events.find((event) => event.type === "node.updated");
    assert.deepInclude(runEvent?.type === "run.updated" ? runEvent.payload : null, {
      status: terminalized ? "cancelled" : resent ? "starting" : "queued",
      startedAt: scenario === "starting-steered" ? startedAt : null,
    });
    if (scenario === "starting-steered") {
      assert.isDefined(runEvent);
      assert.isTrue(hasConfirmedProviderStart([runEvent.payload]));
    }
    assert.isEmpty(command.effects);
    assert.deepEqual(
      written.map((effect) => effect.request),
      resent ? [{ type: "provider-turn.start", runId }] : [],
    );
    if (terminalized) {
      assert.equal(
        attemptEvent?.type === "run-attempt.updated" ? attemptEvent.payload.status : null,
        "cancelled",
      );
      assert.equal(
        nodeEvent?.type === "node.updated" ? nodeEvent.payload.status : null,
        scenario === "starting-own-request" ? null : "cancelled",
      );
    } else {
      if (!resent) {
        assert.equal(runEvent?.type === "run.updated" ? runEvent.payload.queuePosition : null, 1);
        assert.equal(runEvent?.type === "run.updated" ? runEvent.payload.queueHeld : false, true);
      }
      if (status === "running") {
        assert.deepInclude(
          attemptEvent?.type === "run-attempt.updated" ? attemptEvent.payload : null,
          { status: "pending", startedAt: null },
        );
        assert.deepInclude(nodeEvent?.type === "node.updated" ? nodeEvent.payload : null, {
          status: "pending",
          startedAt: null,
        });
      } else {
        assert.isUndefined(attemptEvent);
        assert.isUndefined(nodeEvent);
      }
    }
    // The unsent auto-resume gets a fresh request id so the limit worker sends it again.
    if (scenario === "running-resume") {
      const rearmed = command.events.find((event) => event.type === "thread.metadata-updated");
      assert.equal(
        rearmed?.type === "thread.metadata-updated"
          ? rearmed.payload.limitRecovery?.requestId
          : null,
        command.commandId,
      );
    }
  }).pipe(Effect.provide(layer));
});

it.effect(
  "cancels the complete in-flight subtree and stops its persisted session without reopening it",
  () => {
    const threadId = ThreadId.make("thread_recovery_cancel");
    const runId = RunId.make("run_recovery_cancel");
    const attemptId = RunAttemptId.make("attempt_recovery_cancel");
    const rootNodeId = NodeId.make("node_recovery_cancel");
    const providerThreadId = ProviderThreadId.make("provider_thread_recovery_cancel");
    const providerTurnId = ProviderTurnId.make("provider_turn_recovery_cancel");
    const providerSessionId = ProviderSessionId.make("provider_session_recovery_cancel");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: { id: threadId },
      runtimeRequests: [],
      providerSessions: [
        {
          id: providerSessionId,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "ready",
          extensionStatuses: [{ key: "watch", text: "Watching" }],
        },
      ],
      providerThreads: [
        {
          id: providerThreadId,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "active",
        },
      ],
      providerTurns: [
        {
          id: providerTurnId,
          runAttemptId: attemptId,
          nodeId: rootNodeId,
          status: "running",
        },
      ],
      runs: [
        {
          id: runId,
          status: "starting",
          activeAttemptId: attemptId,
          providerThreadId,
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      ],
      attempts: [
        {
          id: attemptId,
          runId,
          rootNodeId,
          status: "running",
        },
      ],
      nodes: [{ id: rootNodeId, runId, status: "running" }],
      subagents: [],
      messages: [{ id: MessageId.make("message_recovery_cancel"), runId, streaming: true }],
      turnItems: [
        {
          id: TurnItemId.make("turn_item_recovery_cancel"),
          runId,
          nodeId: rootNodeId,
          status: "running",
        },
        ...(["assistant_message", "reasoning", "proposed_plan"] as const).map((type) => ({
          id: TurnItemId.make(`turn_item_recovery_cancel_${type}`),
          runId,
          nodeId: rootNodeId,
          type,
          status: "running",
          streaming: true,
        })),
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 2 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const summary = yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService)
        .recover;
      assert.equal(summary.terminalizedRuns, 1);
      assert.equal(summary.stoppedSessions, 1);
      assert.equal(summary.retiredEffects, 2);
      assert.deepEqual(committedInput?.cancelUnsettledEffects?.effectTypes, [
        "provider-session.apply-model-selection",
        "provider-session.apply-thread-title",
        "provider-turn.start",
        "workspace.prepare",
        "provider-turn.interrupt",
        "provider-turn.steer",
        "provider-turn.restart",
        "runtime-request.respond",
      ]);
      const events = committedInput?.events ?? [];
      assert.deepEqual(
        events.map((event) => [
          event.type,
          "status" in event.payload ? event.payload.status : null,
        ]),
        [
          ["run.updated", "cancelled"],
          ["run-attempt.updated", "cancelled"],
          ["node.updated", "cancelled"],
          ["provider-turn.updated", "cancelled"],
          ["message.updated", null],
          ["turn-item.updated", "cancelled"],
          ["turn-item.updated", "cancelled"],
          ["turn-item.updated", "cancelled"],
          ["turn-item.updated", "cancelled"],
          ["turn-item.updated", "completed"],
          ["provider-thread.updated", "idle"],
          ["provider-session.updated", "stopped"],
        ],
      );
      const messageEvent = events.find((event) => event.type === "message.updated");
      assert.isFalse(messageEvent?.type === "message.updated" && messageEvent.payload.streaming);
      const stoppedSession = events.find((event) => event.type === "provider-session.updated");
      assert.deepEqual(
        stoppedSession?.type === "provider-session.updated"
          ? stoppedSession.payload.extensionStatuses
          : undefined,
        [],
      );
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "turn-item.updated" && "streaming" in event.payload
            ? [[event.payload.type, event.payload.streaming]]
            : [],
        ),
        [
          ["assistant_message", false],
          ["reasoning", false],
          ["proposed_plan", false],
        ],
      );
    }).pipe(Effect.provide(layer));
  },
);

// A delegated chat's second message stayed held for good: its run had finished its provider turn,
// so no continuation was scheduled, and only a continuation lifts a restart's hold.
it.effect.each([
  ["turn finished", "completed", false],
  ["turn still running", "running", true],
] as const)(
  "holds a queued message after a restart only when a cut run's %s",
  ([, turnStatus, held]) => {
    const threadId = ThreadId.make("thread_queued_behind_finished_turn");
    const cutRunId = RunId.make("run_finished_turn");
    const queuedRunId = RunId.make("run_queued_behind_finished_turn");
    const attemptId = RunAttemptId.make("attempt_finished_turn");
    const rootNodeId = NodeId.make("node_finished_turn");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: {
        id: threadId,
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        snoozedUntil: null,
      },
      runtimeRequests: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [{ id: "turn_finished", runAttemptId: attemptId, status: turnStatus }],
      runs: [
        {
          id: cutRunId,
          status: "running",
          activeAttemptId: attemptId,
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        {
          id: queuedRunId,
          status: "queued",
          queuePosition: 1,
          userMessageId: "message_queued_behind_finished_turn",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      ],
      attempts: [{ id: attemptId, runId: cutRunId, rootNodeId, status: "running" }],
      nodes: [{ id: rootNodeId, runId: cutRunId, status: "running" }],
      subagents: [],
      messages: [{ id: "message_queued_behind_finished_turn", createdBy: "user" }],
      turnItems: [],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true })),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
            getMessagesById: messagesById(projection),
            getThreadRecords: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            cancelUnsettled: () => Effect.succeed([]),
            signalCancellations: () => Effect.void,
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
      const queuedUpdate = committedInput?.events.find(
        (event) => event.type === "run.updated" && event.runId === queuedRunId,
      );
      assert.equal(queuedUpdate !== undefined, held);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("cancels workflow members and child roots without run ids after restart", () => {
  const parentThreadId = ThreadId.make("thread_recovery_workflow_members");
  const childThreadId = ThreadId.make("thread_recovery_workflow_member_child");
  const memberId = NodeId.make("node_recovery_workflow_member");
  const childRootId = NodeId.make("node_recovery_workflow_member_root");
  const providerInstanceId = ProviderInstanceId.make("claudeAgent");
  const driver = ProviderDriverKind.make("claudeAgent");
  const member = {
    id: memberId,
    threadId: parentThreadId,
    runId: null,
    origin: "provider_native",
    status: "running",
    driver,
    providerInstanceId,
  };
  const parentProjection = {
    thread: { id: parentThreadId, providerInstanceId },
    runs: [],
    attempts: [],
    nodes: [
      { id: memberId, threadId: parentThreadId, runId: null, kind: "subagent", status: "running" },
    ],
    subagents: [member],
    runtimeRequests: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    messages: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const childProjection = {
    ...parentProjection,
    thread: { id: childThreadId, providerInstanceId },
    nodes: [
      {
        id: childRootId,
        threadId: childThreadId,
        runId: null,
        kind: "root_turn",
        status: "running",
      },
    ],
    subagents: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const committed: Array<Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0]> = [];
  const layer = ProviderRuntimeRecovery.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed([parentThreadId, childThreadId]),
          getRuntimeRecoveryProjection: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          lastCommittedAt: Effect.succeed(null),
          commitCommand: (input) => {
            committed.push(input);
            return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
          },
        }),
        IdAllocator.layer,
        Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
          runRecoveryOnce: Effect.succeed(false),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({
          reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
    assert.deepEqual(
      committed.flatMap((command) =>
        command.events.map((event) => [
          command.threadId,
          event.type,
          "status" in event.payload ? event.payload.status : null,
        ]),
      ),
      [
        [parentThreadId, "subagent.updated", "cancelled"],
        [parentThreadId, "node.updated", "cancelled"],
        [childThreadId, "node.updated", "cancelled"],
      ],
    );
  }).pipe(Effect.provide(layer));
});

it.effect(
  "clears persisted pendingBackgroundTasks and terminalizes stale background items on settled runs",
  () => {
    const threadId = ThreadId.make("thread_recovery_background");
    const settledRunId = RunId.make("run_recovery_background_settled");
    const activeRunId = RunId.make("run_recovery_background_active");
    const activeAttemptId = RunAttemptId.make("attempt_recovery_background_active");
    const activeRootNodeId = NodeId.make("node_recovery_background_active");
    const idleProviderThreadId = ProviderThreadId.make("provider_thread_recovery_background_idle");
    const activeProviderThreadId = ProviderThreadId.make(
      "provider_thread_recovery_background_active",
    );
    const secondaryProviderThreadId = ProviderThreadId.make(
      "provider_thread_recovery_background_secondary",
    );
    const providerSessionId = ProviderSessionId.make("provider_session_recovery_background");
    const settledStaleItemId = TurnItemId.make("turn_item_recovery_background_stale");
    const activeRunItemId = TurnItemId.make("turn_item_recovery_background_active");
    const nullRunCommandItemId = TurnItemId.make("turn_item_recovery_background_null_run");
    const nullRunSubagentItemId = TurnItemId.make("turn_item_recovery_background_null_subagent");
    const claudeInstanceId = ProviderInstanceId.make("claude");
    const secondaryInstanceId = ProviderInstanceId.make("claude-secondary");
    const subagentInstanceId = ProviderInstanceId.make("claude-subagent");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: { id: threadId },
      runtimeRequests: [],
      providerSessions: [
        {
          id: providerSessionId,
          driver: ProviderDriverKind.make("claude"),
          providerInstanceId: claudeInstanceId,
          status: "ready",
        },
      ],
      providerThreads: [
        {
          id: idleProviderThreadId,
          driver: ProviderDriverKind.make("claude"),

          providerInstanceId: claudeInstanceId,
          status: "idle",
          pendingBackgroundTasks: [{ taskId: "bg-settled", description: "sleep 30" }],
        },
        {
          id: activeProviderThreadId,
          driver: ProviderDriverKind.make("claude"),
          providerInstanceId: claudeInstanceId,
          status: "active",
          pendingBackgroundTasks: [{ taskId: "bg-active", description: "npm test" }],
        },
        {
          id: secondaryProviderThreadId,
          driver: ProviderDriverKind.make("claude"),
          providerInstanceId: secondaryInstanceId,
          status: "idle",
          pendingBackgroundTasks: [],
        },
      ],
      providerTurns: [{ runAttemptId: activeAttemptId, status: "running" }],
      runs: [
        {
          id: settledRunId,
          status: "completed",
          providerInstanceId: claudeInstanceId,
        },
        {
          id: activeRunId,
          status: "running",
          activeAttemptId,
          providerInstanceId: claudeInstanceId,
        },
      ],
      attempts: [
        {
          id: activeAttemptId,
          runId: activeRunId,
          rootNodeId: activeRootNodeId,
          status: "running",
        },
      ],
      nodes: [{ id: activeRootNodeId, runId: activeRunId, status: "running" }],
      subagents: [],
      messages: [],
      turnItems: [
        {
          id: settledStaleItemId,
          runId: settledRunId,
          nodeId: null,
          providerThreadId: idleProviderThreadId,
          type: "command_execution",
          status: "running",
        },
        {
          id: activeRunItemId,
          runId: activeRunId,
          nodeId: activeRootNodeId,
          providerThreadId: activeProviderThreadId,
          type: "dynamic_tool",
          status: "running",
        },
        {
          id: nullRunCommandItemId,
          runId: null,
          nodeId: null,
          providerThreadId: secondaryProviderThreadId,
          type: "command_execution",
          status: "running",
        },
        {
          id: nullRunSubagentItemId,
          runId: null,
          nodeId: null,
          providerThreadId: secondaryProviderThreadId,
          type: "subagent",
          status: "running",
          providerInstanceId: subagentInstanceId,
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            listByCommandId: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const summary =
        yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
      assert.equal(summary.terminalizedRuns, 1);
      const events = committedInput?.events ?? [];

      const turnItemCancels = events.filter(
        (event) => event.type === "turn-item.updated" && event.payload.status === "cancelled",
      );

      assert.equal(turnItemCancels.length, 4);
      assert.deepEqual(
        turnItemCancels
          .map((event) => event.type === "turn-item.updated" && event.payload.id)
          .sort(),
        [activeRunItemId, nullRunCommandItemId, nullRunSubagentItemId, settledStaleItemId].sort(),
      );

      const cancelById = (id: TurnItemId) =>
        turnItemCancels.find(
          (event) => event.type === "turn-item.updated" && event.payload.id === id,
        );
      assert.equal(cancelById(nullRunCommandItemId)?.providerInstanceId, secondaryInstanceId);

      assert.notEqual(subagentInstanceId, secondaryInstanceId);
      assert.equal(cancelById(nullRunSubagentItemId)?.providerInstanceId, subagentInstanceId);

      assert.equal(cancelById(settledStaleItemId)?.providerInstanceId, claudeInstanceId);

      const providerThreadEvents = events.filter(
        (event) => event.type === "provider-thread.updated",
      );

      assert.equal(providerThreadEvents.length, 2);
      for (const event of providerThreadEvents) {
        if (event.type !== "provider-thread.updated") continue;
        assert.deepEqual(event.payload.pendingBackgroundTasks ?? [], []);
      }
      const idleThreadEvent = providerThreadEvents.find(
        (event) =>
          event.type === "provider-thread.updated" && event.payload.id === idleProviderThreadId,
      );
      assert.equal(
        idleThreadEvent?.type === "provider-thread.updated" ? idleThreadEvent.payload.status : null,
        "idle",
      );
      const activeThreadEvent = providerThreadEvents.find(
        (event) =>
          event.type === "provider-thread.updated" && event.payload.id === activeProviderThreadId,
      );
      assert.equal(
        activeThreadEvent?.type === "provider-thread.updated"
          ? activeThreadEvent.payload.status
          : null,
        "idle",
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "terminalizes a leftover nonpersistent dynamic_tool on a settled run after process loss",
  () => {
    const threadId = ThreadId.make("thread_recovery_orphan_wait");
    const settledRunId = RunId.make("run_recovery_orphan_wait_settled");
    const providerThreadId = ProviderThreadId.make("provider_thread_recovery_orphan_wait");
    const orphanWaitItemId = TurnItemId.make(
      "turn-item:provider:codex:native-item:exec-4669f3bb-78c9-4af1-b44e-daa340d2c538",
    );
    const persistentMonitorItemId = TurnItemId.make(
      "turn-item:provider:codex:native-item:exec-persistent-monitor",
    );
    const orphanWaitNodeId = NodeId.make("node_recovery_orphan_wait");
    const persistentMonitorNodeId = NodeId.make("node_recovery_persistent_monitor");
    const codexInstanceId = ProviderInstanceId.make("codex");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: { id: threadId, providerInstanceId: codexInstanceId },
      runtimeRequests: [],
      providerSessions: [],
      providerThreads: [
        {
          id: providerThreadId,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          status: "idle",
          pendingBackgroundTasks: [],
        },
      ],
      providerTurns: [],
      runs: [{ id: settledRunId, status: "completed", providerInstanceId: codexInstanceId }],
      attempts: [],
      nodes: [
        { id: orphanWaitNodeId, runId: settledRunId, status: "running", kind: "tool_call" },
        {
          id: persistentMonitorNodeId,
          runId: settledRunId,
          status: "running",
          kind: "tool_call",
        },
      ],
      subagents: [],
      messages: [],
      turnItems: [
        {
          id: orphanWaitItemId,
          runId: settledRunId,
          nodeId: orphanWaitNodeId,
          providerThreadId,
          type: "dynamic_tool",
          status: "running",
          toolName: "t3-code.t3_thread_wait",
          input: {
            threadId:
              "thread:delegated-task:command%3Amcp%3Aaafffab1-e811-458a-ae83-558e542c61ff%3Adelegate-task%3Areview-mobile-reconnect-opus-20260815",
            timeoutMs: 30000,
          },
        },
        {
          id: persistentMonitorItemId,
          runId: settledRunId,
          nodeId: persistentMonitorNodeId,
          providerThreadId,
          type: "dynamic_tool",
          status: "running",
          toolName: "grok.monitor",
          input: { persistent: true, command: "tail -f" },
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            listByCommandId: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const summary =
        yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
      assert.equal(summary.terminalizedRuns, 0);
      const turnItemCancels = (committedInput?.events ?? []).filter(
        (event) => event.type === "turn-item.updated" && event.payload.status === "cancelled",
      );

      assert.equal(turnItemCancels.length, 2);
      assert.deepEqual(
        turnItemCancels
          .map((event) => event.type === "turn-item.updated" && event.payload.id)
          .sort(),
        [orphanWaitItemId, persistentMonitorItemId].sort(),
      );
      const nodeCancels = (committedInput?.events ?? []).filter(
        (event) => event.type === "node.updated" && event.payload.status === "cancelled",
      );
      assert.equal(nodeCancels.length, 2);
      assert.deepEqual(
        nodeCancels.map((event) => event.type === "node.updated" && event.payload.id).sort(),
        [orphanWaitNodeId, persistentMonitorNodeId].sort(),
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "terminalizes the linked subagent and node for a stale subagent item on a settled run",
  () => {
    const threadId = ThreadId.make("thread_recovery_subagent");
    const settledRunId = RunId.make("run_recovery_subagent_settled");
    const providerThreadId = ProviderThreadId.make("provider_thread_recovery_subagent");
    const staleSubagentNodeId = NodeId.make("node_recovery_subagent_stale");
    const doneSubagentNodeId = NodeId.make("node_recovery_subagent_done");
    const staleItemId = TurnItemId.make("turn_item_recovery_subagent_stale");
    const doneItemId = TurnItemId.make("turn_item_recovery_subagent_done");
    const claudeInstanceId = ProviderInstanceId.make("claude");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: { id: threadId },
      runtimeRequests: [],
      providerSessions: [],
      providerThreads: [
        {
          id: providerThreadId,
          driver: ProviderDriverKind.make("claude"),
          providerInstanceId: claudeInstanceId,
          status: "idle",
          pendingBackgroundTasks: [],
        },
      ],
      providerTurns: [],

      runs: [{ id: settledRunId, status: "completed", providerInstanceId: claudeInstanceId }],
      attempts: [],
      nodes: [
        { id: staleSubagentNodeId, runId: settledRunId, status: "running" },
        { id: doneSubagentNodeId, runId: settledRunId, status: "completed" },
      ],
      subagents: [
        {
          id: staleSubagentNodeId,
          runId: settledRunId,
          origin: "provider_native",
          driver: ProviderDriverKind.make("claude"),
          providerInstanceId: claudeInstanceId,
          status: "running",
        },
        {
          id: doneSubagentNodeId,
          runId: settledRunId,
          origin: "provider_native",
          driver: ProviderDriverKind.make("claude"),
          providerInstanceId: claudeInstanceId,
          status: "completed",
          result: "done",
        },
      ],
      messages: [],
      turnItems: [
        {
          id: staleItemId,
          runId: settledRunId,
          nodeId: staleSubagentNodeId,
          providerThreadId,
          type: "subagent",
          status: "running",
          subagentId: staleSubagentNodeId,
          providerInstanceId: claudeInstanceId,
        },
        {
          id: doneItemId,
          runId: settledRunId,
          nodeId: doneSubagentNodeId,
          providerThreadId,
          type: "subagent",
          status: "completed",
          subagentId: doneSubagentNodeId,
          providerInstanceId: claudeInstanceId,
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            listByCommandId: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
      const events = committedInput?.events ?? [];

      const turnItemCancels = events.filter(
        (event) => event.type === "turn-item.updated" && event.payload.status === "cancelled",
      );
      assert.equal(turnItemCancels.length, 1);

      const subagentCancels = events.filter((event) => event.type === "subagent.updated");
      assert.equal(subagentCancels.length, 1);
      const subagentCancel = subagentCancels[0];
      assert.equal(
        subagentCancel?.type === "subagent.updated" ? subagentCancel.payload.id : null,
        staleSubagentNodeId,
      );
      assert.equal(
        subagentCancel?.type === "subagent.updated" ? subagentCancel.payload.status : null,
        "cancelled",
      );

      const nodeCancels = events.filter((event) => event.type === "node.updated");
      assert.equal(nodeCancels.length, 1);
      const nodeCancel = nodeCancels[0];
      assert.equal(
        nodeCancel?.type === "node.updated" ? nodeCancel.payload.id : null,
        staleSubagentNodeId,
      );

      assert.isFalse(
        events.some(
          (event) => event.type === "subagent.updated" && event.payload.id === doneSubagentNodeId,
        ),
      );
      assert.isFalse(
        events.some(
          (event) => event.type === "node.updated" && event.payload.id === doneSubagentNodeId,
        ),
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect("leaves delegated tasks to their own child threads after process loss", () => {
  const threadId = ThreadId.make("thread_recovery_delegation");
  const settledRunId = RunId.make("run_recovery_delegation_settled");
  const runningRunId = RunId.make("run_recovery_delegation_running");
  const providerThreadId = ProviderThreadId.make("provider_thread_recovery_delegation");
  const claudeInstanceId = ProviderInstanceId.make("claude");
  const driver = ProviderDriverKind.make("claude");
  const settledTaskId = NodeId.make("node_recovery_delegation_settled");
  const runningTaskId = NodeId.make("node_recovery_delegation_running");
  const nativeSubagentId = NodeId.make("node_recovery_native_subagent");
  const delegatedTask = (id: NodeId, runId: RunId) => ({
    id,
    runId,
    origin: "app_owned",
    childThreadId: ThreadId.make(`thread:delegated-task:${id}`),
    driver,
    providerInstanceId: claudeInstanceId,
    status: "running",
  });
  const subagentItem = (subagentId: NodeId, runId: RunId, origin: string) => ({
    id: TurnItemId.make(`turn_item:${subagentId}`),
    runId,
    nodeId: subagentId,
    providerThreadId,
    type: "subagent",
    status: "running",
    subagentId,
    origin,
    childThreadId:
      origin === "app_owned" ? ThreadId.make(`thread:delegated-task:${subagentId}`) : null,
    providerInstanceId: claudeInstanceId,
    title: `subagent ${subagentId}`,
  });
  let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
    null;
  const projection = {
    thread: { id: threadId, providerInstanceId: claudeInstanceId },
    runtimeRequests: [],
    providerSessions: [],
    providerThreads: [
      {
        id: providerThreadId,
        driver,
        providerInstanceId: claudeInstanceId,
        ownerNodeId: null,
        status: "idle",
        pendingBackgroundTasks: [],
      },
    ],
    providerTurns: [
      { runAttemptId: RunAttemptId.make("attempt_recovery_delegation"), status: "running" },
    ],
    runs: [
      {
        id: settledRunId,
        ordinal: 1,
        status: "completed",
        providerThreadId,
        providerInstanceId: claudeInstanceId,
      },
      {
        id: runningRunId,
        ordinal: 2,
        status: "running",
        activeAttemptId: RunAttemptId.make("attempt_recovery_delegation"),
        providerThreadId,
        providerInstanceId: claudeInstanceId,
      },
    ],
    attempts: [],
    nodes: [
      { id: settledTaskId, runId: settledRunId, status: "running", kind: "subagent" },
      { id: runningTaskId, runId: runningRunId, status: "running", kind: "subagent" },
      { id: nativeSubagentId, runId: settledRunId, status: "running", kind: "subagent" },
    ],
    subagents: [
      delegatedTask(settledTaskId, settledRunId),
      delegatedTask(runningTaskId, runningRunId),
      {
        ...delegatedTask(nativeSubagentId, settledRunId),
        origin: "provider_native",
        childThreadId: null,
      },
    ],
    messages: [],
    turnItems: [
      subagentItem(settledTaskId, settledRunId, "app_owned"),
      subagentItem(runningTaskId, runningRunId, "app_owned"),
      subagentItem(nativeSubagentId, settledRunId, "provider_native"),
    ],
  } as unknown as OrchestrationV2ThreadProjection;
  const layer = ProviderRuntimeRecovery.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed([threadId]),
          getRuntimeRecoveryProjection: () => Effect.succeed(projection),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          lastCommittedAt: Effect.succeed(null),
          commitCommand: (input) => {
            committedInput = input;
            return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
          },
        }),
        IdAllocator.layer,
        Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
          runRecoveryOnce: Effect.succeed(false),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({
          listByCommandId: () => Effect.succeed([]),
          reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
    const events = committedInput?.events ?? [];
    const touched = events.flatMap((event) =>
      event.type === "turn-item.updated"
        ? event.payload.type === "subagent"
          ? [event.payload.subagentId]
          : []
        : event.type === "subagent.updated" || event.type === "node.updated"
          ? [event.payload.id]
          : [],
    );

    assert.isTrue(
      events.some(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === runningRunId &&
          event.payload.status === "cancelled",
      ),
    );
    assert.notInclude(touched, settledTaskId);
    assert.notInclude(touched, runningTaskId);
    assert.include(touched, nativeSubagentId);

    const noted = events.flatMap((event) =>
      event.type === "run.background-work-cancelled"
        ? event.payload.restartCancelledBackgroundWork.map((work) => work.label)
        : [],
    );
    assert.deepEqual(noted, [`subagent ${nativeSubagentId}`]);
  }).pipe(Effect.provide(layer));
});

function restartHoldFixture() {
  const threadId = ThreadId.make("thread_restart_hold");
  const runId = RunId.make("run_restart_hold");
  const providerThreadId = ProviderThreadId.make("provider_thread_restart_hold");
  const instanceId = ProviderInstanceId.make("claudeAgent");
  const startedAt = DateTime.makeUnsafe("2026-11-07T23:02:00.000Z");
  const verify = {
    kind: "command" as const,
    taskId: "baavq1vr7",
    description: "Replay CI validation",
  };
  const devServer = { kind: "command" as const, taskId: "bdevsrv1", description: "vp run dev" };
  const audit = {
    kind: "background_task" as const,
    taskId: "baudit1",
    description: "Audit the diff",
  };
  const projectionWith = (
    pendingBackgroundTasks: ReadonlyArray<typeof verify | typeof devServer | typeof audit>,
    turnItems: ReadonlyArray<unknown> = [],
  ) =>
    ({
      thread: {
        id: threadId,
        title: "AB#975 one-sided book",
        providerInstanceId: instanceId,
        archivedAt: null,
        deletedAt: null,
      },
      runtimeRequests: [],
      providerSessions: [],
      providerThreads: [
        {
          id: providerThreadId,
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: instanceId,
          ownerNodeId: null,
          status: "idle",
          pendingBackgroundTasks,
        },
      ],
      providerTurns: [],
      runs: [
        {
          id: runId,
          ordinal: 1,
          status: "completed",
          providerInstanceId: instanceId,
          providerThreadId,
          requestedAt: startedAt,
          startedAt,
          completedAt: startedAt,
        },
      ],
      attempts: [],
      nodes: [],
      subagents: [],
      messages: [],
      turnItems,
    }) as unknown as OrchestrationV2ThreadProjection;
  return { threadId, runId, providerThreadId, verify, devServer, audit, projectionWith };
}

function restartHoldLayer(input: {
  readonly threadId: ThreadId;
  readonly projection: () => OrchestrationV2ThreadProjection;
  readonly live?: Stream.Stream<OrchestrationV2StoredEvent>;
  readonly commands?: () => ReadonlyArray<ProjectionStore.ProjectionOpenCommandTask>;
  readonly onCommit?: (
    input: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0],
  ) => void;
}) {
  return ProviderRuntimeRecovery.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed([input.threadId]),
          getRuntimeRecoveryProjection: () => Effect.sync(input.projection),
          getOpenCommandTasks: Effect.sync(() => input.commands?.() ?? []),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          lastCommittedAt: Effect.succeed(null),
          latestSequence: () => Effect.succeed(0),
          stream: () => input.live ?? Stream.never,
          commitCommand: (committed) => {
            input.onCommit?.(committed);
            return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
          },
        }),
        IdAllocator.layer,
        Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
          runRecoveryOnce: Effect.succeed(false),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({
          listByCommandId: () => Effect.succeed([]),
          reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
        }),
      ),
    ),
  );
}

/** The service built in the test's scope, which the shared hold watch lives in. */
const restartHoldService = (input: Parameters<typeof restartHoldLayer>[0]) =>
  Layer.build(restartHoldLayer(input)).pipe(
    Effect.map(Context.get(ProviderRuntimeRecovery.ProviderRuntimeRecoveryService)),
  );

// A command a chat waits on runs through t3_command_run; a native background shell is a dev
// server or a watcher as often as not.
it.effect("holds no update for a chat's background shells, which a restart reports", () => {
  const fixture = restartHoldFixture();
  let committed: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null = null;
  return Effect.gen(function* () {
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    assert.deepEqual(yield* recovery.restartHold, { work: [], runningTurns: [], commands: [] });

    yield* recovery.reconcile("shutdown");
    const notes = (committed?.events ?? []).flatMap((event) =>
      event.type === "run.background-work-cancelled" ? [event.payload] : [],
    );
    assert.deepEqual(notes, [
      {
        runId: fixture.runId,
        restartCancelledBackgroundWork: [
          { kind: "shell", label: "Replay CI validation (id baavq1vr7)", id: "baavq1vr7" },
          { kind: "shell", label: "vp run dev (id bdevsrv1)", id: "bdevsrv1" },
        ],
      },
    ]);
  }).pipe(
    Effect.provide(
      restartHoldLayer({
        threadId: fixture.threadId,
        projection: () => fixture.projectionWith([fixture.verify, fixture.devServer]),
        onCommit: (input) => {
          committed = input;
        },
      }),
    ),
  );
});

it.effect("lists a chat that is answering, for an automatic update to wait on", () => {
  const fixture = restartHoldFixture();
  const withRun = (status: string) => {
    const base = fixture.projectionWith([]);
    return {
      ...base,
      runs: base.runs.map((run) => ({ ...run, status })),
    } as unknown as OrchestrationV2ThreadProjection;
  };
  let projection = withRun("running");
  return Effect.gen(function* () {
    const live = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const pulled = yield* Queue.unbounded<void>();
    const recovery = yield* restartHoldService({
      threadId: fixture.threadId,
      projection: () => projection,
      live: Stream.fromQueue(live).pipe(Stream.tap(() => Queue.offer(pulled, undefined))),
    });
    const answering = { threadId: fixture.threadId, threadTitle: "AB#975 one-sided book" };
    const holds = yield* Queue.unbounded<OrchestrationV2RestartHold>();
    yield* recovery.watchRestartHold.pipe(
      Stream.runForEach((hold) => Queue.offer(holds, hold)),
      Effect.forkScoped({ startImmediately: true }),
    );
    assert.deepEqual(yield* Queue.take(holds), {
      work: [],
      runningTurns: [answering],
      commands: [],
    });

    // A settled turn, waiting only on its checkpoint, is not answering.
    projection = withRun("waiting");
    yield* Queue.offer(live, {
      sequence: 1,
      event: { type: "run.updated", threadId: fixture.threadId },
    } as unknown as OrchestrationV2StoredEvent);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    assert.deepEqual(yield* Queue.take(holds), { work: [], runningTurns: [], commands: [] });

    for (const status of ["preparing", "starting"]) {
      projection = withRun(status);
      assert.deepEqual((yield* recovery.restartHold).runningTurns, [answering]);
    }
  }).pipe(Effect.scoped);
});

it.effect("reads the hold once per change for every client, and afresh for one that joins", () => {
  const fixture = restartHoldFixture();
  const withRun = (status: string, title = "AB#975 one-sided book") => {
    const base = fixture.projectionWith([]);
    return {
      ...base,
      thread: { ...base.thread, title },
      runs: base.runs.map((run) => ({ ...run, status })),
    } as unknown as OrchestrationV2ThreadProjection;
  };
  let projection = withRun("running");
  let reads = 0;
  let sequence = 0;
  let commitDuringRead: (() => void) | undefined;
  return Effect.gen(function* () {
    // Like the event sink, every reader of the stream gets every event.
    const live = yield* PubSub.unbounded<OrchestrationV2StoredEvent>({ replay: 8 });
    const pulled = yield* Queue.unbounded<void>();
    const recovery = yield* restartHoldService({
      threadId: fixture.threadId,
      projection: () => {
        reads += 1;
        commitDuringRead?.();
        commitDuringRead = undefined;
        return projection;
      },
      live: Stream.fromPubSub(live).pipe(Stream.tap(() => Queue.offer(pulled, undefined))),
    });
    const watch = Effect.gen(function* () {
      const holds = yield* Queue.unbounded<OrchestrationV2RestartHold>();
      yield* recovery.watchRestartHold.pipe(
        Stream.runForEach((hold) => Queue.offer(holds, hold)),
        Effect.forkScoped({ startImmediately: true }),
      );
      return holds;
    });
    const committed = (status: string, title?: string) => {
      projection = withRun(status, title);
      sequence += 1;
      return {
        sequence,
        event: { type: "run.updated", threadId: fixture.threadId },
      } as unknown as OrchestrationV2StoredEvent;
    };
    const commitRun = (status: string, title?: string) =>
      PubSub.publish(live, committed(status, title)).pipe(Effect.andThen(Queue.take(pulled)));
    const answering = [{ threadId: fixture.threadId, threadTitle: "AB#975 one-sided book" }];
    const first = yield* watch;
    assert.deepEqual((yield* Queue.take(first)).runningTurns, answering);
    yield* commitRun("waiting");
    yield* TestClock.adjust("1 second");
    assert.deepEqual((yield* Queue.take(first)).runningTurns, []);

    // The turn starts while a new client reads; the last shared hold, read earlier, says it doesn't.
    commitDuringRead = () => PubSub.publishUnsafe(live, committed("running"));
    const second = yield* watch;
    assert.deepEqual((yield* Queue.take(second)).runningTurns, answering);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    assert.deepEqual((yield* Queue.take(first)).runningTurns, answering);

    const readsBefore = reads;
    yield* commitRun("running", "AB#975 two-sided book");
    yield* TestClock.adjust("1 second");
    const renamed = [{ threadId: fixture.threadId, threadTitle: "AB#975 two-sided book" }];
    for (const holds of [first, second]) {
      assert.deepEqual((yield* Queue.take(holds)).runningTurns, renamed);
    }
    assert.equal(reads - readsBefore, 1);
  }).pipe(Effect.scoped);
});

// The update dialogs say which commands carry on through the update, however busy their chats are.
it.effect(
  "lists the open commands of chats that are not closed, and holds no update for them",
  () => {
    const fixture = restartHoldFixture();
    const command = (taskId: string, threadClosed: "archived" | null) => ({
      parentThreadId: fixture.threadId,
      taskId: NodeId.make(taskId),
      threadTitle: "AB#975 one-sided book",
      threadClosed,
      label: null,
      command: "vp run check:changed",
      cwd: "/workspace",
    });
    let commands: ReadonlyArray<ProjectionStore.ProjectionOpenCommandTask> = [];
    return Effect.gen(function* () {
      const live = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const pulled = yield* Queue.unbounded<void>();
      const recovery = yield* restartHoldService({
        threadId: fixture.threadId,
        projection: () => fixture.projectionWith([]),
        commands: () => commands,
        live: Stream.fromQueue(live).pipe(Stream.tap(() => Queue.offer(pulled, undefined))),
      });
      const holds = yield* Queue.unbounded<OrchestrationV2RestartHold>();
      yield* recovery.watchRestartHold.pipe(
        Stream.runForEach((hold) => Queue.offer(holds, hold)),
        Effect.forkScoped({ startImmediately: true }),
      );
      assert.deepEqual((yield* Queue.take(holds)).commands, []);

      commands = [
        command("command-task:check", null),
        command("command-task:archived", "archived"),
      ];
      yield* Queue.offer(live, {
        sequence: 1,
        event: { type: "subagent.updated", threadId: fixture.threadId },
      } as unknown as OrchestrationV2StoredEvent);
      yield* Queue.take(pulled);
      yield* TestClock.adjust("1 second");
      assert.deepEqual(yield* Queue.take(holds), {
        work: [],
        runningTurns: [],
        commands: [
          {
            threadId: fixture.threadId,
            threadTitle: "AB#975 one-sided book",
            taskId: NodeId.make("command-task:check"),
            label: null,
            command: "vp run check:changed",
          },
        ],
      });
    }).pipe(Effect.scoped);
  },
);

function runningTurnFixture() {
  const fixture = restartHoldFixture();
  const item = (id: string, type: string, status: string, fields: object = {}) => ({
    id: TurnItemId.make(id),
    runId: fixture.runId,
    nodeId: null,
    providerThreadId: fixture.providerThreadId,
    type,
    status,
    title: null,
    nativeItemRef: { nativeId: id },
    ...fields,
  });
  const running = (
    turnItems: ReadonlyArray<unknown>,
    pendingBackgroundTasks: ReadonlyArray<typeof fixture.verify> = [],
  ) => {
    const base = fixture.projectionWith(pendingBackgroundTasks, turnItems);
    return {
      ...base,
      runs: base.runs.map((run) => ({ ...run, status: "running", completedAt: null })),
    } as unknown as OrchestrationV2ThreadProjection;
  };
  const call = (
    kind: OrchestrationV2RestartHold["work"][number]["kind"],
    label: string,
    id: string,
  ) => ({
    threadId: fixture.threadId,
    threadTitle: "AB#975 one-sided book",
    kind,
    label,
    id,
    turnCall: true as const,
  });
  const answering = { threadId: fixture.threadId, threadTitle: "AB#975 one-sided book" };
  return { fixture, item, running, call, answering };
}

it.effect("lists the calls a running turn waits on, until it runs none", () => {
  const { fixture, item, running, call, answering } = runningTurnFixture();
  const answer = item("turn-item:answer", "assistant_message", "running");
  const bash = (status: string) =>
    item("turn-item:bash", "command_execution", status, { input: "vp run typecheck" });
  // Claude lists every tool call of a message at once, so the queued ones are already pending.
  const edit = (status: string) =>
    item("turn-item:edit", "file_change", status, { fileName: "apps/server/src/a.ts" });
  const reviewer = (status: string) =>
    item("turn-item:reviewer", "subagent", status, {
      origin: "provider_native",
      title: "Review the diff",
      nativeItemRef: { nativeId: "toolu_reviewer" },
    });
  // A delegated task runs its own turn in its own chat, which lists its own calls.
  const delegated = [
    item("turn-item:delegate", "dynamic_tool", "running", {
      toolName: "mcp__t3-code__delegate_task",
      input: { task: "Fix the bug", mode: "wait" },
    }),
    item("turn-item:child", "subagent", "running", {
      origin: "app_owned",
      title: "Fix the bug",
      childThreadId: ThreadId.make("thread_child"),
    }),
    // A t3_command_run command runs apart from the provider and outlives the restart.
    item("turn-item:command", "subagent", "running", {
      origin: "app_owned",
      title: "Checks",
      childThreadId: null,
      command: {
        command: "vp run check:changed",
        cwd: "/work",
        logPath: "/state/logs/commands/a/output.log",
        timeoutMinutes: 60,
      },
    }),
  ];
  let projection = running([answer, bash("running"), edit("pending"), reviewer("running")]);
  return Effect.gen(function* () {
    const live = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const pulled = yield* Queue.unbounded<void>();
    const recovery = yield* restartHoldService({
      threadId: fixture.threadId,
      projection: () => projection,
      live: Stream.fromQueue(live).pipe(Stream.tap(() => Queue.offer(pulled, undefined))),
    });
    const holds = yield* Queue.unbounded<OrchestrationV2RestartHold>();
    yield* recovery.watchRestartHold.pipe(
      Stream.runForEach((hold) => Queue.offer(holds, hold)),
      Effect.forkScoped({ startImmediately: true }),
    );
    const editCall = call("task", "apps/server/src/a.ts", "turn-item:edit");
    assert.deepEqual(yield* Queue.take(holds), {
      work: [
        call("shell", "vp run typecheck", "turn-item:bash"),
        editCall,
        call("subagent", "Review the diff (id toolu_reviewer)", "toolu_reviewer"),
      ],
      runningTurns: [answering],
      commands: [],
    });

    // A busy agent sends tool events without a pause, and the hold still follows its calls.
    const next = (turnItems: ReadonlyArray<unknown>) =>
      Effect.gen(function* () {
        projection = running(turnItems);
        for (let sent = 0; sent < 3; sent++) {
          yield* Queue.offer(live, {
            sequence: 1,
            event: {
              type: "turn-item.updated",
              threadId: fixture.threadId,
              payload: { type: "file_change" },
            },
          } as unknown as OrchestrationV2StoredEvent);
          yield* Queue.take(pulled);
          yield* TestClock.adjust("300 millis");
        }
        return yield* Queue.take(holds);
      });
    assert.deepEqual(
      yield* next([answer, bash("completed"), edit("running"), reviewer("completed")]),
      { work: [editCall], runningTurns: [answering], commands: [] },
    );
    // Streaming its answer, or waiting on a delegated task, the turn runs no call of its own.
    assert.deepEqual(
      yield* next([
        answer,
        bash("completed"),
        edit("completed"),
        reviewer("completed"),
        ...delegated,
      ]),
      { work: [], runningTurns: [answering], commands: [] },
    );
  }).pipe(Effect.scoped);
});

it.effect("lists no call of a turn that waits on the person or sent it to the background", () => {
  const { fixture, item, running, call } = runningTurnFixture();
  const verify = item("turn-item:verify", "command_execution", "running", {
    input: "node ado-autopilot.mjs verify",
    nativeItemRef: { nativeId: fixture.verify.taskId },
  });
  const edit = item("turn-item:edit", "file_change", "pending", { fileName: "a.ts" });
  const reviewer = item("turn-item:reviewer", "subagent", "running", {
    origin: "provider_native",
    title: "Review the diff",
    nativeItemRef: { nativeId: "toolu_reviewer" },
  });
  const reviewerCall = call("subagent", "Review the diff (id toolu_reviewer)", "toolu_reviewer");
  // The update would otherwise wait for as long as nobody answers the approval.
  let projection = {
    ...running([edit, reviewer]),
    runtimeRequests: [
      {
        id: RuntimeRequestId.make("request:approve"),
        nodeId: NodeId.make("node:approve"),
        kind: "command",
        status: "pending",
        responseCapability: { type: "live", providerSessionId: "session:approve" },
      },
    ],
  } as unknown as OrchestrationV2ThreadProjection;
  return Effect.gen(function* () {
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    // Its running subagent is still held, as background work, under the id it has as a call.
    const { turnCall: _, ...reviewerWork } = reviewerCall;
    assert.deepEqual((yield* recovery.restartHold).work, [reviewerWork]);
    projection = running([edit, reviewer]);
    assert.deepEqual((yield* recovery.restartHold).work, [
      call("task", "a.ts", "turn-item:edit"),
      reviewerCall,
    ]);
    // A command the agent sent to the background is no longer a call of the turn.
    projection = running([verify], [fixture.verify]);
    assert.deepEqual((yield* recovery.restartHold).work, []);
  }).pipe(
    Effect.provide(restartHoldLayer({ threadId: fixture.threadId, projection: () => projection })),
  );
});

it.effect("records a background command once while its turn item still runs", () => {
  const fixture = restartHoldFixture();
  const projection = fixture.projectionWith(
    [fixture.verify],
    [
      {
        id: TurnItemId.make("turn-item:verify"),
        runId: fixture.runId,
        nodeId: null,
        providerThreadId: fixture.providerThreadId,
        type: "command_execution",
        status: "running",
        input: "node ado-autopilot.mjs verify",
        nativeItemRef: { nativeId: "baavq1vr7" },
      },
    ],
  );
  let committed: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null = null;
  return Effect.gen(function* () {
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    assert.deepEqual((yield* recovery.restartHold).work, []);
    yield* recovery.reconcile("startup");
    const notes = (committed?.events ?? []).flatMap((event) =>
      event.type === "run.background-work-cancelled" ? [event.payload] : [],
    );
    assert.deepEqual(notes[0]?.restartCancelledBackgroundWork, [
      {
        kind: "shell",
        label: "node ado-autopilot.mjs verify",
        id: "turn-item:verify",
      },
    ]);
  }).pipe(
    Effect.provide(
      restartHoldLayer({
        threadId: fixture.threadId,
        projection: () => projection,
        onCommit: (input) => {
          committed = input;
        },
      }),
    ),
  );
});

// A call can outlive its run, so only its settled row ends the hold: every place T3 stops a
// runtime itself settles the calls it had open. A rollback closed that process and left its row open.
it.effect.each([
  { status: "completed", held: 1, noted: 1 },
  { status: "failed", held: 1, noted: 1 },
  { status: "interrupted", held: 1, noted: 1 },
  { status: "cancelled", held: 1, noted: 1 },
  { status: "rolled_back", held: 0, noted: 0 },
])("holds an update for and notes an open call of a $status turn: $held", (expected) => {
  const fixture = restartHoldFixture();
  const base = fixture.projectionWith(
    [],
    [
      {
        id: TurnItemId.make("turn-item:audit"),
        runId: fixture.runId,
        nodeId: null,
        providerThreadId: fixture.providerThreadId,
        type: "dynamic_tool",
        status: "running",
        title: "Audit the diff",
        toolName: "mcp__review__audit",
        input: {},
        nativeItemRef: { nativeId: "turn-item:audit" },
      },
    ],
  );
  const [first] = base.runs;
  const projection = {
    ...base,
    runs: [
      { ...first, status: expected.status },
      { ...first, id: RunId.make("run_after_rollback"), ordinal: 2 },
    ],
  } as unknown as OrchestrationV2ThreadProjection;
  let committed: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null = null;
  return Effect.gen(function* () {
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const held = (yield* recovery.restartHold).work.length;
    yield* recovery.reconcile("startup");
    const noted = (committed?.events ?? []).filter(
      (event) => event.type === "run.background-work-cancelled",
    ).length;
    assert.deepEqual({ held, noted }, { held: expected.held, noted: expected.noted });
  }).pipe(
    Effect.provide(
      restartHoldLayer({
        threadId: fixture.threadId,
        projection: () => projection,
        onCommit: (input) => {
          committed = input;
        },
      }),
    ),
  );
});

it.effect("does not hold an update for a wait on another chat or a delegated task", () => {
  const fixture = restartHoldFixture();
  const waitItem = (id: string, toolName: string, input: unknown) => ({
    id: TurnItemId.make(id),
    runId: fixture.runId,
    nodeId: null,
    providerThreadId: fixture.providerThreadId,
    type: "dynamic_tool",
    status: "running",
    title: null,
    toolName,
    input,
    nativeItemRef: { nativeId: id },
  });
  // Both waits outlived their turn, so a restart would otherwise record them as lost work.
  const waits = [
    waitItem("turn-item:thread-wait", "mcp__t3-code__t3_thread_wait", { threadId: "other" }),
    waitItem("turn-item:delegate-wait", "t3-code.delegate_task", { task: "x", mode: "wait" }),
  ];
  let projection = fixture.projectionWith([], waits);
  return Effect.gen(function* () {
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    assert.deepEqual(yield* recovery.restartHold, { work: [], runningTurns: [], commands: [] });

    // Work the chat itself runs still holds the update.
    projection = fixture.projectionWith([fixture.audit], waits);
    assert.deepEqual(
      (yield* recovery.restartHold).work.map((entry) => entry.id),
      [fixture.audit.taskId],
    );
  }).pipe(
    Effect.provide(restartHoldLayer({ threadId: fixture.threadId, projection: () => projection })),
  );
});

it.effect.each([
  // A continuation takes the cut turn's place first, so its end lets the result back in line.
  { turnCut: true, continues: true, hold: { queueHeld: true, queueHeldByRestart: true } },
  { turnCut: true, continues: false, hold: { queueHeld: true } },
  { turnCut: false, continues: true, hold: "untouched" },
] as const)(
  "a result in line for a seat after a restart (turn cut: $turnCut, continues: $continues)",
  ({ turnCut, continues, hold }) => {
    const threadId = ThreadId.make("thread_result_restart");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const driver = "codex";
    const resultRunId = RunId.make("run_result");
    const sendRunId = RunId.make("run_sibling_send");
    const cutAttemptId = RunAttemptId.make("attempt_cut");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: { id: threadId, providerInstanceId, archivedAt: null, deletedAt: null },
      runtimeRequests: [],
      providerSessions: [{ id: "session_cut", providerInstanceId, driver, status: "ready" }],
      providerThreads: [
        {
          id: "provider_thread_cut",
          appThreadId: threadId,
          ownerNodeId: null,
          providerInstanceId,
          providerSessionId: "session_cut",
          driver,
          nativeThreadRef: { nativeId: "native_cut", strength: "strong", driver },
          status: "active",
        },
      ],
      providerTurns: turnCut
        ? [
            {
              id: "provider_turn_cut",
              providerThreadId: "provider_thread_cut",
              runAttemptId: cutAttemptId,
              status: "running",
            },
          ]
        : [],
      runs: [
        ...(turnCut
          ? [
              {
                id: RunId.make("run_cut"),
                ordinal: 1,
                status: "running",
                activeAttemptId: cutAttemptId,
                providerThreadId: "provider_thread_cut",
                startedAt: DateTime.makeUnsafe("2026-12-28T10:00:00.000Z"),
                userMessageId: "message_cut",
                providerInstanceId,
              },
            ]
          : []),
        {
          id: resultRunId,
          ordinal: 2,
          status: "queued",
          queuePosition: 1,
          queueHeld: true,
          queueHeldByRepoCap: true,
          deliversResult: true,
          userMessageId: "message_result",
          providerInstanceId,
        },
        {
          id: sendRunId,
          ordinal: 3,
          status: "queued",
          queuePosition: 2,
          queueHeld: true,
          queueHeldByRepoCap: true,
          userMessageId: "message_send",
          providerInstanceId,
        },
      ],
      attempts: [],
      nodes: [],
      subagents: [],
      messages: [
        { id: "message_cut", createdBy: "user" },
        { id: "message_result", createdBy: "agent" },
        { id: "message_send", createdBy: "agent" },
      ],
      turnItems: [],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: continues })),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
            getMessagesById: messagesById(projection),
            getThreadRecords: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            cancelUnsettled: () => Effect.succeed([]),
            signalCancellations: () => Effect.void,
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");

      for (const runId of [resultRunId, sendRunId]) {
        const recovered = committedInput?.events.flatMap((event) =>
          event.type === "run.updated" && event.payload.id === runId
            ? [
                {
                  queueHeld: event.payload.queueHeld,
                  queueHeldByRestart: event.payload.queueHeldByRestart,
                  queueHeldByRepoCap: event.payload.queueHeldByRepoCap,
                },
              ]
            : [],
        );
        assert.deepEqual(
          recovered ?? [],
          hold === "untouched"
            ? []
            : [{ queueHeldByRestart: undefined, queueHeldByRepoCap: undefined, ...hold }],
        );
      }
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "strips queueHeldByRepoCap from a sibling send on a repeated restart behind an already restart-held result",
  () => {
    const threadId = ThreadId.make("thread_result_second_restart");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const driver = "codex";
    const resultRunId = RunId.make("run_result_already_restart_held");
    const sendRunId = RunId.make("run_send_still_cap_held");
    const cutAttemptId = RunAttemptId.make("attempt_cut_2");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: { id: threadId, providerInstanceId, archivedAt: null, deletedAt: null },
      runtimeRequests: [],
      providerSessions: [{ id: "session_cut", providerInstanceId, driver, status: "ready" }],
      providerThreads: [
        {
          id: "provider_thread_cut",
          appThreadId: threadId,
          ownerNodeId: null,
          providerInstanceId,
          providerSessionId: "session_cut",
          driver,
          nativeThreadRef: { nativeId: "native_cut", strength: "strong", driver },
          status: "active",
        },
      ],
      providerTurns: [
        {
          id: "provider_turn_cut",
          providerThreadId: "provider_thread_cut",
          runAttemptId: cutAttemptId,
          status: "running",
        },
      ],
      runs: [
        {
          id: RunId.make("run_cut_2"),
          ordinal: 1,
          status: "running",
          activeAttemptId: cutAttemptId,
          providerThreadId: "provider_thread_cut",
          startedAt: DateTime.makeUnsafe("2026-12-28T10:00:00.000Z"),
          userMessageId: "message_cut",
          providerInstanceId,
        },
        {
          id: resultRunId,
          ordinal: 2,
          status: "queued",
          queuePosition: 1,
          queueHeld: true,
          queueHeldByRestart: true,
          deliversResult: true,
          userMessageId: "message_result",
          providerInstanceId,
        },
        {
          id: sendRunId,
          ordinal: 3,
          status: "queued",
          queuePosition: 2,
          queueHeld: true,
          queueHeldByRepoCap: true,
          userMessageId: "message_send",
          providerInstanceId,
        },
      ],
      attempts: [],
      nodes: [],
      subagents: [],
      messages: [
        { id: "message_cut", createdBy: "user" },
        { id: "message_result", createdBy: "agent" },
        { id: "message_send", createdBy: "agent" },
      ],
      turnItems: [],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false })),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
            getMessagesById: messagesById(projection),
            getThreadRecords: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            cancelUnsettled: () => Effect.succeed([]),
            signalCancellations: () => Effect.void,
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");

      const recoveredSend = committedInput?.events.flatMap((event) =>
        event.type === "run.updated" && event.payload.id === sendRunId
          ? [
              {
                queueHeld: event.payload.queueHeld,
                queueHeldByRestart: event.payload.queueHeldByRestart,
                queueHeldByRepoCap: event.payload.queueHeldByRepoCap,
              },
            ]
          : [],
      );
      assert.deepEqual(recoveredSend ?? [], [
        { queueHeld: true, queueHeldByRestart: undefined, queueHeldByRepoCap: undefined },
      ]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([
  ["queued", true, "user"],
  ["queued", true, "agent"],
  ["queued", false, "user"],
  ["preparing", true, "user"],
] as const)(
  "recovers %s work after restart (continuation on: %s, queued by %s)",
  ([status, continues, author]) => {
    const threadId = ThreadId.make("thread_queued_restart");
    const runId = RunId.make("run_queued_restart");
    const attemptId = RunAttemptId.make("attempt_queued_restart");
    const rootNodeId = NodeId.make("node_queued_restart");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: { id: threadId },
      runtimeRequests: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      runs: [
        {
          id: runId,
          status,
          queuePosition: 1,
          userMessageId: "message_queued_restart",
          providerInstanceId: ProviderInstanceId.make("codex"),
          ...(status === "preparing"
            ? {
                workspacePreparation: {
                  type: "worktree",
                  baseRef: "parent-local-commit",
                  startFromOrigin: false,
                },
              }
            : {}),
        },
      ],
      attempts: [
        {
          id: attemptId,
          runId,
          rootNodeId,
          status: "pending",
        },
      ],
      nodes: [
        {
          id: rootNodeId,
          runId,
          status: "pending",
        },
      ],
      subagents: [],
      messages: [{ id: "message_queued_restart", createdBy: author }],
      turnItems: [],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: continues })),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
            getMessagesById: messagesById(projection),
            getThreadRecords: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            cancelUnsettled: () => Effect.succeed([]),
            signalCancellations: () => Effect.void,
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const summary =
        yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
      assert.equal(summary.terminalizedRuns, status === "preparing" ? 1 : 0);
      const command = committedInput;
      // No run was cut, so nothing is scheduled to lift a hold on a message nobody reviews.
      if (author === "agent") return assert.isNull(command);
      assert.isNotNull(command);
      if (command === null) return;
      const runEvent = command.events.find((event) => event.type === "run.updated");
      const attemptEvent = command.events.find((event) => event.type === "run-attempt.updated");
      const nodeEvent = command.events.find((event) => event.type === "node.updated");
      assert.equal(
        runEvent?.type === "run.updated" ? runEvent.payload.status : null,
        status === "preparing" ? "cancelled" : "queued",
      );
      assert.isEmpty(command.effects);
      if (status === "preparing") {
        assert.equal(
          attemptEvent?.type === "run-attempt.updated" ? attemptEvent.payload.status : null,
          "cancelled",
        );
        assert.equal(
          nodeEvent?.type === "node.updated" ? nodeEvent.payload.status : null,
          "cancelled",
        );
      } else {
        assert.equal(runEvent?.type === "run.updated" ? runEvent.payload.queuePosition : null, 1);
        assert.equal(runEvent?.type === "run.updated" ? runEvent.payload.queueHeld : false, true);
        // Only a restart that continues the thread lets the queue follow without a person.
        assert.equal(
          runEvent?.type === "run.updated" ? runEvent.payload.queueHeldByRestart : undefined,
          continues ? true : undefined,
        );
        assert.isUndefined(attemptEvent);
        assert.isUndefined(nodeEvent);
      }
    }).pipe(Effect.provide(layer));
  },
);
