import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import {
  type OrchestrationV2ReviewAssignment,
  ReviewAssignmentHandle,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as UpdateDrain from "../cloud/updateDrain.ts";
import { withIsolatedMachineChecks } from "../peer/MachinePlacement.testkit.ts";
import * as RepoConcurrencyAdmission from "../peer/RepoConcurrencyAdmission.ts";
import * as RepoWorktreeCapacity from "../peer/RepoWorktreeCapacity.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as RepoCapWakeQueue from "./RepoCapWakeQueue.ts";
import { supersededRun } from "./RestartBackgroundNote.ts";
import { isActiveRun } from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const otherInstanceId = ProviderInstanceId.make("codex-other");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const otherModelSelection = { instanceId: otherInstanceId, model: "gpt-5.4" };
const projectId = ProjectId.make("project:result-wake");
const makeAdapter = (id: ProviderInstanceId) =>
  ({
    instanceId: id,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process is needed to admit a result"),
  }) as ProviderAdapter.ProviderAdapterV2["Service"];
const adapter = makeAdapter(instanceId);
const otherAdapter = makeAdapter(otherInstanceId);

const repository: RepositoryIdentity = {
  canonicalKey: "github.com/gigazoro/codeship",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/gigazoro/codeship.git",
  },
};
const project: Project = {
  id: projectId,
  title: "Result wakes",
  workspaceRoot: "/workspace/result-wakes",
  repositoryIdentity: repository,
  faviconPath: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  projectIcon: null,
  scripts: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-12-20T00:00:00Z",
  updatedAt: "2026-12-20T00:00:00Z",
  deletedAt: null,
};

/** What a test changes about its machine while it runs. */
interface Machine {
  memoryIsShort?: boolean;
  diskIsFull?: boolean;
  /** How often anything on it has read the results in line. */
  resultReads?: number;
  /** Runs once, right after the first such read. */
  afterResultsRead?: Effect.Effect<void>;
  /** Runs once, after this chat's line was read and right before it asks for a seat. */
  beforeJudging?: { readonly threadId: ThreadId; readonly run: Effect.Effect<void> };
  /** Disable the automatic continuation worker to observe claims before wake-run creation. */
  runContinuationWorker?: boolean;
  /** Fail `countThreadsWithHeldResults` to verify fail-closed ordering. */
  failHeldResultsRead?: boolean;
  /** Reuse a shared database layer to verify persisted order across server restarts. */
  databaseLayer?: Layer.Layer<SqlClient.SqlClient>;
}

/** The store, the result worker, the wake queue and the seat count of one machine, all real. */
const layerMachine = (seats: number, machine: Machine = {}) => {
  const layerDatabase = machine.databaseLayer ?? SqlitePersistence.layerMemory;
  const layerProjections = Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.map(ProjectionStore.ProjectionStoreV2, (store) => ({
      ...store,
      getHeldResultRuns: (options) => {
        machine.resultReads = (machine.resultReads ?? 0) + 1;
        const { afterResultsRead = Effect.void } = machine;
        delete machine.afterResultsRead;
        return store.getHeldResultRuns(options).pipe(Effect.tap(() => afterResultsRead));
      },
      countThreadsWithHeldResults: (options) =>
        machine.failHeldResultsRead === true
          ? Effect.fail(
              new ProjectionStore.ProjectionStoreSetupError({ cause: "injected read error" }),
            )
          : store.countThreadsWithHeldResults(options),
      getMessagesById: (threadId, messageIds) => {
        const { beforeJudging } = machine;
        const messages = store.getMessagesById(threadId, messageIds);
        if (beforeJudging?.threadId !== threadId) return messages;
        delete machine.beforeJudging;
        return messages.pipe(Effect.tap(() => beforeJudging.run));
      },
    })),
  ).pipe(Layer.provide(ProjectionStore.layer), Layer.provide(layerDatabase));
  const layerAdmission = RepoConcurrencyAdmission.layerLive().pipe(
    Layer.provide(
      Layer.mergeAll(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              T3CODE_IMPLEMENTATION_ADMISSION: "enforce",
              T3CODE_MACHINE_IMPLEMENTATION_SLOTS: String(seats),
            },
          }),
        ),
        Layer.succeed(HostProcess.Platform, "linux" as NodeJS.Platform),
        Layer.mock(MemoryAdmission.MemoryAdmission)({
          shortage: Effect.sync(() =>
            machine.memoryIsShort === true
              ? { kind: "available", totalBytes: 32, availableBytes: 1, reserveBytes: 2 }
              : null,
          ),
        }),
        Layer.succeed(HostResources.WorkspaceStatFs, async () => ({
          blocks: 2 ** 31,
          bsize: 1,
          bavail: machine.diskIsFull === true ? 1 : 2 ** 30,
        })),
        Layer.mock(ProjectService.ProjectService)({
          getWithRepositoryIdentity: () => Effect.succeedSome(project),
        }),
        Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
          readRepositoryIdentity: () => Effect.succeed(repository),
        }),
        // Every chat keeps the changes it has not landed, so each holds a repository slot.
        Layer.succeed(RepoWorktreeCapacity.RepoWorktreeCapacity, {
          read: () => Effect.succeed(RepoWorktreeCapacity.UNMERGED),
        }),
        layerProjections,
      ),
    ),
  );
  return Layer.mergeAll(
    layerDatabase,
    ProviderContinuationRequests.layer,
    ProviderReplayHarness.layerWithRegistry(
      { name: "result-wake-admission" },
      ProviderAdapterRegistry.layerFromAdapters([adapter, otherAdapter]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        runContinuationWorker: machine.runContinuationWorker ?? true,
      },
    ),
    layerProjections,
  ).pipe(Layer.provideMerge(layerAdmission), Layer.provideMerge(UpdateDrain.layer));
};

const send = Effect.fn("test.resultWake.send")(function* (
  threadId: ThreadId,
  name: string,
  sender: "person" | "person queued" | "agent at a full machine" | "agent queued" | "server wake",
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`command:send:${name}`),
    threadId,
    messageId: MessageId.make(`message:${name}`),
    text: `Work on ${name}`,
    attachments: [],
    dispatchMode:
      sender === "person" || sender === "agent at a full machine"
        ? { type: "start_immediately" }
        : { type: "queue_after_active" },
    modelSelection,
    ...(sender === "person" || sender === "person queued"
      ? { createdBy: "user", creationSource: "web" }
      : sender === "server wake"
        ? { createdBy: "agent", creationSource: "server" }
        : sender === "agent queued"
          ? { createdBy: "agent", creationSource: "mcp" }
          : { createdBy: "agent", creationSource: "mcp", holdForRepoCap: true }),
  });
});

const runOf = Effect.fn("test.resultWake.runOf")(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
});

interface ChatShape {
  readonly tags?: ReadonlyArray<string>;
  readonly interactionMode?: "default" | "plan";
  readonly reviewAssignment?: OrchestrationV2ReviewAssignment;
}

const createChat = Effect.fn("test.resultWake.createChat")(function* (
  name: string,
  shape?: ReadonlyArray<string> | ChatShape,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make(`thread:${name}`);
  const options: ChatShape =
    shape === undefined ? {} : Symbol.iterator in shape ? { tags: shape } : shape;
  yield* orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:create:${name}`),
    threadId,
    projectId,
    title: name,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: options.interactionMode ?? "default",
    branch: name,
    worktreePath: `/worktrees/${name}`,
    ...(options.tags === undefined ? {} : { tags: options.tags }),
  });
  if (options.reviewAssignment !== undefined) {
    const sink = yield* EventSink.EventSinkV2;
    const { thread } = yield* orchestrator.getThreadProjection(threadId);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:review-assignment:${name}`),
          type: "thread.metadata-updated",
          threadId,
          occurredAt: yield* DateTime.now,
          payload: { ...thread, reviewAssignment: options.reviewAssignment },
        },
      ],
    });
  }
  return threadId;
});

/** A chat whose turn runs, as a person starts it. */
const runningChat = Effect.fn("test.resultWake.runningChat")(function* (
  name: string,
  shape?: ReadonlyArray<string> | ChatShape,
) {
  const threadId = yield* createChat(name, shape);
  yield* send(threadId, name, "person");
  return threadId;
});

/** Ends the turn the chat runs; `waiting` is a turn whose checkpoint is still being captured. */
const endTurn = Effect.fn("test.resultWake.endTurn")(function* (
  threadId: ThreadId,
  status: "completed" | "waiting" = "completed",
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(isActiveRun)!;
  yield* sink.write({
    events: [
      {
        id: EventId.make(`event:${status}:${run.id}`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          ...run,
          status,
          startedAt: now,
          completedAt: status === "completed" ? now : null,
        },
      },
    ],
  });
});

/** Runs the chat's first turn again, as a restart continues it. */
const continueTurn = Effect.fn("test.resultWake.continueTurn")(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const { runs } = yield* orchestrator.getThreadProjection(threadId);
  const id = RunId.make(`${runs[0]!.id}:continued`);
  yield* sink.write({
    events: [
      {
        id: EventId.make(`event:${id}`),
        type: "run.created",
        threadId,
        runId: id,
        occurredAt: yield* DateTime.now,
        payload: {
          ...runs[0]!,
          id,
          ordinal: runs.length + 1,
          status: "running",
          completedAt: null,
        },
      },
    ],
  });
});

