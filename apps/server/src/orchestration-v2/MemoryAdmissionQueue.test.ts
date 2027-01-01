import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { MemoryShortage } from "@t3tools/contracts/hostMemory";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as EffectScheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as RepoConcurrencyAdmission from "../peer/RepoConcurrencyAdmission.ts";
import { refuseNewWorktree } from "../peer/RepoConcurrencyAdmission.testkit.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as MemoryAdmissionQueue from "./MemoryAdmissionQueue.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  EventStore.layer.pipe(Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  // No effect worker: a start shows as its provider-turn.start effect, and nothing runs it.
  ProviderReplayHarness.layerWithRegistry(
    { name: "memory-admission" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
).pipe(
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  Layer.provideMerge(TestClock.layer()),
);

const GIB = 1024 ** 3;
const short: MemoryShortage = {
  kind: "available",
  totalBytes: 32 * GIB,
  availableBytes: 1.7 * GIB,
  reserveBytes: 4 * GIB,
};

/** The queue, reading memory from `memory`, which the test changes. */
const queueReading = (memory: Ref.Ref<MemoryShortage | null>) =>
  MemoryAdmissionQueue.make.pipe(
    Effect.provideService(
      MemoryAdmission.MemoryAdmission,
      MemoryAdmission.MemoryAdmission.of({
        shortage: Ref.get(memory),
        shortageOn: () => Ref.get(memory),
        largestHolder: Effect.succeed(null),
      }),
    ),
  );

const fromPerson = { createdBy: "user", creationSource: "web" } as const;
const fromAgent = { createdBy: "agent", creationSource: "mcp" } as const;

const send = (
  threadId: ThreadId,
  text: string,
  from: typeof fromPerson | typeof fromAgent = fromPerson,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${text}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      ...from,
    });
    return (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!.id;
  });

const createThread = (name: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make(`thread:memory:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:memory"),
      title: name,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    return threadId;
  });

const startThread = (name: string) =>
  Effect.gen(function* () {
    const threadId = yield* createThread(name);
    return { threadId, runId: yield* send(threadId, "work") };
  });

/** A thread whose run a restart cut, as recovery leaves it. */
const cutThread = (name: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId, runId } = yield* startThread(name);
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make(`event:memory:${name}:cut`),
      type: "run.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: { ...run, status: "cancelled", startedAt: null, completedAt: now },
    });
    return { name, threadId, cutRunId: runId };
  });

/** The restart's own continuation of a cut run; returns the run it creates. */
const continueCutRun = (cut: { readonly threadId: ThreadId; readonly cutRunId: RunId }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`restart-continuation:${cut.cutRunId}`),
      threadId: cut.threadId,
      messageId: MessageId.make(`message:restart-continuation:${cut.cutRunId}`),
      text: "Continue.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
      restartContinuationOfRunId: cut.cutRunId,
    });
    return (yield* orchestrator.getThreadProjection(cut.threadId)).runs.at(-1)!.id;
  });

/** Which of `runs` have been started: their provider turn, or workspace setup, is in the outbox. */
const started = (
  runs: ReadonlyArray<{ readonly name: string; readonly runId: RunId }>,
  effectType: "provider-turn.start" | "workspace.prepare" = "provider-turn.start",
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly run_id: string }>`
      SELECT json_extract(payload_json, '$.runId') AS run_id
      FROM orchestration_v2_effect_outbox
      WHERE effect_type = ${effectType}
    `;
    const startedIds = new Set(rows.map((row) => row.run_id));
    return runs.filter((run) => startedIds.has(run.runId)).map((run) => run.name);
  });

/** A task an agent delegates while memory is short, as the MCP server asks for it. */
const delegateWhileShort = (
  parent: { readonly threadId: ThreadId; readonly runId: RunId },
  task: string,
  workspaceStrategy?: { readonly type: "worktree"; readonly baseRef: string },
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentRun = (yield* orchestrator.getThreadProjection(parent.threadId)).runs.find(
      (run) => run.id === parent.runId,
    )!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${task}`),
      parentThreadId: parent.threadId,
      parentRunId: parent.runId,
      parentNodeId: parentRun.rootNodeId!,
      task,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      waitForMemory: true,
      ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
      ...fromAgent,
    });
    const projection = yield* orchestrator.getThreadProjection(parent.threadId);
    const threadId = projection.subagents.find(
      (candidate) => candidate.prompt === task,
    )!.childThreadId!;
    return {
      name: task,
      threadId,
      runId: (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id,
    };
  });

/** The run reached its provider, as the provider turn's start reports. */
const reachProvider = (threadId: ThreadId, runId: RunId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
      (candidate) => candidate.id === runId,
    )!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make(`event:memory:${runId}:running`),
      type: "run.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: { ...run, status: "running", startedAt: now },
    });
  });

it.effect(
  "restart-cut runs start none while memory is short, then one at a time in cut order",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const memory = yield* Ref.make<MemoryShortage | null>(short);
      const queue = yield* queueReading(memory);
      const cuts: Array<{ name: string; threadId: ThreadId; cutRunId: RunId }> = [];
      for (const name of ["a", "b", "c"]) {
        cuts.push(yield* cutThread(name));
        yield* TestClock.adjust("1 second");
      }
      // The restart continues them in its own order, not the order they stopped in.
      const continued = new Map<string, { name: string; threadId: ThreadId; runId: RunId }>();
      for (const cut of [cuts[2]!, cuts[0]!, cuts[1]!]) {
        continued.set(cut.name, { ...cut, runId: yield* continueCutRun(cut) });
        yield* TestClock.adjust("1 second");
      }
      const runOf = (name: string) => continued.get(name)!;
      const inCutOrder = cuts.map((cut) => runOf(cut.name));
      const timeline: Array<ReadonlyArray<string>> = [];

      yield* queue.queueChanged;
      timeline.push(yield* started(inCutOrder));
      // Memory frees up; the reading that found it short stands until its recheck.
      yield* Ref.set(memory, null);
      yield* queue.sweep;
      timeline.push(yield* started(inCutOrder));
      yield* TestClock.adjust(MemoryAdmission.SHORTAGE_RECHECK_MS);
      yield* queue.sweep;
      timeline.push(yield* started(inCutOrder));
      // The next waits while the one before it is still on its way to its provider.
      yield* queue.queueChanged;
      timeline.push(yield* started(inCutOrder));
      yield* reachProvider(runOf("a").threadId, runOf("a").runId);
      yield* queue.queueChanged;
      timeline.push(yield* started(inCutOrder));
      // A slow start, such as a long setup script or resume, holds the queue however long it takes.
      yield* TestClock.adjust("10 minutes");
      yield* queue.sweep;
      timeline.push(yield* started(inCutOrder));
      yield* reachProvider(runOf("b").threadId, runOf("b").runId);
      yield* queue.queueChanged;
      timeline.push(yield* started(inCutOrder));

      assert.deepEqual(timeline, [[], [], ["a"], ["a"], ["a", "b"], ["a", "b"], ["a", "b", "c"]]);
      const notices = yield* Effect.forEach(inCutOrder, (run) =>
        orchestrator
          .getThreadProjection(run.threadId)
          .pipe(
            Effect.map(
              (projection) =>
                projection.turnItems.filter(
                  (item) =>
                    item.runId === run.runId &&
                    item.type === "system_notice" &&
                    item.title === "Waiting for memory",
                ).length,
            ),
          ),
      );
      assert.deepEqual(notices, [1, 1, 1], "each waiting run says once that it waits for memory");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("admits a restarted run queued during the initial empty sweep", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const read = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const memory = yield* Ref.make<MemoryShortage | null>(null);
    const queue = yield* queueReading(memory).pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        ...projections,
        getMemoryAdmissionQueue: () =>
          projections.getMemoryAdmissionQueue().pipe(
            Effect.tap(() => Deferred.succeed(read, undefined)),
            Effect.tap(() => Deferred.await(release)),
          ),
      }),
    );
    const cut = yield* cutThread("during-sweep");
    const initial = yield* Effect.forkChild(queue.sweep);
    yield* Deferred.await(read);
    const runId = yield* continueCutRun(cut);
    const changed = yield* queue.queueChanged.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(initial);
    yield* Fiber.join(changed);
    assert.deepEqual(yield* started([{ runId, name: cut.name }]), [cut.name]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("admits a restarted run queued between the initial sweep and subscription", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const cut = yield* cutThread("after-sweep");
    const restart = continueCutRun(cut).pipe(
      Effect.provideService(Orchestrator.OrchestratorV2, orchestrator),
      Effect.orDie,
    );
    yield* Layer.build(MemoryAdmissionQueue.layer).pipe(
      Effect.provide(MemoryAdmission.layerTest()),
      Effect.provideService(Scheduler.Scheduler, {
        register: (_, sweep) => sweep.pipe(Effect.orDie, Effect.andThen(restart), Effect.asVoid),
      }),
    );
    const admitted = yield* orchestrator
      .streamStoredEventsFrom({ threadId: cut.threadId, eventType: "run.updated" })
      .pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.updated" && event.payload.memoryAdmission?.admittedAt !== undefined,
        ),
        Stream.runHead,
      );
    assert.isTrue(Option.isSome(admitted));
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "drains incoming events and coalesces a burst into one admission after a stalled sweep",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const empty = yield* projections.getMemoryAdmissionQueue();
      const cut = yield* cutThread("burst");
      const runId = yield* continueCutRun(cut);
      const waiting = yield* projections.getMemoryAdmissionQueue();
      const events = yield* sink
        .readByCommandId({
          commandId: CommandId.make(`restart-continuation:${cut.cutRunId}`),
        })
        .pipe(Stream.runCollect);
      const wake = events.find(({ event }) => event.type === "run.created")!;
      const marker = events.find(({ event }) => event.type === "message.updated")!;
      assert.isDefined(wake);
      assert.isDefined(marker);

      const scheduler = new EffectScheduler.MixedScheduler("sync");
      const dispatcher = scheduler.makeDispatcher();
      // Queue offers and the fibers that consume them must use the same controllable dispatcher.
      const onDispatcher = Effect.provideService(EffectScheduler.Scheduler, {
        executionMode: scheduler.executionMode,
        makeDispatcher: () => dispatcher,
        shouldYield: (fiber) => scheduler.shouldYield(fiber),
      });
      const incoming = yield* Queue.unbounded<OrchestrationV2StoredEvent>().pipe(onDispatcher);
      let reading = yield* Deferred.make<void>();
      let release = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const admitted = yield* Deferred.make<void>();
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      let sweeps = 0;
      let snapshot = empty;
      const scope = yield* Scope.fork(yield* Effect.scope);
      yield* Layer.buildWithScope(MemoryAdmissionQueue.layer, scope).pipe(
        Effect.provide(MemoryAdmission.layerTest()),
        Effect.provideService(Scheduler.Scheduler, { register: () => Effect.void }),
        Effect.provideService(EventSink.EventSinkV2, {
          ...sink,
          stream: () => Stream.fromEffectRepeat(Queue.take(incoming)),
        }),
        Effect.provideService(ProjectionStore.ProjectionStoreV2, {
          ...projections,
          getMemoryAdmissionQueue: () =>
            Effect.suspend(() => {
              sweeps++;
              return Deferred.succeed(reading, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(snapshot),
                Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
              );
            }),
        }),
        Effect.provideService(Orchestrator.OrchestratorV2, {
          ...orchestrator,
          dispatch: (command) =>
            orchestrator
              .dispatch(command)
              .pipe(Effect.tap(() => Deferred.succeed(admitted, undefined))),
        }),
        onDispatcher,
      );
      yield* Queue.offer(incoming, wake);
      yield* Deferred.await(reading);
      assert.equal(sweeps, 1);

      snapshot = waiting;
      yield* Queue.offerAll(incoming, [...Array.from({ length: 32 }, () => wake), marker]);
      dispatcher.flush();
      assert.equal(
        yield* Queue.size(incoming),
        0,
        "the unrelated marker must be consumed while the first read is stalled",
      );
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(admitted);
      dispatcher.flush();
      assert.equal(sweeps, 2);
      assert.deepEqual(yield* started([{ runId, name: cut.name }]), [cut.name]);

      reading = yield* Deferred.make<void>();
      release = yield* Deferred.make<void>();
      yield* Queue.offer(incoming, wake);
      yield* Deferred.await(reading);
      yield* Queue.offer(incoming, wake);
      dispatcher.flush();
      assert.equal(yield* Queue.size(incoming), 0);
      yield* Scope.close(scope, Exit.void);
      assert.isTrue(yield* Deferred.isDone(interrupted));
      assert.equal(sweeps, 3, "teardown discarded the wake pending behind the interrupted read");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a person's start is never held, and starts their chat's waiting run at once", () =>
  Effect.gen(function* () {
    const memory = yield* Ref.make<MemoryShortage | null>(short);
    const queue = yield* queueReading(memory);
    const cut = yield* cutThread("held");
    const held = { name: "held", runId: yield* continueCutRun(cut) };
    yield* queue.queueChanged;

    // An agent's message is no person at the chat, nor is a person's steer that the server
    // sends again after its turn ended: both wait behind the held run.
    yield* send(cut.threadId, "from an agent", fromAgent);
    yield* (yield* Orchestrator.OrchestratorV2).dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`command:steer-follow-up:${cut.cutRunId}`),
      threadId: cut.threadId,
      messageId: MessageId.make(`message:${cut.threadId}:work`),
      text: "work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      ...fromPerson,
    });
    const beforePerson = yield* started([held]);
    const fresh = yield* startThread("fresh");
    yield* send(cut.threadId, "go on");

    assert.deepEqual(beforePerson, []);
    assert.deepEqual(yield* started([held, { name: "fresh", runId: fresh.runId }]), [
      "held",
      "fresh",
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("Stop ends a waiting run and the next takes its place; a snooze only hides one", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const memory = yield* Ref.make<MemoryShortage | null>(short);
    const queue = yield* queueReading(memory);
    const stopped = yield* cutThread("stopped");
    yield* TestClock.adjust("1 second");
    const snoozed = yield* cutThread("snoozed");
    const runs = [
      { name: "stopped", runId: yield* continueCutRun(stopped) },
      { name: "snoozed", runId: yield* continueCutRun(snoozed) },
    ];
    yield* queue.queueChanged;

    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("stop:waiting"),
      threadId: stopped.threadId,
      runId: runs[0]!.runId,
    });
    yield* orchestrator.dispatch({
      type: "thread.snooze",
      commandId: CommandId.make("snooze:waiting"),
      threadId: snoozed.threadId,
      snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 })),
    });
    yield* Ref.set(memory, null);
    yield* TestClock.adjust(MemoryAdmission.SHORTAGE_RECHECK_MS);
    yield* queue.sweep;

    assert.deepEqual(yield* started(runs), ["snoozed"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an automatic retry of a failed workspace setup waits for memory, set up or not", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const memory = yield* Ref.make<MemoryShortage | null>(short);
    const queue = yield* queueReading(memory);
    const threadId = yield* createThread("setup");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send:setup"),
      threadId,
      messageId: MessageId.make("message:setup"),
      text: "work",
      attachments: [],
      dispatchMode: {
        type: "defer_start",
        workspaceStrategy: { type: "worktree", baseRef: "main" },
      },
      ...fromPerson,
    });
    const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;
    const on = (step: string) => ({ commandId: CommandId.make(`${step}:setup`), threadId, runId });
    yield* orchestrator.dispatch({
      type: "prepared-run.fail",
      ...on("fail"),
      failure: {
        class: "transport_error",
        message: "Git could not reach the remote.",
        code: null,
        retryable: true,
      },
    });
    yield* orchestrator.dispatch({ type: "prepared-run.retry", ...on("retry"), automatic: true });
    yield* queue.queueChanged;
    // A setup that finishes while the retry waits leaves it waiting, ready to start.
    yield* orchestrator.dispatch({ type: "prepared-run.release", ...on("release") });
    const whileShort = yield* started([{ name: "setup", runId }]);
    yield* Ref.set(memory, null);
    yield* TestClock.adjust(MemoryAdmission.SHORTAGE_RECHECK_MS);
    yield* queue.sweep;

    assert.deepEqual(whileShort, []);
    assert.deepEqual(yield* started([{ name: "setup", runId }]), ["setup"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { start: "at once", effectType: "provider-turn.start", workspace: undefined },
  {
    start: "after its worktree setup",
    effectType: "workspace.prepare",
    workspace: { type: "worktree", baseRef: "main" },
  },
] as const)(
  "a task delegated while memory is short, to start $start, waits its turn and then starts",
  ({ effectType, workspace }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const memory = yield* Ref.make<MemoryShortage | null>(short);
      const queue = yield* queueReading(memory);
      const parent = yield* startThread("parent");
      const child = yield* delegateWhileShort(parent, "Summarize the diff.", workspace);
      yield* queue.queueChanged;
      const whileShort = yield* started([child], effectType);
      const notices = (yield* orchestrator.getThreadProjection(child.threadId)).turnItems.filter(
        (item) => item.type === "system_notice" && item.title === "Waiting for memory",
      ).length;

      yield* Ref.set(memory, null);
      yield* TestClock.adjust(MemoryAdmission.SHORTAGE_RECHECK_MS);
      yield* queue.sweep;

      assert.deepEqual(whileShort, []);
      assert.equal(notices, 1);
      assert.deepEqual(yield* started([child], effectType), [child.name]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a disk-blocked worktree lets another chat resume, reports its wait once and retries",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      let full = true;
      const memory = yield* Ref.make<MemoryShortage | null>(null);
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const queue = yield* queueReading(memory).pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, {
          ...projections,
          getMemoryAdmissionQueue: (offset) => projections.getMemoryAdmissionQueue(offset, 1),
        }),
        Effect.provide(
          RepoConcurrencyAdmission.layerTest({
            checkDisk: (input) => (full ? refuseNewWorktree(input) : Effect.undefined),
          }),
        ),
      );
      const parent = yield* startThread("disk-parent");
      const first = yield* delegateWhileShort(parent, "Needs checkout", {
        type: "worktree",
        baseRef: "main",
      });
      yield* TestClock.adjust("1 second");
      const next = yield* delegateWhileShort(parent, "Existing checkout");
      const page = yield* projections.getMemoryAdmissionQueue(1, 1);
      assert.deepEqual(
        page.waiting.map((run) => run.id),
        [next.runId],
      );
      const store = yield* EventStore.EventStoreV2;
      const afterSequence = yield* store.latestSequence();
      yield* queue.queueChanged;
      assert.deepEqual(yield* started([next]), [next.name]);
      assert.deepEqual(yield* started([first], "workspace.prepare"), []);
      yield* reachProvider(next.threadId, next.runId);
      yield* TestClock.adjust("1 second");
      yield* queue.queueChanged;
      yield* TestClock.adjust("1 minute");
      yield* queue.sweep;
      const updates = yield* store
        .read({ afterSequence, threadId: first.threadId, eventType: "run.updated" })
        .pipe(Stream.runCollect);
      assert.equal(updates.length, 1);
      const update = updates[0]!.event;
      assert.isTrue(update.type === "run.updated" && update.payload.memoryAdmission?.diskFull);
      const blocked = yield* orchestrator.getThreadProjection(first.threadId);
      assert.isTrue(blocked.runs[0]?.memoryAdmission?.diskFull);
      const notices = blocked.turnItems.filter((item) => item.title === "Waiting for disk space");
      assert.equal(notices.length, 1);
      const notice = notices[0]!;
      assert.isTrue(
        notice.type === "system_notice" && notice.message.includes("retry automatically"),
      );
      assert.equal(blocked.runs[0]?.memoryAdmission?.admittedAt, undefined);
      full = false;
      yield* TestClock.adjust("1 minute");
      yield* queue.sweep;
      assert.deepEqual(yield* started([first], "workspace.prepare"), [first.name]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a cancelled task that waits for memory leaves the queue to the next one", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const memory = yield* Ref.make<MemoryShortage | null>(short);
    const queue = yield* queueReading(memory);
    const parent = yield* startThread("parent");
    const cancelled = yield* delegateWhileShort(parent, "Cancelled task.");
    yield* TestClock.adjust("1 second");
    const next = yield* delegateWhileShort(parent, "Next task.");
    yield* queue.queueChanged;

    // What task_cancel sends.
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop:cancelled-task"),
      threadId: cancelled.threadId,
      stopDelegatedTasks: false,
    });
    yield* Ref.set(memory, null);
    yield* TestClock.adjust(MemoryAdmission.SHORTAGE_RECHECK_MS);
    yield* queue.sweep;

    assert.deepEqual(yield* started([cancelled, next]), [next.name]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "admits a queued repair delegation once the active repair finishes even while memory stays in reserve, and holds below the hard floor",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const memory = yield* Ref.make<MemoryShortage | null>(short);
      const repairGate = yield* MemoryAdmission.makeRepairStartGate;
      const queue = yield* MemoryAdmissionQueue.make.pipe(
        Effect.provideService(
          MemoryAdmission.MemoryAdmission,
          MemoryAdmission.MemoryAdmission.of({
            shortage: Ref.get(memory),
            shortageOn: () => Ref.get(memory),
            largestHolder: Effect.succeed(null),
            ...repairGate,
          }),
        ),
      );
      const parent = yield* startThread("repair-parent");
      const ordinary = yield* delegateWhileShort(parent, "Ordinary waiting task.");
      yield* TestClock.adjust("1 second");
      const parentRun = (yield* orchestrator.getThreadProjection(parent.threadId)).runs.find(
        (run) => run.id === parent.runId,
      )!;
      const delegateRepairWhileShort = (task: string) =>
        Effect.gen(function* () {
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make(`delegate-repair:${task}`),
            parentThreadId: parent.threadId,
            parentRunId: parent.runId,
            parentNodeId: parentRun.rootNodeId!,
            task,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            waitForMemory: true,
            repairMemoryExemption: true,
            ...fromAgent,
          });
          const projection = yield* orchestrator.getThreadProjection(parent.threadId);
          const threadId = projection.subagents.find(
            (candidate) => candidate.prompt === task,
          )!.childThreadId!;
          return {
            name: task,
            threadId,
            runId: (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id,
          };
        });
      const repair2 = yield* delegateRepairWhileShort("Queued repair 2.");
      const repair3 = yield* delegateRepairWhileShort("Queued repair 3.");

      // Repair 1 is active: neither ordinary nor queued repair 2 can start while memory is short.
      const active1 = yield* Ref.make(true);
      const claim1 = yield* repairGate.claimRepairStart({
        isStillActive: () => Ref.get(active1),
      });
      assert.isTrue(claim1.admitted);
      yield* claim1.bind("thread:repair-1");
      yield* queue.queueChanged;
      assert.deepEqual(yield* started([ordinary, repair2, repair3]), []);

      // Repair 1 finishes while memory remains between reserve and hard floor -> repair 2 starts,
      // ordinary and repair 3 remain queued.
      yield* Ref.set(active1, false);
      yield* queue.queueChanged;
      assert.deepEqual(yield* started([ordinary, repair2, repair3]), [repair2.name]);

      // Repair 2 reaches provider and completes; drop memory below the 512 MiB hard floor ->
      // repair 3 must NOT start below the hard floor.
      yield* reachProvider(repair2.threadId, repair2.runId);
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const r2Run = (yield* orchestrator.getThreadProjection(repair2.threadId)).runs[0]!;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:memory:repair2:done"),
        type: "run.updated",
        threadId: repair2.threadId,
        runId: repair2.runId,
        occurredAt: now,
        payload: { ...r2Run, status: "completed", completedAt: now },
      });
      yield* Ref.set(memory, {
        kind: "available",
        totalBytes: 32 * GIB,
        availableBytes: 256 * 1024 ** 2,
        reserveBytes: 4 * GIB,
      });
      yield* TestClock.adjust(MemoryAdmission.SHORTAGE_RECHECK_MS);
      yield* queue.queueChanged;
      assert.deepEqual(yield* started([ordinary, repair2, repair3]), [repair2.name]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "samples memory fresh before repair admission, releases claims on empty admit receipts, and finds queued repairs past 200 ordinary waiters",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const memory = yield* Ref.make<MemoryShortage | null>(short);
      const returnEmptyAdmitRef = yield* Ref.make(false);
      const repairGate = yield* MemoryAdmission.makeRepairStartGate;

      const queue = yield* MemoryAdmissionQueue.make.pipe(
        Effect.provideService(
          MemoryAdmission.MemoryAdmission,
          MemoryAdmission.MemoryAdmission.of({
            shortage: Ref.get(memory),
            shortageOn: () => Ref.get(memory),
            largestHolder: Effect.succeed(null),
            ...repairGate,
          }),
        ),
        Effect.provideService(Orchestrator.OrchestratorV2, {
          ...orchestrator,
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type === "run.memory-admit" && (yield* Ref.get(returnEmptyAdmitRef))) {
                return {
                  commandId: command.commandId,
                  threadId: command.threadId,
                  replayed: false,
                  storedEvents: [],
                } as never;
              }
              return yield* orchestrator.dispatch(command);
            }),
        }),
      );

      // 1. Seed 205 ordinary waiting runs through the production projection write path (with
      //    matching thread records), then queue a repair delegation strictly behind them.
      const parent = yield* startThread("repair-flood-parent");
      const templateOrdinary = yield* delegateWhileShort(parent, "Ordinary template waiter.");
      const templateProjection = yield* orchestrator.getThreadProjection(templateOrdinary.threadId);
      const templateRun = templateProjection.runs[0]!;
      const baseMs = DateTime.toEpochMillis(yield* DateTime.now);
      for (let i = 0; i < 205; i++) {
        const waitingSince = DateTime.makeUnsafe(baseMs + (i + 1) * 10);
        const runId = RunId.make(`run:ordinary-flood-${i}`);
        const threadId = ThreadId.make(`thread:ordinary-flood-${i}`);
        yield* projections.apply({
          id: EventId.make(`event:ordinary-flood:thread:${i}`),
          type: "thread.created",
          threadId,
          occurredAt: waitingSince,
          payload: {
            ...templateProjection.thread,
            id: threadId,
            title: `Ordinary flood ${i}`,
            createdAt: waitingSince,
            updatedAt: waitingSince,
          },
        });
        yield* projections.apply({
          id: EventId.make(`event:ordinary-flood:run:${i}`),
          type: "run.created",
          threadId,
          runId,
          occurredAt: waitingSince,
          payload: {
            ...templateRun,
            id: runId,
            threadId,
            rootNodeId: NodeId.make(`node:${runId}`),
            userMessageId: MessageId.make(`msg:${runId}`),
            requestedAt: waitingSince,
            memoryAdmission: { waitingSince },
          },
        });
      }
      yield* TestClock.adjust("5 seconds");
      const parentRun = (yield* orchestrator.getThreadProjection(parent.threadId)).runs[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate-repair:past-200"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parentRun.rootNodeId!,
        task: "Repair behind 205 ordinary runs.",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        waitForMemory: true,
        repairMemoryExemption: true,
        ...fromAgent,
      });
      const repairThreadId = (yield* orchestrator.getThreadProjection(
        parent.threadId,
      )).subagents.find(
        (candidate) => candidate.prompt === "Repair behind 205 ordinary runs.",
      )!.childThreadId!;
      const repairRun = {
        name: "Repair behind 205 ordinary runs.",
        threadId: repairThreadId,
        runId: (yield* orchestrator.getThreadProjection(repairThreadId)).runs[0]!.id,
      };

      const snapshot = yield* projections.getMemoryAdmissionQueue();
      assert.equal(snapshot.waiting.length, 200);
      assert.isFalse(snapshot.waiting.some((candidate) => candidate.id === repairRun.runId));
      assert.equal(snapshot.nextRepair?.id, repairRun.runId);

      // 2. Cache a reserve reading while an active repair blocks admission, then drop memory to
      //    256 MiB only 1s later (< 15s recheck window) and free the active repair -> the fresh
      //    read must block repair admission instead of trusting the stale 1.7 GiB reading.
      const active1 = yield* Ref.make(true);
      const claim1 = yield* repairGate.claimRepairStart({
        isStillActive: () => Ref.get(active1),
      });
      yield* claim1.bind("thread:prior-repair-fresh-check");
      yield* queue.queueChanged;
      assert.deepEqual(yield* started([repairRun]), []);

      yield* TestClock.adjust("1 second");
      yield* Ref.set(active1, false);
      yield* Ref.set(memory, {
        kind: "available",
        totalBytes: 32 * GIB,
        availableBytes: 256 * 1024 ** 2,
        reserveBytes: 4 * GIB,
      });
      yield* queue.queueChanged;
      assert.deepEqual(yield* started([repairRun]), []);

      // 3. Restore reserve memory and simulate an empty run.memory-admit receipt (as during update
      //    drain): the claim must be released rather than bound so the next sweep admits it.
      yield* Ref.set(memory, short);
      yield* Ref.set(returnEmptyAdmitRef, true);
      yield* queue.queueChanged;
      assert.deepEqual(yield* started([repairRun]), []);
      assert.isFalse(yield* repairGate.isRepairBusy);

      // 4. Clear empty-receipt simulation -> repair behind 205 ordinary waiters starts cleanly.
      yield* Ref.set(returnEmptyAdmitRef, false);
      yield* queue.queueChanged;
      assert.deepEqual(yield* started([repairRun]), [repairRun.name]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "preserves repair eligibility across disk-full requeue and tracks healthy-recovery repair starts",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const memory = yield* Ref.make<MemoryShortage | null>(short);
      let diskFull = true;
      const repairGate = yield* MemoryAdmission.makeRepairStartGate;
      const queue = yield* MemoryAdmissionQueue.make.pipe(
        Effect.provideService(
          MemoryAdmission.MemoryAdmission,
          MemoryAdmission.MemoryAdmission.of({
            shortage: Ref.get(memory),
            shortageOn: () => Ref.get(memory),
            largestHolder: Effect.succeed(null),
            ...repairGate,
          }),
        ),
        Effect.provide(
          RepoConcurrencyAdmission.layerTest({
            checkDisk: (input) => (diskFull ? refuseNewWorktree(input) : Effect.undefined),
          }),
        ),
      );

      const parent = yield* startThread("repair-disk-parent");
      const parentRun = (yield* orchestrator.getThreadProjection(parent.threadId)).runs[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate-repair:disk-wait"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parentRun.rootNodeId!,
        task: "Repair needing worktree.",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        workspaceStrategy: { type: "worktree", baseRef: "main" },
        waitForMemory: true,
        repoCapBypass: "broken_main",
        ...fromAgent,
      });
      const repairThreadId = (yield* orchestrator.getThreadProjection(
        parent.threadId,
      )).subagents.find(
        (candidate) => candidate.prompt === "Repair needing worktree.",
      )!.childThreadId!;
      const repairRun = {
        name: "Repair needing worktree.",
        threadId: repairThreadId,
        runId: (yield* orchestrator.getThreadProjection(repairThreadId)).runs[0]!.id,
      };

      // Disk is full while memory is short: run gets diskFull without losing repair: true.
      yield* queue.queueChanged;
      assert.deepEqual(yield* started([repairRun], "workspace.prepare"), []);
      const marked = (yield* orchestrator.getThreadProjection(repairThreadId)).runs[0]!;
      assert.isTrue(marked.memoryAdmission?.diskFull);
      assert.isTrue(marked.memoryAdmission?.repair);

      // Disk clears and live memory recovers inside the cached shortage window -> consolidated
      // admission starts the repair and binds its claim in the gate.
      diskFull = false;
      yield* TestClock.adjust("1 second");
      yield* Ref.set(memory, null);
      yield* queue.queueChanged;
      assert.deepEqual(yield* started([repairRun], "workspace.prepare"), [repairRun.name]);
      assert.isTrue(yield* repairGate.isRepairBusy);

      // An automatic continuation of a cut repair run preserves memoryAdmission.repair.
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const startedRepair = (yield* orchestrator.getThreadProjection(repairThreadId)).runs[0]!;
      const cutAt = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:memory:repair-disk:cut"),
        type: "run.updated",
        threadId: repairThreadId,
        runId: repairRun.runId,
        occurredAt: cutAt,
        payload: { ...startedRepair, status: "cancelled", startedAt: cutAt, completedAt: cutAt },
      });
      const continuedRunId = yield* continueCutRun({
        threadId: repairThreadId,
        cutRunId: repairRun.runId,
      });
      const continuedRun = (yield* orchestrator.getThreadProjection(repairThreadId)).runs.find(
        (run) => run.id === continuedRunId,
      )!;
      assert.isTrue(continuedRun.memoryAdmission?.repair);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "releases repair reservations on disk-full requeue and same-thread continuation under sustained reserve pressure",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const memory = yield* Ref.make<MemoryShortage | null>(short);
      const fullProjects = new Set<ProjectId>();
      const repairGate = yield* MemoryAdmission.makeRepairStartGate;
      const queue = yield* MemoryAdmissionQueue.make.pipe(
        Effect.provideService(
          MemoryAdmission.MemoryAdmission,
          MemoryAdmission.MemoryAdmission.of({
            shortage: Ref.get(memory),
            shortageOn: () => Ref.get(memory),
            largestHolder: Effect.succeed(null),
            ...repairGate,
          }),
        ),
        Effect.provide(
          RepoConcurrencyAdmission.layerTest({
            checkDisk: (input) =>
              fullProjects.has(input.projectId) ? refuseNewWorktree(input) : Effect.undefined,
          }),
        ),
      );

      const parent = yield* startThread("repair-requeue-parent");
      const parentRun = (yield* orchestrator.getThreadProjection(parent.threadId)).runs[0]!;
      const projectA = ProjectId.make("project:repair-requeue-a");
      const projectB = ProjectId.make("project:repair-requeue-b");
      const dispatchRepair = (
        task: string,
        projectId: ProjectId,
        workspaceStrategy?: { readonly type: "worktree"; readonly baseRef: string },
      ) =>
        Effect.gen(function* () {
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make(`delegate-requeue:${task}`),
            parentThreadId: parent.threadId,
            parentRunId: parent.runId,
            parentNodeId: parentRun.rootNodeId!,
            projectId,
            task,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            waitForMemory: true,
            capExemption: "incident",
            ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
            ...fromAgent,
          });
          const threadId = (yield* orchestrator.getThreadProjection(
            parent.threadId,
          )).subagents.find((candidate) => candidate.prompt === task)!.childThreadId!;
          return {
            name: task,
            threadId,
            runId: (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id,
          };
        });

      const repairA = yield* dispatchRepair("Requeueable repair A", projectA, {
        type: "worktree",
        baseRef: "main",
      });
      yield* TestClock.adjust("1 second");
      const repairB = yield* dispatchRepair("Sibling repair B", projectB);

      // 1. Repair A is admitted in reserve and binds its reservation to repairA.runId.
      yield* queue.queueChanged;
      assert.deepEqual(yield* started([repairA], "workspace.prepare"), [repairA.name]);
      assert.isTrue(yield* repairGate.isRepairBusy);

      // 2. Workspace preparation requeues repair A (clearing admittedAt while status stays preparing).
      //    Its reservation must release so sibling repair B starts immediately under reserve pressure.
      fullProjects.add(projectA);
      yield* orchestrator.dispatch({
        type: "run.memory-wait",
        disk: "requeue",
        commandId: CommandId.make("requeue:repairA"),
        threadId: repairA.threadId,
        runId: repairA.runId,
        shortage: "Volume A full",
      });
      assert.isFalse(yield* repairGate.isRepairBusy);
      yield* queue.queueChanged;
      assert.deepEqual(yield* started([repairB]), [repairB.name]);

      // 3. Repair B finishes and disk A clears: repair A retries without being blocked by itself.
      yield* reachProvider(repairB.threadId, repairB.runId);
      const runB = (yield* orchestrator.getThreadProjection(repairB.threadId)).runs[0]!;
      const doneAt = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:requeue:repairB:done"),
        type: "run.updated",
        threadId: repairB.threadId,
        runId: repairB.runId,
        occurredAt: doneAt,
        payload: { ...runB, status: "completed", completedAt: doneAt },
      });
      fullProjects.delete(projectA);
      yield* queue.queueChanged;
      const runAAfterRetry = (yield* orchestrator.getThreadProjection(repairA.threadId)).runs[0]!;
      assert.isDefined(runAAfterRetry.memoryAdmission?.admittedAt);
      assert.isTrue(yield* repairGate.isRepairBusy);

      // 4. Repair A reaches provider, is cut, and is replaced by a continuation on the SAME
      //    thread: the old run's reservation must release so the continuation starts under reserve
      //    pressure instead of blocking behind its own thread's previous reservation.
      const cutAt = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:requeue:repairA:cut"),
        type: "run.updated",
        threadId: repairA.threadId,
        runId: repairA.runId,
        occurredAt: cutAt,
        payload: { ...runAAfterRetry, status: "cancelled", startedAt: cutAt, completedAt: cutAt },
      });
      const continuedRunId = yield* continueCutRun({
        threadId: repairA.threadId,
        cutRunId: repairA.runId,
      });
      const continuedBeforeAdmit = (yield* orchestrator.getThreadProjection(
        repairA.threadId,
      )).runs.find((run) => run.id === continuedRunId)!;
      assert.isTrue(continuedBeforeAdmit.memoryAdmission?.repair);
      assert.isUndefined(continuedBeforeAdmit.memoryAdmission?.admittedAt);
      assert.isFalse(yield* repairGate.isRepairBusy);
      yield* queue.queueChanged;
      assert.deepEqual(yield* started([{ name: "Repair A continuation", runId: continuedRunId }]), [
        "Repair A continuation",
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "revalidates memory after async disk checks on the healthy path so a drop below the hard floor blocks repair admission",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const memory = yield* Ref.make<MemoryShortage | null>(null);
      const hardFloorShortage: MemoryShortage = {
        kind: "available",
        totalBytes: 32 * GIB,
        availableBytes: 256 * 1024 ** 2,
        reserveBytes: 4 * GIB,
      };
      const repairGate = yield* MemoryAdmission.makeRepairStartGate;
      const queue = yield* MemoryAdmissionQueue.make.pipe(
        Effect.provideService(
          MemoryAdmission.MemoryAdmission,
          MemoryAdmission.MemoryAdmission.of({
            shortage: Ref.get(memory),
            shortageOn: () => Ref.get(memory),
            largestHolder: Effect.succeed(null),
            ...repairGate,
          }),
        ),
        Effect.provide(
          RepoConcurrencyAdmission.layerTest({
            checkDisk: () => Ref.set(memory, hardFloorShortage).pipe(Effect.as(undefined)),
          }),
        ),
      );

      const parent = yield* startThread("healthy-drop-parent");
      const parentRun = (yield* orchestrator.getThreadProjection(parent.threadId)).runs[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate-repair:healthy-drop"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parentRun.rootNodeId!,
        task: "Repair whose disk check sees memory drop to 256 MiB.",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        workspaceStrategy: { type: "worktree", baseRef: "main" },
        waitForMemory: true,
        capExemption: "incident",
        ...fromAgent,
      });
      const repairThreadId = (yield* orchestrator.getThreadProjection(
        parent.threadId,
      )).subagents.find(
        (candidate) => candidate.prompt === "Repair whose disk check sees memory drop to 256 MiB.",
      )!.childThreadId!;
      const repairRun = {
        name: "Repair whose disk check sees memory drop to 256 MiB.",
        threadId: repairThreadId,
        runId: (yield* orchestrator.getThreadProjection(repairThreadId)).runs[0]!.id,
      };

      yield* queue.queueChanged;
      assert.deepEqual(yield* started([repairRun], "workspace.prepare"), []);
      assert.isFalse(yield* repairGate.isRepairBusy);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { placement: "on the first page", ordinaryWaiters: 179, onFirstPage: true },
  { placement: "past the first page", ordinaryWaiters: 205, onFirstPage: false },
] as const)(
  "admits the 21st disk-held repair $placement when only its disk recovers",
  ({ ordinaryWaiters, onFirstPage }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const memory = yield* Ref.make<MemoryShortage | null>(short);
      const projectStillFull = ProjectId.make("project:overflow-still-full");
      const projectRecovered = ProjectId.make("project:overflow-recovered");
      const fullProjects = new Set<ProjectId>([projectStillFull, projectRecovered]);
      const repairGate = yield* MemoryAdmission.makeRepairStartGate;
      const queue = yield* MemoryAdmissionQueue.make.pipe(
        Effect.provideService(
          MemoryAdmission.MemoryAdmission,
          MemoryAdmission.MemoryAdmission.of({
            shortage: Ref.get(memory),
            shortageOn: () => Ref.get(memory),
            largestHolder: Effect.succeed(null),
            ...repairGate,
          }),
        ),
        Effect.provide(
          RepoConcurrencyAdmission.layerTest({
            checkDisk: (input) =>
              fullProjects.has(input.projectId) ? refuseNewWorktree(input) : Effect.undefined,
          }),
        ),
      );

      const parent = yield* startThread("overflow-disk-parent");
      const templateOrdinary = yield* delegateWhileShort(parent, "Ordinary overflow template.");
      const templateProjection = yield* orchestrator.getThreadProjection(templateOrdinary.threadId);
      const templateRun = templateProjection.runs[0]!;
      const baseMs = DateTime.toEpochMillis(yield* DateTime.now);
      for (let i = 1; i < ordinaryWaiters; i++) {
        const waitingSince = DateTime.makeUnsafe(baseMs + (i + 1) * 10);
        const runId = RunId.make(`run:overflow-disk-ordinary-${i}`);
        const threadId = ThreadId.make(`thread:overflow-disk-ordinary-${i}`);
        yield* projections.apply({
          id: EventId.make(`event:overflow-disk:thread:${i}`),
          type: "thread.created",
          threadId,
          occurredAt: waitingSince,
          payload: {
            ...templateProjection.thread,
            id: threadId,
            title: `Ordinary overflow ${i}`,
            createdAt: waitingSince,
            updatedAt: waitingSince,
          },
        });
        yield* projections.apply({
          id: EventId.make(`event:overflow-disk:run:${i}`),
          type: "run.created",
          threadId,
          runId,
          occurredAt: waitingSince,
          payload: {
            ...templateRun,
            id: runId,
            threadId,
            rootNodeId: NodeId.make(`node:${runId}`),
            userMessageId: MessageId.make(`msg:${runId}`),
            requestedAt: waitingSince,
            memoryAdmission: { waitingSince },
          },
        });
      }

      yield* TestClock.adjust("5 seconds");
      const parentRun = (yield* orchestrator.getThreadProjection(parent.threadId)).runs[0]!;
      const delegateOverflowRepair = (task: string, projectId: ProjectId) =>
        Effect.gen(function* () {
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make(`delegate-overflow:${task}`),
            parentThreadId: parent.threadId,
            parentRunId: parent.runId,
            parentNodeId: parentRun.rootNodeId!,
            projectId,
            task,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            workspaceStrategy: { type: "worktree", baseRef: "main" },
            waitForMemory: true,
            capExemption: "broken_main",
            ...fromAgent,
          });
          const threadId = (yield* orchestrator.getThreadProjection(
            parent.threadId,
          )).subagents.find((candidate) => candidate.prompt === task)!.childThreadId!;
          return {
            name: task,
            threadId,
            runId: (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id,
          };
        });

      const blockedRepairs = yield* Effect.forEach(
        Array.from({ length: 20 }, (_, i) => `Overflow repair still full ${i}`),
        (task) => delegateOverflowRepair(task, projectStillFull),
      );
      yield* TestClock.adjust("1 second");
      const recoveredRepair = yield* delegateOverflowRepair(
        "Overflow repair recovered",
        projectRecovered,
      );

      // Marking the first batch moves it behind the last repair during this sweep.
      yield* queue.queueChanged;
      const repairs = [...blockedRepairs, recoveredRepair];
      assert.deepEqual(yield* started(repairs, "workspace.prepare"), []);
      for (const repair of repairs) {
        const run = yield* projections.getRun(repair.threadId, repair.runId);
        assert.isTrue(run?.memoryAdmission?.diskFull, repair.name);
      }

      // With every disk hold recorded, the last repair is on the second page again.
      const first = yield* projections.getMemoryAdmissionQueue();
      assert.equal(
        first.waiting.some((run) => run.id === recoveredRepair.runId),
        onFirstPage,
      );
      assert.lengthOf(first.repairCandidates, 20);
      assert.isFalse(first.repairCandidates.some((repair) => repair.id === recoveredRepair.runId));
      fullProjects.delete(projectRecovered);
      yield* queue.queueChanged;
      assert.deepEqual(yield* started(repairs, "workspace.prepare"), [recoveredRepair.name]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "clears cached shortage on live healthy recovery and honors server-only capExemption without repoCapBypass",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const memory = yield* Ref.make<MemoryShortage | null>(short);
      const repairGate = yield* MemoryAdmission.makeRepairStartGate;
      const queue = yield* MemoryAdmissionQueue.make.pipe(
        Effect.provideService(
          MemoryAdmission.MemoryAdmission,
          MemoryAdmission.MemoryAdmission.of({
            shortage: Ref.get(memory),
            shortageOn: () => Ref.get(memory),
            largestHolder: Effect.succeed(null),
            ...repairGate,
          }),
        ),
      );

      const parent = yield* startThread("cache-recovery-parent");
      const parentRun = (yield* orchestrator.getThreadProjection(parent.threadId)).runs[0]!;
      const ordinary1 = yield* delegateWhileShort(parent, "Ordinary waiter 1.");
      yield* TestClock.adjust("1 second");
      // Production MCP no-slot delegate shape: capExemption: "incident", repoCapBypass omitted.
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate-no-slot-incident"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parentRun.rootNodeId!,
        task: "Passive incident delegate without repoCapBypass.",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        waitForMemory: true,
        capExemption: "incident",
        ...fromAgent,
      });
      const repairThreadId = (yield* orchestrator.getThreadProjection(
        parent.threadId,
      )).subagents.find(
        (candidate) => candidate.prompt === "Passive incident delegate without repoCapBypass.",
      )!.childThreadId!;
      const repair = {
        name: "Passive incident delegate without repoCapBypass.",
        threadId: repairThreadId,
        runId: (yield* orchestrator.getThreadProjection(repairThreadId)).runs[0]!.id,
      };
      assert.isTrue(
        (yield* orchestrator.getThreadProjection(repairThreadId)).runs[0]?.memoryAdmission?.repair,
      );

      // Cache shortage while an active prior repair holds the repair slot.
      const priorActive = yield* Ref.make(true);
      const priorClaim = yield* repairGate.claimRepairStart({
        isStillActive: () => Ref.get(priorActive),
      });
      yield* priorClaim.bind("thread:prior-active");
      yield* queue.queueChanged;
      assert.deepEqual(yield* started([ordinary1, repair]), []);

      // 1s later (inside 15s recheck window): prior repair ends AND live memory recovers to healthy.
      // Live repair check admits repair and clears the cached shortage.
      yield* TestClock.adjust("1 second");
      yield* Ref.set(priorActive, false);
      yield* Ref.set(memory, null);
      yield* queue.queueChanged;
      assert.deepEqual(yield* started([ordinary1, repair]), [repair.name]);

      // Repair reaches provider and a second ordinary waiter joins STILL inside the 15s window:
      // cached shortage must be gone, so ordinary1 starts and ordinary2 receives no wait notice.
      yield* reachProvider(repair.threadId, repair.runId);
      const ordinary2 = yield* delegateWhileShort(parent, "Ordinary waiter 2.");
      yield* TestClock.adjust("1 second");
      yield* queue.queueChanged;
      assert.deepEqual(yield* started([ordinary1, repair, ordinary2]), [
        ordinary1.name,
        repair.name,
      ]);
      const ordinary2Notices = (yield* orchestrator.getThreadProjection(
        ordinary2.threadId,
      )).turnItems.filter(
        (item) => item.type === "system_notice" && item.title === "Waiting for memory",
      );
      assert.equal(ordinary2Notices.length, 0);
    }).pipe(Effect.provide(layerTest)),
);