/** Starts a command from the chat's running turn. */
const startCommand = Effect.fn("test.resultWake.startCommand")(function* (
  threadId: ThreadId,
  name: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const run = yield* runOf(threadId);
  yield* orchestrator.dispatch({
    type: "delegated_task.command.request",
    commandId: CommandId.make(`command:run:${name}`),
    parentThreadId: threadId,
    parentRunId: run.id,
    parentNodeId: run.rootNodeId!,
    title: "Checks",
    driver: ProviderDriverKind.make("command"),
    providerInstanceId: instanceId,
    command: {
      command: "vp run check:changed",
      cwd: `/worktrees/${name}`,
      logPath: `/logs/${name}/output.log`,
      timeoutMinutes: 60,
    },
  });
});

/** A chat whose turn started a command and ended: only the command is left to wait for. */
const chatWaitingForCommand = Effect.fn("test.resultWake.chatWaitingForCommand")(function* (
  name: string,
  shape?: ReadonlyArray<string> | ChatShape,
) {
  const threadId = yield* runningChat(name, shape);
  yield* startCommand(threadId, name);
  yield* endTurn(threadId);
  return threadId;
});

/** Ends the chat's command and waits until its result has reached the chat. */
const endCommand = Effect.fn("test.resultWake.endCommand")(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const task = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
    ({ status }) => status !== "completed",
  )!;
  const afterSequence = yield* sink.latestSequence();
  yield* orchestrator.dispatch({
    type: "delegated_task.command.complete",
    commandId: CommandId.make(`command:end:${task.id}`),
    parentThreadId: threadId,
    taskId: task.id,
    status: "completed",
    result: "exit code 0",
  });
  yield* sink.stream({ afterSequence, threadId, eventType: "message.updated" }).pipe(
    Stream.filter(
      ({ event }) =>
        event.type === "message.updated" && event.payload.delegatedCompletion !== undefined,
    ),
    Stream.take(1),
    Stream.runDrain,
  );
});

/** Offers a result the provider delivers as text, and waits until the chat has it. */
const offerProviderResult = Effect.fn("test.resultWake.offerProviderResult")(function* (
  threadId: ThreadId,
) {
  const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const sink = yield* EventSink.EventSinkV2;
  const { providerThreadId } = yield* runOf(threadId);
  const afterSequence = yield* sink.latestSequence();
  yield* requests.offer({
    threadId,
    providerThreadId: providerThreadId!,
    driver,
    detail: "Background command completed (exit code 0)",
    delivery: "message_text",
  });
  yield* sink
    .stream({ afterSequence, threadId, eventType: "run.created" })
    .pipe(Stream.take(1), Stream.runDrain);
});

/** Sets whether a person picked the chat's held result to start next. */
const pickResult = Effect.fn("test.resultWake.pickResult")(function* (
  threadId: ThreadId,
  isPicked: boolean,
) {
  const sink = yield* EventSink.EventSinkV2;
  const { repoCapStartedByPerson: _, ...run } = yield* runOf(threadId);
  yield* sink.write({
    events: [
      {
        id: EventId.make(`event:pick:${run.id}:${isPicked}`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: yield* DateTime.now,
        payload: { ...run, ...(isPicked ? { repoCapStartedByPerson: true } : {}) },
      },
    ],
  });
});

const running = Effect.fn("test.resultWake.running")(function* (threads: ReadonlyArray<ThreadId>) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* Effect.filter(threads, (threadId) =>
    orchestrator
      .getThreadProjection(threadId)
      .pipe(Effect.map(({ runs }) => runs.some(isActiveRun))),
  );
});

/** The chats whose turns started after this event, in the order they started. */
const startedSince = Effect.fn("test.resultWake.startedSince")(function* (afterSequence: number) {
  const sink = yield* EventSink.EventSinkV2;
  const latest = yield* sink.latestSequence();
  if (latest === afterSequence) return [];
  const events = yield* sink.stream({ afterSequence }).pipe(
    Stream.takeUntil(({ sequence }) => sequence >= latest),
    Stream.runCollect,
  );
  const startedRuns = events.flatMap(({ event }) =>
    (event.type === "run.created" || event.type === "run.updated") && isActiveRun(event.payload)
      ? [event.payload]
      : [],
  );
  return [...new Map(startedRuns.map((run) => [run.id, run.threadId])).values()];
});

it.effect(
  "nine chats that only wait for a command leave nine seats, and their results start in arrival order within the limit",
  () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const waiting = yield* Effect.forEach(
        Array.from({ length: 9 }, (_, index) => `waiting-${index}`),
        (name) => chatWaitingForCommand(name),
      );
      const free = yield* admission.check({ projectId, requestedCount: 9 });
      assert.isTrue(free.allowed);
      assert.equal(free.activeCount, 0);

      // Other work takes six of those seats before the commands end.
      const others = yield* Effect.forEach(
        Array.from({ length: 6 }, (_, index) => `other-${index}`),
        (name) => runningChat(name),
      );
      const arrival = [4, 0, 7, 2, 8, 1, 5, 3, 6].map((index) => waiting[index]!);
      yield* Effect.forEach(arrival, endCommand);
      const everyChat = [...others, ...arrival];
      assert.deepEqual(yield* running(everyChat), others);
      const beforeStarts = yield* (yield* EventSink.EventSinkV2).latestSequence();

      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      assert.deepEqual(yield* running(everyChat), [...others, ...arrival.slice(0, 3)]);
      const started = [];
      for (const [index, other] of others.entries()) {
        yield* endTurn(other);
        yield* queue.queueChanged;
        started.push(yield* running(everyChat));
        assert.deepEqual(started.at(-1), [
          ...others.slice(index + 1),
          ...arrival.slice(0, 4 + index),
        ]);
      }
      assert.deepEqual(
        started.map((chats) => chats.length),
        Array.from({ length: 6 }, () => 9),
      );
      const startOrder = (yield* startedSince(beforeStarts)).filter((chat) =>
        arrival.includes(chat),
      );
      assert.deepEqual(startOrder, arrival);
      assert.isFalse(yield* queue.isWaiting);
    }).pipe(Effect.provide(layerMachine(9)), withIsolatedMachineChecks),
);

it.effect(
  "a result that arrives while the sends are judged waits behind the ones before it",
  () => {
    const machine: Machine = {};
    return Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const context = yield* Effect.context<Orchestrator.OrchestratorV2 | EventSink.EventSinkV2>();
      const first = yield* chatWaitingForCommand("first");
      const second = yield* chatWaitingForCommand("second");
      yield* send(second, "second-send", "agent at a full machine");
      const beforeStarts = yield* sink.latestSequence();
      machine.afterResultsRead = Effect.forEach([first, second], endCommand, {
        discard: true,
      }).pipe(Effect.provideContext(context), Effect.orDie);

      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      yield* queue.queueChanged;
      assert.deepEqual(yield* running([first, second]), [first]);
      yield* endTurn(first);
      yield* queue.queueChanged;
      assert.deepEqual(yield* startedSince(beforeStarts), [first, second]);
    }).pipe(Effect.provide(layerMachine(1, machine)), withIsolatedMachineChecks);
  },
);

it.effect.each([
  ["was refused", false],
  ["was refused, although a person had picked it before", true],
] as const)("a later result takes no seat that freed after an older one %s", ([, wasPicked]) => {
  const machine: Machine = {};
  return Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const context = yield* Effect.context<Orchestrator.OrchestratorV2 | EventSink.EventSinkV2>();
    const older = yield* chatWaitingForCommand("older");
    const later = yield* chatWaitingForCommand("later");
    const busy = [yield* runningChat("busy-1"), yield* runningChat("busy-2")];
    yield* endCommand(older);
    yield* endCommand(later);
    const queue = yield* RepoCapWakeQueue.make;
    if (wasPicked) {
      yield* pickResult(older, true);
      yield* queue.queueChanged;
      yield* pickResult(older, false);
    }
    const beforeStarts = yield* sink.latestSequence();
    machine.beforeJudging = {
      threadId: later,
      run: Effect.forEach(busy, (chat) => endTurn(chat), { discard: true }).pipe(
        Effect.provideContext(context),
        Effect.orDie,
      ),
    };

    yield* queue.queueChanged;
    yield* queue.queueChanged;
    assert.deepEqual(yield* startedSince(beforeStarts), [older, later]);
  }).pipe(Effect.provide(layerMachine(2, machine)), withIsolatedMachineChecks);
});

it.effect.each([
  ["when the line was read", false],
  ["from then until the later one was judged", true],
] as const)("a later result waits for an older one whose chat worked %s", ([, startsAfterRead]) => {
  const machine: Machine = {};
  return Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const context = yield* Effect.context<Orchestrator.OrchestratorV2 | EventSink.EventSinkV2>();
    const older = yield* chatWaitingForCommand("older");
    const later = yield* chatWaitingForCommand("later");
    yield* endCommand(older);
    yield* endCommand(later);
    const work = continueTurn(older).pipe(Effect.provideContext(context), Effect.orDie);
    if (startsAfterRead) machine.afterResultsRead = work;
    else yield* work;
    machine.beforeJudging = {
      threadId: later,
      run: endTurn(older).pipe(Effect.provideContext(context), Effect.orDie),
    };

    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;
    const beforeStarts = yield* sink.latestSequence();
    yield* queue.queueChanged;
    assert.deepEqual(yield* running([older, later]), [older]);
    yield* endTurn(older);
    yield* queue.queueChanged;
    assert.deepEqual(yield* startedSince(beforeStarts), [older, later]);
  }).pipe(Effect.provide(layerMachine(1, machine)), withIsolatedMachineChecks);
});

it.effect("a result that arrives while its chat's held message is judged starts before it", () => {
  const machine: Machine = {};
  return Effect.gen(function* () {
    const context = yield* Effect.context<Orchestrator.OrchestratorV2 | EventSink.EventSinkV2>();
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const chat = yield* chatWaitingForCommand("chat");
    yield* send(chat, "chat-send", "agent at a full machine");
    machine.beforeJudging = {
      threadId: chat,
      run: endCommand(chat).pipe(Effect.provideContext(context), Effect.orDie),
    };

    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;
    yield* queue.queueChanged;
    const { runs } = yield* orchestrator.getThreadProjection(chat);
    assert.deepEqual(
      runs.filter(isActiveRun).map((run) => run.deliversResult),
      [true],
    );
  }).pipe(Effect.provide(layerMachine(1, machine)), withIsolatedMachineChecks);
});

it.effect("a result takes the next seat ahead of an older held send and of new work", () =>
  Effect.gen(function* () {
    const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
    const waiting = yield* chatWaitingForCommand("result");
    const busy = yield* runningChat("busy");
    const olderSend = yield* createChat("older-send");
    yield* send(olderSend, "older-send", "agent at a full machine");
    yield* TestClock.adjust("1 millis");
    yield* endCommand(waiting);
    assert.deepEqual(yield* running([busy, olderSend, waiting]), [busy]);

    yield* endTurn(busy);
    const newWork = yield* admission.check({ projectId });
    assert.isFalse(newWork.allowed);
    assert.equal(newWork.gateFailure, "machine_full");
    assert.equal(newWork.resultsAhead, 1);
    assert.include(
      RepoConcurrencyAdmission.formatRepoConcurrencyFailure(newWork).message,
      "1 more held for command and delegate results that came first",
    );

    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;
    assert.deepEqual(yield* running([busy, olderSend, waiting]), [waiting]);
    yield* endTurn(waiting);
    yield* queue.queueChanged;
    assert.deepEqual(yield* running([busy, olderSend, waiting]), [olderSend]);
  }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect("a reviewing chat reads its command's result on a full machine", () =>
  Effect.gen(function* () {
    const reviewer = yield* chatWaitingForCommand("reviewer", ["review"]);
    const busy = yield* runningChat("busy");
    yield* endCommand(reviewer);
    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;
    assert.deepEqual(yield* running([busy, reviewer]), [busy, reviewer]);
  }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect("a reviewing chat reads an agent's message on short memory", () => {
  const machine: Machine = { memoryIsShort: true };
  return Effect.gen(function* () {
    const reviewer = yield* createChat("reviewer", ["review"]);
    const writer = yield* createChat("writer");
    yield* send(writer, "writer", "agent at a full machine");
    yield* send(reviewer, "reviewer", "agent at a full machine");
    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;
    assert.deepEqual(yield* running([writer, reviewer]), [reviewer]);
  }).pipe(Effect.provide(layerMachine(2, machine)), withIsolatedMachineChecks);
});

it.effect("a chat's own turn passes its seat to the oldest result, not to the chat's own", () =>
  Effect.gen(function* () {
    const older = yield* chatWaitingForCommand("older");
    const newer = yield* chatWaitingForCommand("newer");
    yield* send(newer, "newer-person", "person");
    yield* endCommand(older);
    yield* endCommand(newer);
    const queue = yield* RepoCapWakeQueue.make;
    yield* endTurn(newer);
    yield* queue.queueChanged;
    assert.deepEqual(yield* running([older, newer]), [older]);
  }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

/** What can put off a result, or end what put it off, while other work has the only seat. */
const putOffs = {
  "its chat's checkpoint is being captured": Effect.fnUntraced(function* (chat: ThreadId) {
    yield* startCommand(chat, "putoff");
    yield* endTurn(chat, "waiting");
    yield* endCommand(chat);
    const busy = yield* runningChat("busy");
    yield* endTurn(chat);
    return busy;
  }),
  "an update holds new starts": Effect.fnUntraced(function* (chat: ThreadId) {
    yield* startCommand(chat, "putoff");
    yield* UpdateDrain.whileDraining(
      endCommand(chat).pipe(Effect.andThen(endTurn(chat))),
      "automatic",
    );
    return yield* runningChat("busy");
  }),
  "a person's turn runs in its chat": Effect.fnUntraced(function* (chat: ThreadId) {
    yield* startCommand(chat, "putoff");
    yield* endTurn(chat);
    yield* TestClock.adjust("1 millis");
    yield* send(chat, "putoff-person", "person");
    yield* endCommand(chat);
    const busy = yield* runningChat("busy");
    yield* endTurn(chat);
    return busy;
  }),
  "the provider delivers it as text": Effect.fnUntraced(function* (chat: ThreadId) {
    yield* endTurn(chat);
    const busy = yield* runningChat("busy");
    yield* offerProviderResult(chat);
    return busy;
  }),
};

it.effect.each(Object.entries(putOffs))("a result still waits for a seat when %s", ([, putOff]) =>
  Effect.gen(function* () {
    const chat = yield* runningChat("putoff");
    const busy = yield* putOff(chat);
    // The end of a turn or an update starts what waits in its chat. This does so before it returns.
    yield* (yield* Orchestrator.OrchestratorV2).resumeQueuedRuns;
    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;
    assert.deepEqual(yield* running([busy, chat]), [busy]);

    yield* endTurn(busy);
    yield* queue.queueChanged;
    assert.deepEqual(yield* running([busy, chat]), [chat]);
  }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect("a result behind more results than one page holds still needs only a seat", () => {
  const machine: Machine = {};
  return Effect.gen(function* () {
    const many = yield* chatWaitingForCommand("many");
    const last = yield* chatWaitingForCommand("last");
    const busy = [yield* runningChat("busy-1"), yield* runningChat("busy-2")];
    yield* endCommand(many);
    const sink = yield* EventSink.EventSinkV2;
    const result = yield* runOf(many);
    // Written as copies in one commit: delivering a page of them takes most of a minute.
    yield* sink.write({
      events: Array.from({ length: ProjectionStore.REPO_CAP_HELD_RUNS_LIMIT }, (_, index) => {
        const id = RunId.make(`${result.id}:copy:${index}`);
        return {
          id: EventId.make(`event:${id}`),
          type: "run.created" as const,
          threadId: many,
          runId: id,
          occurredAt: result.requestedAt,
          payload: { ...result, id, ordinal: result.ordinal + index + 1 },
        };
      }),
    });
    yield* TestClock.adjust("1 millis");
    yield* endCommand(last);
    yield* Effect.forEach(busy, (chat) => endTurn(chat));
    machine.memoryIsShort = true;
    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;
    assert.deepEqual(yield* running([many, last]), [many, last]);
  }).pipe(Effect.provide(layerMachine(2, machine)), withIsolatedMachineChecks);
});

it.effect("a full machine reads the waiting results once, however many wait", () => {
  const machine: Machine = {};
  return Effect.gen(function* () {
    const busy = yield* runningChat("busy");
    yield* Effect.forEach(
      Array.from({ length: 5 }, (_, index) => `waiting-${index}`),
      (name) => chatWaitingForCommand(name).pipe(Effect.flatMap(endCommand)),
    );
    const queue = yield* RepoCapWakeQueue.make;
    machine.resultReads = 0;
    yield* queue.queueChanged;
    assert.deepEqual([yield* running([busy]), machine.resultReads], [[busy], 1]);
  }).pipe(Effect.provide(layerMachine(1, machine)), withIsolatedMachineChecks);
});

it.effect("a chat starts once for the results of two commands that ended while it was held", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const waiting = yield* runningChat("two-commands");
    yield* startCommand(waiting, "two-commands-1");
    yield* startCommand(waiting, "two-commands-2");
    yield* endTurn(waiting);
    const busy = yield* runningChat("busy");
    yield* endCommand(waiting);
    yield* endCommand(waiting);
    assert.deepEqual(
      (yield* projections.getHeldResultRuns()).map((run) => run.threadId),
      [waiting],
    );

    yield* endTurn(busy);
    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;
    assert.deepEqual(yield* running([busy, waiting]), [waiting]);
    assert.deepEqual(yield* projections.getHeldResultRuns(), []);
    const { messages, subagents } = yield* orchestrator.getThreadProjection(waiting);
    assert.sameMembers(
      messages.flatMap((message) => message.delegatedCompletion?.taskIds ?? []),
      subagents.map((task) => task.id),
    );
  }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect("a result a person starts themselves leaves the free seat to the work behind it", () =>
  Effect.gen(function* () {
    const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
    const claimed = yield* chatWaitingForCommand("claimed");
    const next = yield* chatWaitingForCommand("next");
    const busy = yield* runningChat("busy");
    yield* endCommand(claimed);
    yield* endCommand(next);
    yield* pickResult(claimed, true);
    yield* endTurn(busy);

    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;
    const chats = [claimed, next, busy];
    assert.deepEqual(yield* running(chats), [next]);
    yield* endTurn(next);
    yield* queue.queueChanged;
    assert.deepEqual(yield* running(chats), []);
    assert.isTrue((yield* admission.check({ projectId })).allowed);

    yield* pickResult(claimed, false);
    yield* queue.queueChanged;
    assert.deepEqual(yield* running(chats), [claimed]);
  }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect.each([
  ["short memory", "memoryIsShort"],
  ["a full disk", "diskIsFull"],
] as const)("%s holds an agent's send until it clears, but not a result", ([, shortage]) => {
  const machine: Machine = {};
  return Effect.gen(function* () {
    const waiting = yield* chatWaitingForCommand("result");
    const sentTo = yield* createChat("sent-to");
    yield* send(sentTo, "sent-to", "agent at a full machine");
    machine[shortage] = true;
    yield* endCommand(waiting);
    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;
    assert.deepEqual(yield* running([waiting, sentTo]), [waiting]);
    assert.isTrue(yield* queue.isWaiting);

    machine[shortage] = false;
    yield* TestClock.adjust("30 seconds");
    yield* queue.queueChanged;
    assert.deepEqual(yield* running([waiting, sentTo]), [waiting, sentTo]);
  }).pipe(Effect.provide(layerMachine(2, machine)), withIsolatedMachineChecks);
});

it.effect(
  "non-person messages queued before, during, or while idle alongside a held result wait behind it for a seat",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const chat = yield* runningChat("same-chat");
      yield* startCommand(chat, "same-chat");
      // Queued before the result arrives (joinsRepoCapLine is false), then result, then server wake.
      yield* send(chat, "agent-before", "agent queued");
      yield* TestClock.adjust("1 millis");
      yield* endCommand(chat);
      yield* TestClock.adjust("1 millis");
      yield* send(chat, "server-during", "server wake");
      const busy = yield* runningChat("busy");
      yield* endTurn(chat);
      yield* orchestrator.resumeQueuedRuns;

      // Neither waiting non-person message starts without a seat or ahead of the result.
      assert.deepEqual(yield* running([busy, chat]), [busy]);
      // A server wake arriving once the chat is idle with the result held also waits behind it.
      yield* send(chat, "server-while-idle", "server wake");
      assert.deepEqual(yield* running([busy, chat]), [busy]);
      const queued = (yield* orchestrator.getThreadProjection(chat)).runs.filter(
        (run) => run.status === "queued",
      );
      assert.lengthOf(queued, 4);
      assert.isTrue(queued.every((run) => run.queueHeldByRepoCap === true));

      yield* endTurn(busy);
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      const active = (yield* orchestrator.getThreadProjection(chat)).runs.filter(isActiveRun);
      assert.deepEqual(
        active.map((run) => run.deliversResult),
        [true],
      );
    }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect("a person's message queued during a turn still starts ahead of a later result", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const chat = yield* runningChat("person-queued");
    yield* startCommand(chat, "person-queued");
    yield* send(chat, "from-person", "person queued");
    yield* TestClock.adjust("1 millis");
    yield* endCommand(chat);
    const busy = yield* runningChat("busy");
    yield* endTurn(chat);
    yield* orchestrator.resumeQueuedRuns;

    assert.deepEqual(yield* running([busy, chat]), [busy, chat]);
    const active = (yield* orchestrator.getThreadProjection(chat)).runs.filter(isActiveRun);
    assert.deepEqual(
      active.map((run) => run.deliversResult),
      [undefined],
    );
  }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect(
  "releasing restart, earlier-send, or MCP holds keeps sibling non-person messages behind a chat's result",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const busy = yield* runningChat("busy");

      // 1. Restart holds on [R, S] released by releaseUnattendedHolds after a continuation completes.
      const restartChat = yield* chatWaitingForCommand("restart-holds");
      yield* endCommand(restartChat);
      yield* send(restartChat, "restart-sibling", "agent at a full machine");
      const restartQueued = (yield* orchestrator.getThreadProjection(restartChat)).runs.filter(
        (run) => run.status === "queued",
      );
      yield* sink.write({
        events: restartQueued.map((run) => {
          const { queueHeldByRepoCap: _drop, ...rest } = run;
          return {
            id: EventId.make(`event:restart-hold:${run.id}`),
            type: "run.updated" as const,
            threadId: restartChat,
            runId: run.id,
            occurredAt: now,
            payload: { ...rest, queueHeld: true, queueHeldByRestart: true },
          };
        }),
      });
      yield* continueTurn(restartChat);
      yield* endTurn(restartChat);

      // 2. Held send queued BEFORE a result during a turn: releaseUnattendedHolds must keep both held.
      const beforeChat = yield* runningChat("held-before-result");
      yield* startCommand(beforeChat, "held-before-result");
      yield* send(beforeChat, "held-early", "agent at a full machine");
      const earlySend = yield* runOf(beforeChat);
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:cap-hold:${earlySend.id}`),
            type: "run.updated",
            threadId: beforeChat,
            runId: earlySend.id,
            occurredAt: now,
            payload: { ...earlySend, queueHeld: true, queueHeldByRepoCap: true },
          },
        ],
      });
      yield* TestClock.adjust("1 millis");
      yield* endCommand(beforeChat);
      yield* TestClock.adjust("1 millis");
      yield* endTurn(beforeChat);

      // 3. MCP queue.resume (respectRepoCapHold: true) on plain-held [R, S].
      const mcpChat = yield* chatWaitingForCommand("mcp-resume");
      yield* endCommand(mcpChat);
      yield* send(mcpChat, "mcp-sibling", "agent at a full machine");
      const mcpQueued = (yield* orchestrator.getThreadProjection(mcpChat)).runs.filter(
        (run) => run.status === "queued",
      );
      yield* sink.write({
        events: mcpQueued.map((run) => {
          const { queueHeldByRepoCap: _drop, ...rest } = run;
          return {
            id: EventId.make(`event:plain-hold:${run.id}`),
            type: "run.updated" as const,
            threadId: mcpChat,
            runId: run.id,
            occurredAt: now,
            payload: { ...rest, queueHeld: true },
          };
        }),
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("command:mcp-resume-holds"),
        threadId: mcpChat,
        respectRepoCapHold: true,
      });

      yield* orchestrator.resumeQueuedRuns;
      assert.deepEqual(yield* running([busy, restartChat, beforeChat, mcpChat]), [busy]);
      for (const chat of [restartChat, beforeChat, mcpChat]) {
        const queued = (yield* orchestrator.getThreadProjection(chat)).runs.filter(
          (run) => run.status === "queued",
        );
        assert.lengthOf(queued, 2);
        assert.isTrue(queued.every((run) => run.queueHeldByRepoCap === true));
      }
    }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect(
  "a held send never overtakes a queued result sitting on a plain hold on the same chat",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const chat = yield* chatWaitingForCommand("plain-result-held-send");
      yield* endCommand(chat);
      const resultRun = yield* runOf(chat);
      yield* send(chat, "send-with-cap-hold", "agent at a full machine");
      const { queueHeldByRepoCap: _drop, ...plainResult } = resultRun;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:plain-result:${resultRun.id}`),
            type: "run.updated",
            threadId: chat,
            runId: resultRun.id,
            occurredAt: yield* DateTime.now,
            payload: { ...plainResult, queueHeld: true },
          },
        ],
      });

      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      assert.deepEqual(yield* running([chat]), []);
    }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect(
  "passive threads and person-claimed starts do not reserve implementation seats for their held results",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const sql = yield* SqlClient.SqlClient;
      const passiveAndClaimed = [
        yield* chatWaitingForCommand("plan-mode", { interactionMode: "plan" }),
        yield* chatWaitingForCommand("review-assignment", {
          reviewAssignment: { handle: ReviewAssignmentHandle.make("review-1") },
        }),
        yield* chatWaitingForCommand("review-tag", { tags: ["review"] }),
        yield* chatWaitingForCommand("research-tag", { tags: [" Research "] }),
        yield* chatWaitingForCommand("delegate-tag", { tags: ["Delegate:General"] }),
        yield* chatWaitingForCommand("person-claimed"),
      ];
      yield* Effect.forEach(passiveAndClaimed, endCommand);
      yield* pickResult(passiveAndClaimed.at(-1)!, true);
      const impl = yield* chatWaitingForCommand("impl");
      yield* endCommand(impl);
      const implResult = yield* runOf(impl);

      // Every held result still wakes via getHeldResultRuns (including passive chats).
      assert.lengthOf(yield* projections.getHeldResultRuns(), 7);
      // None of the passive or person-claimed chats count ahead of impl or against new work.
      const statements: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (typeof query === "string") statements.push(query);
          };
          return span;
        },
      });
      const aheadOfImpl = yield* projections
        .countThreadsWithHeldResults({ excluding: [], before: implResult.id, limit: 3 })
        .pipe(Effect.withTracer(tracer));
      assert.equal(aheadOfImpl, 0);
      assert.equal(yield* projections.countThreadsWithHeldResults({ excluding: [], limit: 3 }), 1);
      assert.equal(
        yield* projections.countThreadsWithHeldResults({ excluding: [impl], limit: 3 }),
        0,
      );

      // Verify the SQLite plan stays indexed on runs and threads.
      const countQuery = statements.find((statement) =>
        statement.includes("SELECT COUNT(*) AS threads"),
      );
      assert.isDefined(countQuery);
      const plan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${countQuery}`,
      )).map((row) => row.detail);
      assert.isTrue(
        plan.some((detail) => detail.includes("orchestration_v2_projection_runs_recovery_idx")),
        plan.join("\n"),
      );
      assert.isFalse(
        plan.some((detail) => /^SCAN (?:run|thread|active|picked)\b/.test(detail)),
        plan.join("\n"),
      );

      // Admission lets impl start immediately and counts only impl for new work.
      const implDecision = yield* admission.check({
        projectId,
        wakeThreadId: impl,
        resumesResult: implResult.id,
      });
      assert.isTrue(implDecision.allowed);
      const newWork = yield* admission.check({ projectId });
      assert.deepEqual(
        [newWork.allowed, newWork.gateFailure, newWork.resultsAhead],
        [false, "machine_full", 1],
      );
    }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect.each([
  { label: "restart hold", hold: { queueHeld: true, queueHeldByRestart: true as const } },
  { label: "plain hold", hold: { queueHeld: true } },
] as const)(
  "unattended messages and later results wait behind a result on a $label instead of overtaking it",
  ({ hold }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const busy = yield* runningChat("busy");
      const chat = yield* chatWaitingForCommand("off-cap-barrier");
      yield* endCommand(chat);
      const firstResult = yield* runOf(chat);
      const { queueHeldByRepoCap: _drop, ...unowned } = firstResult;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:off-cap:${firstResult.id}`),
            type: "run.updated",
            threadId: chat,
            runId: firstResult.id,
            occurredAt: yield* DateTime.now,
            payload: { ...unowned, ...hold },
          },
        ],
      });

      // Server wake, unheld agent send, and cap-held agent send must all wait behind firstResult
      // with the same off-repo-cap hold instead of starting ahead of it without a seat.
      yield* send(chat, "server-behind-off-cap", "server wake");
      yield* send(chat, "agent-behind-off-cap", "agent queued");
      yield* send(chat, "cap-agent-behind-off-cap", "agent at a full machine");
      assert.deepEqual(yield* running([busy, chat]), [busy]);

      // A second result arriving while firstResult is held off the repo-cap line also waits behind
      // it (never taking queueHeldByRepoCap and never waking ahead of firstResult).
      yield* offerProviderResult(chat);
      const queued = (yield* orchestrator.getThreadProjection(chat)).runs.filter(
        (run) => run.status === "queued",
      );
      assert.lengthOf(queued, 5);
      assert.isTrue(queued.every((run) => run.queueHeld === true));
      assert.isTrue(queued.every((run) => run.queueHeldByRepoCap === undefined));
      if ("queueHeldByRestart" in hold) {
        assert.isTrue(queued.every((run) => run.queueHeldByRestart === true));
      }

      // Even if a second result already carried queueHeldByRepoCap alongside firstResult, the wake
      // queue must not admit it ahead of firstResult.
      const secondResult = queued.at(-1)!;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:legacy-cap-result:${secondResult.id}`),
            type: "run.updated",
            threadId: chat,
            runId: secondResult.id,
            occurredAt: yield* DateTime.now,
            payload: {
              ...secondResult,
              queueHeld: true,
              queueHeldByRepoCap: true,
              queueHeldByRestart: undefined,
            },
          },
        ],
      });
      yield* endTurn(busy);
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      assert.deepEqual(yield* running([busy, chat]), []);
    }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect(
  "an unheld cross-provider message does not dequeue ahead of a failure-held result without a seat",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const busy = yield* runningChat("busy");
      const chat = yield* runningChat("failure-held-result");
      const activeRun = yield* runOf(chat);
      yield* startCommand(chat, "failure-held-result");
      // Unattended message targeting another provider queues unheld while activeRun is running.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:send:cross-provider"),
        threadId: chat,
        messageId: MessageId.make("message:cross-provider"),
        text: "Cross-provider unattended follow-up",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        modelSelection: otherModelSelection,
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* TestClock.adjust("1 millis");
      yield* endCommand(chat);
      const resultRun = yield* runOf(chat);

      // activeRun fails and failure-hold takeover moves resultRun off queueHeldByRepoCap.
      const { queueHeldByRepoCap: _drop, ...resultBase } = resultRun;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:fail:${activeRun.id}`),
            type: "run.updated",
            threadId: chat,
            runId: activeRun.id,
            occurredAt: now,
            payload: {
              ...activeRun,
              status: "failed",
              startedAt: now,
              completedAt: now,
            },
          },
          {
            id: EventId.make(`event:failure-hold:${resultRun.id}`),
            type: "run.updated",
            threadId: chat,
            runId: resultRun.id,
            occurredAt: now,
            payload: {
              ...resultBase,
              queueHeld: true,
              queueHeldByFailure: activeRun.id,
            },
          },
        ],
      });

      yield* orchestrator.resumeQueuedRuns;
      assert.deepEqual(yield* running([busy, chat]), [busy]);
      const queued = (yield* orchestrator.getThreadProjection(chat)).runs.filter(
        (run) => run.status === "queued",
      );
      assert.lengthOf(queued, 2);
      assert.isTrue(
        queued.every((run) => run.queueHeld === true && run.queueHeldByFailure === activeRun.id),
      );
    }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect.each([
  { label: "after reading held results", hook: "afterResultsRead" as const },
  { label: "right before admitting the later result", hook: "beforeJudging" as const },
])(
  "releasing an older held result $label does not let a later result on the same chat start first",
  ({ hook }) => {
    const machine: Machine = {};
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const context = yield* Effect.context<Orchestrator.OrchestratorV2>();
      const chat = yield* chatWaitingForCommand("release-order");
      // Older result R2 starts behind a restart hold; newer result R3 sits on the repo-cap line.
      yield* endCommand(chat);
      const r2 = yield* runOf(chat);
      const { queueHeldByRepoCap: _drop, ...r2Base } = r2;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:restart-hold:${r2.id}`),
            type: "run.updated",
            threadId: chat,
            runId: r2.id,
            occurredAt: yield* DateTime.now,
            payload: { ...r2Base, queueHeld: true, queueHeldByRestart: true },
          },
        ],
      });
      yield* TestClock.adjust("1 millis");
      yield* offerProviderResult(chat);
      const r3 = yield* runOf(chat);
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:cap-hold:${r3.id}`),
            type: "run.updated",
            threadId: chat,
            runId: r3.id,
            occurredAt: yield* DateTime.now,
            payload: {
              ...r3,
              queueHeld: true,
              queueHeldByRepoCap: true,
              queueHeldByRestart: undefined,
            },
          },
        ],
      });

      const releaseOlder = orchestrator.resumeQueuedRuns.pipe(
        Effect.provideContext(context),
        Effect.orDie,
      );
      if (hook === "afterResultsRead") {
        machine.afterResultsRead = releaseOlder;
      } else {
        machine.beforeJudging = { threadId: chat, run: releaseOlder };
      }

      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;

      const afterFirstSweep = (yield* orchestrator.getThreadProjection(chat)).runs;
      assert.equal(afterFirstSweep.find((run) => run.id === r3.id)?.status, "queued");
      // Even a direct run.repo-cap-admit for R3 under the dispatch lock must reject the stale
      // selection while older eligible R2 is queued ahead of it.
      if (afterFirstSweep.find((run) => run.id === r2.id)?.status === "queued") {
        yield* orchestrator.dispatch({
          type: "run.repo-cap-admit",
          commandId: CommandId.make(`command:direct-stale-admit:${r3.id}`),
          threadId: chat,
          runId: r3.id,
        });
        const afterDirectAdmit = (yield* orchestrator.getThreadProjection(chat)).runs;
        assert.equal(afterDirectAdmit.find((run) => run.id === r3.id)?.status, "queued");
        // For afterResultsRead, the invalidated queue re-sweeps on sweep() without manual
        // invalidation. For beforeJudging, resumeQueuedRuns ran after openThread read runs, so
        // its run.updated event triggers queueChanged in live runtime.
        if (hook === "afterResultsRead") {
          yield* queue.sweep;
        } else {
          yield* queue.queueChanged;
        }
      }
      const runs = (yield* orchestrator.getThreadProjection(chat)).runs;
      assert.equal(runs.find((run) => run.id === r2.id)?.status, "starting");
      assert.equal(runs.find((run) => run.id === r3.id)?.status, "queued");
    }).pipe(Effect.provide(layerMachine(1, machine)), withIsolatedMachineChecks);
  },
);

it.effect(
  "an unattended wake waits behind a pending restart continuation instead of superseding it",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const now = yield* DateTime.now;
      const chat = yield* runningChat("pending-restart-continuation");
      const cutRun = yield* runOf(chat);

      // Cut the running turn as a server restart does, leaving a real pending continuation effect
      // in the outbox and no queued off-repo-cap result yet.
      yield* sink.writeWithEffects({
        commandId: CommandId.make(`command:cut:${cutRun.id}`),
        events: [
          {
            id: EventId.make(`event:cut:${cutRun.id}`),
            type: "run.updated",
            threadId: chat,
            runId: cutRun.id,
            occurredAt: now,
            payload: { ...cutRun, status: "cancelled", startedAt: now, completedAt: now },
          },
        ],
        effects: [
          EffectOutbox.restartContinuationEffect({
            commandId: CommandId.make(`command:restart-continue:${cutRun.id}`),
            threadId: chat,
            sourceRunId: cutRun.id,
          }),
        ],
      });
      assert.isTrue(
        Option.isSome(yield* outbox.get(EffectOutbox.restartContinuationEffectId(cutRun.id))),
      );

      // Unattended non-person wakes must hold behind the pending continuation instead of starting
      // and causing supersededRun(cutRun, runs) to abandon it.
      yield* send(chat, "unattended-server-wake", "server wake");
      yield* send(chat, "unattended-mcp-wake", "agent queued");
      const afterDispatch = (yield* orchestrator.getThreadProjection(chat)).runs;
      assert.isFalse(supersededRun(cutRun, afterDispatch));
      assert.deepEqual(
        afterDispatch.slice(1).map((run) => [run.status, run.queueHeld, run.queueHeldByRestart]),
        [
          ["queued", true, true],
          ["queued", true, true],
        ],
      );

      // A repo-cap-held unattended send admitted directly under the dispatch lock must also stay
      // queued rather than overtaking the pending continuation.
      yield* send(chat, "unattended-cap-wake", "agent at a full machine");
      const capRun = yield* runOf(chat);
      assert.equal(capRun.queueHeldByRepoCap, true);
      yield* orchestrator.dispatch({
        type: "run.repo-cap-admit",
        commandId: CommandId.make(`command:cap-admit-pending-restart:${capRun.id}`),
        threadId: chat,
        runId: capRun.id,
      });
      const afterCapAdmit = (yield* orchestrator.getThreadProjection(chat)).runs;
      assert.isFalse(supersededRun(cutRun, afterCapAdmit));
      assert.equal(afterCapAdmit.find((run) => run.id === capRun.id)?.status, "queued");

      // Even if an unheld unattended run is already queued, dequeue (resumeQueuedRuns) must also
      // place it behind a restart hold instead of starting it ahead of the pending continuation.
      const unheldRun = afterDispatch[1]!;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:unhold-for-dequeue:${unheldRun.id}`),
            type: "run.updated",
            threadId: chat,
            runId: unheldRun.id,
            occurredAt: now,
            payload: { ...unheldRun, queueHeld: undefined, queueHeldByRestart: undefined },
          },
        ],
      });
      yield* orchestrator.resumeQueuedRuns;
      const afterDequeue = (yield* orchestrator.getThreadProjection(chat)).runs;
      assert.isFalse(supersededRun(cutRun, afterDequeue));
      assert.equal(afterDequeue.find((run) => run.id === unheldRun.id)?.status, "queued");
      assert.isTrue(afterDequeue.find((run) => run.id === unheldRun.id)?.queueHeldByRestart);

      // The actual restart continuation is still allowed to start.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:actual-restart-continuation"),
        threadId: chat,
        messageId: MessageId.make("message:actual-restart-continuation"),
        text: "Continue after restart.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        modelSelection,
        createdBy: "agent",
        creationSource: "server",
        restartContinuationOfRunId: cutRun.id,
      });
      const afterContinuation = (yield* orchestrator.getThreadProjection(chat)).runs;
      assert.equal(afterContinuation.at(-1)?.status, "starting");
      assert.equal(afterContinuation.at(-1)?.restartContinuationOfRunId, cutRun.id);

      // An explicit person message is also still allowed to start ahead of a pending continuation.
      const personChat = yield* runningChat("person-overrides-pending-restart");
      const personCut = yield* runOf(personChat);
      yield* sink.writeWithEffects({
        commandId: CommandId.make(`command:cut:${personCut.id}`),
        events: [
          {
            id: EventId.make(`event:cut:${personCut.id}`),
            type: "run.updated",
            threadId: personChat,
            runId: personCut.id,
            occurredAt: now,
            payload: { ...personCut, status: "cancelled", startedAt: now, completedAt: now },
          },
        ],
        effects: [
          EffectOutbox.restartContinuationEffect({
            commandId: CommandId.make(`command:restart-continue:${personCut.id}`),
            threadId: personChat,
            sourceRunId: personCut.id,
          }),
        ],
      });
      yield* send(personChat, "person-starts-now", "person");
      assert.equal((yield* runOf(personChat)).status, "starting");
    }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect(
  "cancelling an older off-repo-cap hold wakes the remaining repo-cap-held result without manual invalidation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const chat = yield* runningChat("off-cap-cancel-wake");
        yield* endTurn(chat);
        yield* offerProviderResult(chat);
        const r2 = yield* runOf(chat);
        const { queueHeldByRepoCap: _drop, ...r2Base } = r2;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`event:off-cap-barrier:${r2.id}`),
              type: "run.updated",
              threadId: chat,
              runId: r2.id,
              occurredAt: now,
              payload: { ...r2Base, queueHeld: true, queueHeldByRestart: true },
            },
          ],
        });
        yield* TestClock.adjust("1 millis");
        yield* offerProviderResult(chat);
        const r3 = yield* runOf(chat);
        yield* sink.write({
          events: [
            {
              id: EventId.make(`event:cap-waiter:${r3.id}`),
              type: "run.updated",
              threadId: chat,
              runId: r3.id,
              occurredAt: now,
              payload: {
                ...r3,
                queueHeld: true,
                queueHeldByRepoCap: true,
                queueHeldByRestart: undefined,
              },
            },
          ],
        });

        let registeredSweep: Effect.Effect<void> = Effect.void;
        yield* Layer.build(RepoCapWakeQueue.layer).pipe(
          Effect.provideService(Scheduler.Scheduler, {
            register: <E, R>(_name: string, sweep: Effect.Effect<void, E, R>) =>
              Effect.gen(function* () {
                const context = yield* Effect.context<R>();
                registeredSweep = sweep.pipe(Effect.provideContext(context), Effect.orDie);
              }),
          }),
        );
        // Initial sweep sees only R2 (off-cap barrier) ahead of R3 (repo-cap-held result).
        yield* registeredSweep;
        const directQueue = yield* RepoCapWakeQueue.make;
        yield* directQueue.queueChanged;
        assert.isTrue(yield* directQueue.isWaiting);
        assert.equal(
          (yield* orchestrator.getThreadProjection(chat)).runs.find((run) => run.id === r3.id)
            ?.status,
          "queued",
        );

        const afterSequence = yield* sink.latestSequence();
        // Cancel the older off-cap hold with no manual queueChanged call; the live event stream
        // must wake the queue and admit R3 automatically.
        yield* sink.write({
          events: [
            {
              id: EventId.make(`event:cancel-off-cap:${r2.id}`),
              type: "run.updated",
              threadId: chat,
              runId: r2.id,
              occurredAt: now,
              payload: { ...r2Base, status: "cancelled", completedAt: now },
            },
          ],
        });

        const startedR3 = yield* sink
          .stream({ afterSequence, threadId: chat, eventType: "run.updated" })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.id === r3.id &&
                event.payload.status === "starting",
            ),
            Stream.take(1),
            Stream.runHead,
          );
        assert.equal(startedR3._tag, "Some");
        yield* directQueue.queueChanged;
        assert.isFalse(yield* directQueue.isWaiting);
      }),
    ).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect(
  "cancelling an off-cap result wakes a cap-held ordinary message on the same chat automatically",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const chat = yield* runningChat("off-cap-result-strands-ordinary");
        yield* endTurn(chat);
        yield* offerProviderResult(chat);
        const offCapResult = yield* runOf(chat);
        const { queueHeldByRepoCap: _drop, ...resultBase } = offCapResult;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`event:off-cap-result:${offCapResult.id}`),
              type: "run.updated",
              threadId: chat,
              runId: offCapResult.id,
              occurredAt: now,
              payload: { ...resultBase, queueHeld: true, queueHeldByRestart: true },
            },
          ],
        });
        yield* send(chat, "ordinary-behind-off-cap-result", "agent at a full machine");
        const ordinary = yield* runOf(chat);
        const { queueHeldByRestart: _clearRestart, ...ordinaryBase } = ordinary;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`event:cap-ordinary:${ordinary.id}`),
              type: "run.updated",
              threadId: chat,
              runId: ordinary.id,
              occurredAt: now,
              payload: { ...ordinaryBase, queueHeld: true, queueHeldByRepoCap: true },
            },
          ],
        });

        let registeredSweep: Effect.Effect<void> = Effect.void;
        yield* Layer.build(RepoCapWakeQueue.layer).pipe(
          Effect.provideService(Scheduler.Scheduler, {
            register: <E, R>(_name: string, sweep: Effect.Effect<void, E, R>) =>
              Effect.gen(function* () {
                const context = yield* Effect.context<R>();
                registeredSweep = sweep.pipe(Effect.provideContext(context), Effect.orDie);
              }),
          }),
        );
        yield* registeredSweep;
        const directQueue = yield* RepoCapWakeQueue.make;
        yield* directQueue.queueChanged;
        assert.isTrue(yield* directQueue.isWaiting);
        assert.equal(
          (yield* orchestrator.getThreadProjection(chat)).runs.find((run) => run.id === ordinary.id)
            ?.status,
          "queued",
        );

        const afterSequence = yield* sink.latestSequence();
        yield* sink.write({
          events: [
            {
              id: EventId.make(`event:cancel-off-cap-result:${offCapResult.id}`),
              type: "run.updated",
              threadId: chat,
              runId: offCapResult.id,
              occurredAt: now,
              payload: { ...resultBase, status: "cancelled", completedAt: now },
            },
          ],
        });
        const startedOrdinary = yield* sink
          .stream({ afterSequence, threadId: chat, eventType: "run.updated" })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.id === ordinary.id &&
                event.payload.status === "starting",
            ),
            Stream.take(1),
            Stream.runHead,
          );
        assert.equal(startedOrdinary._tag, "Some");
      }),
    ).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect(
  "counts claimed results before wake-run creation and preserves claim arrival order across reversed creation and restarts",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dbContext = yield* Layer.build(SqlitePersistence.layerMemory);
        const sharedDatabase: Layer.Layer<SqlClient.SqlClient> = Layer.succeedContext(dbContext);
        const runWithPausedWorker = Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const queue = yield* RepoCapWakeQueue.make;

          const chatA = yield* chatWaitingForCommand("claim-order-a");
          const chatB = yield* chatWaitingForCommand("claim-order-b");
          const chatC = yield* chatWaitingForCommand("claim-order-c");
          // Ordinary held message on chatA before its result arrives.
          yield* send(chatA, "ordinary-on-chat-a", "agent at a full machine");
          const ordinaryA = yield* runOf(chatA);

          const completeCommandOnly = (threadId: ThreadId) =>
            Effect.gen(function* () {
              const projection = yield* orchestrator.getThreadProjection(threadId);
              const task = projection.subagents[0]!;
              yield* orchestrator.dispatch({
                type: "delegated_task.command.complete",
                commandId: CommandId.make(`command:complete-paused:${task.id}`),
                parentThreadId: threadId,
                taskId: task.id,
                status: "completed",
                result: "exit code 0",
              });
            });

          // Claim chatA first, then chatB, with the continuation worker paused (no wake runs yet).
          yield* completeCommandOnly(chatA);
          yield* completeCommandOnly(chatB);

          const claimA = (yield* orchestrator.getThreadProjection(chatA)).runs[0]
            ?.delegatedCompletion?.delivery;
          const claimB = (yield* orchestrator.getThreadProjection(chatB)).runs[0]
            ?.delegatedCompletion?.delivery;
          assert.isDefined(claimA?.claimedOrder);
          assert.isDefined(claimB?.claimedOrder);
          assert.isBelow(claimA!.claimedOrder!, claimB!.claimedOrder!);

          // Admission must count pending claims before any wake run exists and hold ordinaryA.
          const decision = yield* admission.check({ projectId, wakeThreadId: chatA });
          assert.isFalse(decision.allowed);
          assert.equal(decision.gateFailure, "machine_full");
          assert.equal(decision.resultsAhead, 1);

          yield* queue.queueChanged;
          assert.equal(
            (yield* orchestrator.getThreadProjection(chatA)).runs.find(
              (run) => run.id === ordinaryA.id,
            )?.status,
            "queued",
          );

          // Create chatB's wake run BEFORE chatA's wake run (reversed creation order).
          const dispatchWake = (threadId: ThreadId) =>
            Effect.gen(function* () {
              const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
              const delivery = parentRun.delegatedCompletion!.delivery!;
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`wake:${delivery.messageId}`),
                threadId,
                messageId: delivery.messageId,
                text: "Command completed.",
                attachments: [],
                dispatchMode: { type: "queue_after_active" },
                createdBy: "agent",
                creationSource: "server",
                deliversResult: true,
                delegatedCompletion: {
                  parentRunId: parentRun.id,
                  generation: delivery.generation,
                  taskIds: [...delivery.taskIds],
                },
              });
            });

          yield* dispatchWake(chatB);
          const wakeB = yield* runOf(chatB);
          // Chat A's claim still has no wake run, yet chat B must wait behind chat A's older claim.
          assert.equal(
            yield* projections.countThreadsWithHeldResults({
              excluding: [chatB],
              before: wakeB.id,
              limit: 4,
            }),
            1,
          );
          yield* queue.queueChanged;
          assert.equal(
            (yield* orchestrator.getThreadProjection(chatB)).runs.find((run) => run.id === wakeB.id)
              ?.status,
            "queued",
          );

          // Now create chatA's wake run (higher rowid than wakeB, lower resultArrivalOrder).
          yield* dispatchWake(chatA);
          const wakeA = yield* runOf(chatA);
          assert.equal(wakeA.resultArrivalOrder, claimA!.claimedOrder);
          assert.equal(wakeB.resultArrivalOrder, claimB!.claimedOrder);
          return {
            chatA,
            chatB,
            chatC,
            wakeAId: wakeA.id,
            wakeBId: wakeB.id,
            claimBOrder: claimB!.claimedOrder!,
          };
        }).pipe(
          Effect.provide(
            layerMachine(1, { runContinuationWorker: false, databaseLayer: sharedDatabase }),
          ),
        );

        // Reopen a fresh Orchestrator + RepoCapWakeQueue on the same database (simulated restart):
        // a new claim on chatC gets a strictly higher claimedOrder, and chatA's older claim still
        // starts ahead of chatB despite wakeB's smaller rowid.
        const { chatA, chatB, chatC, wakeAId, wakeBId, claimBOrder } = yield* runWithPausedWorker;
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const queue = yield* RepoCapWakeQueue.make;
          const taskC = (yield* orchestrator.getThreadProjection(chatC)).subagents[0]!;
          yield* orchestrator.dispatch({
            type: "delegated_task.command.complete",
            commandId: CommandId.make(`command:complete-post-restart:${taskC.id}`),
            parentThreadId: chatC,
            taskId: taskC.id,
            status: "completed",
            result: "exit code 0",
          });
          const claimC = (yield* orchestrator.getThreadProjection(chatC)).runs[0]
            ?.delegatedCompletion?.delivery;
          assert.isDefined(claimC?.claimedOrder);
          assert.isAbove(claimC!.claimedOrder!, claimBOrder);

          const ordered = yield* projections.getHeldResultRuns({ limit: 10 });
          assert.deepEqual(
            ordered.map((run) => run.id),
            [wakeAId, wakeBId],
          );
          yield* queue.queueChanged;
          assert.equal(
            (yield* orchestrator.getThreadProjection(chatA)).runs.find((run) => run.id === wakeAId)
              ?.status,
            "starting",
          );
          assert.equal(
            (yield* orchestrator.getThreadProjection(chatB)).runs.find((run) => run.id === wakeBId)
              ?.status,
            "queued",
          );
        }).pipe(
          Effect.provide(
            layerMachine(1, { runContinuationWorker: false, databaseLayer: sharedDatabase }),
          ),
        );
      }),
    ).pipe(withIsolatedMachineChecks),
);

it.effect(
  "re-validates blocked-chat exclusions live on cross-chat barrier cancellation and fails closed when held-result reads error",
  () =>
    Effect.gen(function* () {
      const machine: Machine = {};
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const sink = yield* EventSink.EventSinkV2;
        const queue = yield* RepoCapWakeQueue.make;
        const now = yield* DateTime.now;

        const chatA = yield* runningChat("cross-cancel-a");
        yield* endTurn(chatA);
        const chatB = yield* runningChat("cross-cancel-b");
        yield* endTurn(chatB);

        // Chat A has an off-cap barrier ahead of its older result; Chat B has a newer result.
        yield* send(chatA, "barrier-a", "person queued");
        const barrierA = yield* runOf(chatA);
        yield* sink.write({
          events: [
            {
              id: EventId.make(`event:barrier-a:${barrierA.id}`),
              type: "run.updated",
              threadId: chatA,
              runId: barrierA.id,
              occurredAt: now,
              payload: { ...barrierA, queueHeld: true, queueHeldByRestart: true },
            },
          ],
        });
        yield* offerProviderResult(chatA);
        const resultA = yield* runOf(chatA);
        yield* sink.write({
          events: [
            {
              id: EventId.make(`event:cap-a:${resultA.id}`),
              type: "run.updated",
              threadId: chatA,
              runId: resultA.id,
              occurredAt: now,
              payload: {
                ...resultA,
                queueHeld: true,
                queueHeldByRepoCap: true,
                queueHeldByRestart: undefined,
              },
            },
          ],
        });
        yield* TestClock.adjust("1 millis");
        yield* offerProviderResult(chatB);
        const resultB = yield* runOf(chatB);

        // Cancel Chat A's barrier right after Chat A was skipped and right before Chat B asks
        // for the only machine seat: Chat B must see Chat A unblocked live and yield the seat.
        machine.beforeJudging = {
          threadId: chatB,
          run: sink
            .write({
              events: [
                {
                  id: EventId.make(`event:cancel-barrier-a:${barrierA.id}`),
                  type: "run.updated",
                  threadId: chatA,
                  runId: barrierA.id,
                  occurredAt: now,
                  payload: { ...barrierA, status: "cancelled", completedAt: now },
                },
              ],
            })
            .pipe(Effect.asVoid, Effect.orDie),
        };
        yield* queue.queueChanged;
        assert.equal(
          (yield* orchestrator.getThreadProjection(chatB)).runs.find((run) => run.id === resultB.id)
            ?.status,
          "queued",
        );

        // A failing held-results read must fail closed rather than admitting out of turn.
        machine.failHeldResultsRead = true;
        const failedRead = yield* admission.check({
          projectId,
          wakeThreadId: chatB,
          resumesResult: resultB.id,
        });
        assert.isFalse(failedRead.allowed);
        assert.equal(failedRead.gateFailure, "machine_full");
        machine.failHeldResultsRead = false;

        // Next sweep admits Chat A's older result first.
        yield* queue.queueChanged;
        assert.equal(
          (yield* orchestrator.getThreadProjection(chatA)).runs.find((run) => run.id === resultA.id)
            ?.status,
          "starting",
        );
        assert.equal(
          (yield* orchestrator.getThreadProjection(chatB)).runs.find((run) => run.id === resultB.id)
            ?.status,
          "queued",
        );
      }).pipe(Effect.provide(layerMachine(1, machine)));
    }).pipe(withIsolatedMachineChecks),
);

it.effect(
  "protects pending continuations against MCP queue.resume (and replay), first-run routing retries, and buffered provider notifications",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;

      // Case 1: MCP queue.resume with respectRepoCapHold: true (and its receipt replay) must not
      // supersede a pending restart continuation.
      const chatMcp = yield* runningChat("mcp-resume-pending-cont");
      const r1Mcp = yield* runOf(chatMcp);
      yield* send(chatMcp, "queued-for-mcp-resume", "agent queued");
      const qMcp = yield* runOf(chatMcp);
      yield* sink.writeWithEffects({
        events: [
          {
            id: EventId.make(`event:cut-mcp:${r1Mcp.id}`),
            type: "run.updated",
            threadId: chatMcp,
            runId: r1Mcp.id,
            occurredAt: now,
            payload: { ...r1Mcp, status: "cancelled", startedAt: now, completedAt: now },
          },
          {
            id: EventId.make(`event:hold-mcp:${qMcp.id}`),
            type: "run.updated",
            threadId: chatMcp,
            runId: qMcp.id,
            occurredAt: now,
            payload: { ...qMcp, queueHeld: true, queueHeldByRestart: true },
          },
        ],
        effects: [
          EffectOutbox.restartContinuationEffect({
            commandId: CommandId.make(`command:cont-mcp:${r1Mcp.id}`),
            threadId: chatMcp,
            sourceRunId: r1Mcp.id,
          }),
        ],
      });
      const mcpResumeCommand = {
        type: "queue.resume" as const,
        commandId: CommandId.make("command:mcp-resume-pending-cont"),
        threadId: chatMcp,
        respectRepoCapHold: true as const,
      };
      yield* orchestrator.dispatch(mcpResumeCommand);
      // Replay the same receipt too.
      yield* orchestrator.dispatch(mcpResumeCommand);
      const afterMcp = (yield* orchestrator.getThreadProjection(chatMcp)).runs;
      assert.equal(afterMcp.find((run) => run.id === qMcp.id)?.status, "queued");
      assert.isFalse(supersededRun(r1Mcp, afterMcp));

      // Case 2: First failed run (no restartContinuationOfRunId) with a pending workspace routing
      // retry holds unattended starts until the retry runs.
      const chatRetry = yield* runningChat("first-failed-routing-retry");
      const r1Retry = yield* runOf(chatRetry);
      yield* sink.writeWithEffects({
        events: [
          {
            id: EventId.make(`event:fail-retry:${r1Retry.id}`),
            type: "run.updated",
            threadId: chatRetry,
            runId: r1Retry.id,
            occurredAt: now,
            payload: { ...r1Retry, status: "failed", startedAt: now, completedAt: now },
          },
        ],
        effects: [
          EffectOutbox.restartContinuationEffect({
            commandId: CommandId.make(`command:routing-retry:${r1Retry.id}`),
            threadId: chatRetry,
            sourceRunId: r1Retry.id,
            processLossCount: 0,
          }),
        ],
      });
      yield* send(chatRetry, "unattended-behind-routing-retry", "server wake");
      const afterRetry = (yield* orchestrator.getThreadProjection(chatRetry)).runs;
      const queuedBehindRetry = afterRetry.at(-1)!;
      assert.equal(queuedBehindRetry.status, "queued");
      assert.isTrue(queuedBehindRetry.queueHeldByRestart);
      assert.isFalse(supersededRun(r1Retry, afterRetry));

      // Case 3: A buffered provider notification waits behind a pending restart continuation,
      // while a person's start still goes through.
      const chatNotif = yield* runningChat("buffered-notif-pending-cont");
      const r1Notif = yield* runOf(chatNotif);
      yield* sink.writeWithEffects({
        events: [
          {
            id: EventId.make(`event:cut-notif:${r1Notif.id}`),
            type: "run.updated",
            threadId: chatNotif,
            runId: r1Notif.id,
            occurredAt: now,
            payload: { ...r1Notif, status: "cancelled", startedAt: now, completedAt: now },
          },
        ],
        effects: [
          EffectOutbox.restartContinuationEffect({
            commandId: CommandId.make(`command:cont-notif:${r1Notif.id}`),
            threadId: chatNotif,
            sourceRunId: r1Notif.id,
          }),
        ],
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:buffered-notif-behind-cont"),
        threadId: chatNotif,
        messageId: MessageId.make("message:buffered-notif-behind-cont"),
        text: "Background activity updated",
        notification: {
          source: { kind: "background_task" },
          outcome: "updated",
          summary: "Background activity updated",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "provider",
      });
      const afterNotif = (yield* orchestrator.getThreadProjection(chatNotif)).runs;
      assert.equal(afterNotif.at(-1)?.status, "queued");
      assert.isTrue(afterNotif.at(-1)?.queueHeldByRestart);
      assert.isFalse(supersededRun(r1Notif, afterNotif));

      // A person's message still goes through.
      yield* send(chatNotif, "person-overrides-cont", "person");
      assert.isTrue((yield* orchestrator.getThreadProjection(chatNotif)).runs.some(isActiveRun));
    }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect(
  "reclassifies pre-upgrade drain-held completion runs before recovery and resumeQueuedRuns so they respect the seat limit",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;

      // Seat 1 is occupied by an active chat.
      const occupant = yield* runningChat("seat-occupant");

      // Chat B has a pre-upgrade completion run: message carries delegatedCompletion, run has
      // queueHeldByUpdateDrain: true, and neither deliversResult nor queueHeldByRepoCap is set.
      const legacyChat = yield* chatWaitingForCommand("legacy-pre-upgrade-completion");
      yield* endCommand(legacyChat);
      const legacyRun = yield* runOf(legacyChat);
      const {
        deliversResult: _dropDelivers,
        queueHeld: _dropHeld,
        queueHeldByRepoCap: _dropCap,
        resultArrivalOrder: _dropOrder,
        ...legacyBase
      } = legacyRun;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:legacy-drain:${legacyRun.id}`),
            type: "run.updated",
            threadId: legacyChat,
            runId: legacyRun.id,
            occurredAt: now,
            payload: { ...legacyBase, status: "queued", queueHeldByUpdateDrain: true },
          },
        ],
      });

      // Run resumeQueuedRuns directly (and startup reconcile): the pre-upgrade completion must be
      // reclassified into the repo-cap seat line rather than creating a second active chat.
      yield* orchestrator.resumeQueuedRuns;
      const afterResume = (yield* orchestrator.getThreadProjection(legacyChat)).runs.find(
        (run) => run.id === legacyRun.id,
      )!;
      assert.equal(afterResume.status, "queued");
      assert.isTrue(afterResume.deliversResult);
      assert.isTrue(afterResume.queueHeldByRepoCap);

      // Re-seed in pre-upgrade drain-held shape and verify startup recovery also reclassifies it.
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:legacy-drain-recovery:${legacyRun.id}`),
            type: "run.updated",
            threadId: legacyChat,
            runId: legacyRun.id,
            occurredAt: now,
            payload: { ...legacyBase, status: "queued", queueHeldByUpdateDrain: true },
          },
        ],
      });
      // Finish occupant so recovery only touches legacyChat as idle, then verify reclassification.
      yield* endTurn(occupant);
      yield* recovery.reconcile("startup");
      const afterRecovery = (yield* orchestrator.getThreadProjection(legacyChat)).runs.find(
        (run) => run.id === legacyRun.id,
      )!;
      assert.equal(afterRecovery.status, "queued");
      assert.isTrue(afterRecovery.deliversResult);
      assert.isTrue(afterRecovery.queueHeldByRepoCap);
    }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);
