import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ReviewAssignment,
  type OrchestrationV2Run,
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
import * as Exit from "effect/Exit";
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
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import { isActiveOffRepoCapHold, oldestQueuedResult } from "./QueuedRunOrder.ts";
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
  /** Fail `EventStore.latestSequence` on demand to verify fail-closed order allocation. */
  failLatestSequence?: boolean;
  /** Optional managed policy (e.g. `maxRuntimeMode` ceiling). */
  managedPolicy?: NonNullable<
    Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2]
  >["managedPolicy"];
  /** Override `continueThreadsAfterServerUpdate` in ServerSettings. */
  continueThreadsAfterServerUpdate?: boolean;
  /** Count `getThreadRecords` vs batched `getBlockedResultValidationStates` reads. */
  threadRecordsReads?: number;
  blockedValidationReads?: number;
  /** Optional hook to wrap the orchestrator's `ProjectionStoreV2` (e.g. to count message reads). */
  wrapOrchestratorProjections?: (
    store: ProjectionStore.ProjectionStoreV2Shape,
  ) => ProjectionStore.ProjectionStoreV2Shape;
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
      getThreadRecords: ((threadId: ThreadId, tables: ReadonlyArray<string>, filter?: unknown) => {
        machine.threadRecordsReads = (machine.threadRecordsReads ?? 0) + 1;
        return (
          store.getThreadRecords as (
            id: ThreadId,
            t: ReadonlyArray<string>,
            f?: unknown,
          ) => ReturnType<typeof store.getThreadRecords>
        )(threadId, tables, filter);
      }) as ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"],
      getBlockedResultValidationStates: (threadIds) => {
        machine.blockedValidationReads = (machine.blockedValidationReads ?? 0) + 1;
        return store.getBlockedResultValidationStates(threadIds);
      },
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
        ...(machine.managedPolicy === undefined ? {} : { managedPolicy: machine.managedPolicy }),
        ...(machine.continueThreadsAfterServerUpdate === undefined
          ? {}
          : { continueThreadsAfterServerUpdate: machine.continueThreadsAfterServerUpdate }),
        ...(machine.wrapOrchestratorProjections === undefined
          ? {}
          : { wrapProjectionStore: machine.wrapOrchestratorProjections }),
        wrapEventStore: (store) => ({
          ...store,
          latestSequence: (input) =>
            machine.failLatestSequence === true
              ? Effect.fail(
                  new EventStore.EventStoreReadEventsError({
                    cause: "injected sequence read error",
                  }),
                )
              : store.latestSequence(input),
        }),
      },
    ),
    layerProjections,
  ).pipe(Layer.provideMerge(layerAdmission), Layer.provideMerge(UpdateDrain.layer));
};

const send = Effect.fn("test.resultWake.send")(function* (
  threadId: ThreadId,
  name: string,
  sender: "person" | "person queued" | "agent at a full machine" | "agent queued" | "server wake",
  selection = modelSelection,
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
    modelSelection: selection,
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

const activeChats = Effect.fn("test.resultWake.activeChats")(function* (
  threadIds: ReadonlyArray<ThreadId>,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* Effect.filter(threadIds, (threadId) =>
    orchestrator
      .getThreadProjection(threadId)
      .pipe(Effect.map((projection) => projection.runs.some(isActiveRun))),
  );
});

interface ChatShape {
  readonly tags?: ReadonlyArray<string>;
  readonly interactionMode?: "default" | "plan";
  readonly runtimeMode?: OrchestrationV2AppThread["runtimeMode"];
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
    runtimeMode: options.runtimeMode ?? "full-access",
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

/** Ends the turn the chat runs on the usage limit of its account. */
const endTurnOnLimit = Effect.fn("test.resultWake.endTurnOnLimit")(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(isActiveRun)!;
  const source = { threadId, runId: run.id, occurredAt: now };
  yield* sink.write({
    events: [
      {
        ...source,
        id: EventId.make(`event:limit:${run.id}`),
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make(`item:limit:${run.id}`),
          type: "error",
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "failed",
          title: "Usage limit reached",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          failure: {
            class: "usage_limit",
            message: "Plan limit reached.",
            code: "usageLimitExceeded",
            retryable: null,
            resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
          },
        },
      },
      {
        ...source,
        id: EventId.make(`event:failed:${run.id}`),
        type: "run.updated",
        payload: { ...run, status: "failed", startedAt: now, completedAt: now },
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

it.effect.each([
  ["the turn that reached it", false],
  ["a later turn on another account", true],
] as const)(
  "typed messages that wait for an account's limit after %s keep no seat from the results",
  ([, worksOnAnotherAccount]) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const later = yield* chatWaitingForCommand("later");
      const limited = yield* runningChat("limited");
      yield* startCommand(limited, "limited");
      if (worksOnAnotherAccount) {
        yield* endTurnOnLimit(limited);
        yield* send(limited, "other-account", "person", otherModelSelection);
      }
      yield* send(limited, "waits-for-limit", "person queued");
      yield* send(limited, "behind-it", "person queued", otherModelSelection);
      yield* worksOnAnotherAccount ? endTurn(limited) : endTurnOnLimit(limited);
      yield* endCommand(limited);
      yield* TestClock.adjust("1 millis");
      yield* endCommand(later);
      yield* orchestrator.resumeQueuedRuns;

      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      // The chat's own result runs on its current account, which only the later turn changed.
      assert.deepEqual(
        yield* running([limited, later]),
        worksOnAnotherAccount ? [limited, later] : [later],
      );
      const typed = (yield* orchestrator.getThreadProjection(limited)).runs.filter((run) =>
        ["message:waits-for-limit", "message:behind-it"].includes(run.userMessageId),
      );
      assert.deepEqual(
        typed.map((run) => [run.status, run.queueHeld]),
        [
          ["queued", undefined],
          ["queued", undefined],
        ],
      );
    }).pipe(Effect.provide(layerMachine(2)), withIsolatedMachineChecks),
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

it.effect(
  "preserves pre-upgrade claim ordering across wake creation against both post-upgrade and other legacy claims",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const queue = yield* RepoCapWakeQueue.make;

      const completeCommandOnly = (threadId: ThreadId, suffix = "") =>
        Effect.gen(function* () {
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const task = projection.subagents[0]!;
          yield* orchestrator.dispatch({
            type: "delegated_task.command.complete",
            commandId: CommandId.make(`command:complete-paused:${task.id}${suffix}`),
            parentThreadId: threadId,
            taskId: task.id,
            status: "completed",
            result: "exit code 0",
          });
        });

      const legacyOld = yield* chatWaitingForCommand("legacy-claim-old");
      yield* TestClock.adjust("1 second");
      const legacyNew = yield* chatWaitingForCommand("legacy-claim-new");
      yield* TestClock.adjust("1 second");
      const postUpgrade = yield* chatWaitingForCommand("post-upgrade-claim");

      yield* completeCommandOnly(legacyOld);
      yield* completeCommandOnly(legacyNew);
      yield* completeCommandOnly(postUpgrade);

      const stripClaimedOrder = Effect.fnUntraced(function* (threadId: ThreadId) {
        const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const delivery = parentRun.delegatedCompletion!.delivery!;
        const { claimedOrder: _drop, ...legacyDelivery } = delivery;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`event:strip-claim-order:${threadId}`),
              type: "run.delegated-completion-updated",
              threadId,
              runId: parentRun.id,
              occurredAt: yield* DateTime.now,
              payload: {
                runId: parentRun.id,
                delegatedCompletion: {
                  ...parentRun.delegatedCompletion!,
                  delivery: legacyDelivery,
                },
              },
            },
          ],
        });
        assert.isUndefined(
          (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.delegatedCompletion?.delivery
            ?.claimedOrder,
        );
        return { parentRunId: parentRun.id, delivery: legacyDelivery };
      });

      const oldClaim = yield* stripClaimedOrder(legacyOld);
      const newLegacyClaim = yield* stripClaimedOrder(legacyNew);
      const postParent = (yield* orchestrator.getThreadProjection(postUpgrade)).runs[0]!;
      const postDelivery = postParent.delegatedCompletion!.delivery!;
      assert.isDefined(postDelivery.claimedOrder);

      const dispatchClaimWake = Effect.fnUntraced(function* (
        threadId: ThreadId,
        parentRunId: RunId,
        delivery: {
          readonly generation: number;
          readonly messageId: MessageId;
          readonly taskIds: ReadonlyArray<
            NonNullable<
              NonNullable<OrchestrationV2Run["delegatedCompletion"]>["delivery"]
            >["taskIds"][number]
          >;
        },
        label: string,
      ) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:wake:${label}`),
          threadId,
          messageId: delivery.messageId,
          text: `Result for ${label}`,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "agent",
          creationSource: "server",
          deliversResult: true,
          delegatedCompletion: {
            parentRunId,
            generation: delivery.generation,
            taskIds: delivery.taskIds,
          },
        });
        return (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      });

      // Dispatch wakes in reverse order: post-upgrade first, then newer legacy, then older legacy.
      const postWake = yield* dispatchClaimWake(postUpgrade, postParent.id, postDelivery, "post");
      assert.equal(
        yield* projections.countThreadsWithHeldResults({
          excluding: [],
          before: postWake.id,
          limit: 5,
        }),
        2,
      );

      const legacyNewWake = yield* dispatchClaimWake(
        legacyNew,
        newLegacyClaim.parentRunId,
        newLegacyClaim.delivery,
        "legacy-new",
      );
      assert.isUndefined(legacyNewWake.resultArrivalOrder);
      assert.equal(
        yield* projections.countThreadsWithHeldResults({
          excluding: [],
          before: postWake.id,
          limit: 5,
        }),
        2,
      );
      assert.equal(
        yield* projections.countThreadsWithHeldResults({
          excluding: [],
          before: legacyNewWake.id,
          limit: 5,
        }),
        1,
      );

      const legacyOldWake = yield* dispatchClaimWake(
        legacyOld,
        oldClaim.parentRunId,
        oldClaim.delivery,
        "legacy-old",
      );
      assert.isUndefined(legacyOldWake.resultArrivalOrder);
      assert.equal(
        yield* projections.countThreadsWithHeldResults({
          excluding: [],
          before: postWake.id,
          limit: 5,
        }),
        2,
      );
      assert.equal(
        yield* projections.countThreadsWithHeldResults({
          excluding: [],
          before: legacyNewWake.id,
          limit: 5,
        }),
        1,
      );
      assert.deepEqual(
        (yield* projections.getHeldResultRuns()).map((run) => run.id),
        [legacyOldWake.id, legacyNewWake.id, postWake.id],
      );

      // With one free seat, only legacyOld starts first, then legacyNew, then postUpgrade.
      yield* queue.queueChanged;
      assert.deepEqual(yield* activeChats([legacyOld, legacyNew, postUpgrade]), [legacyOld]);
      yield* endTurn(legacyOld);
      yield* queue.queueChanged;
      assert.deepEqual(yield* activeChats([legacyOld, legacyNew, postUpgrade]), [legacyNew]);
      yield* endTurn(legacyNew);
      yield* queue.queueChanged;
      assert.deepEqual(yield* activeChats([legacyOld, legacyNew, postUpgrade]), [postUpgrade]);
    }).pipe(
      Effect.provide(layerMachine(1, { runContinuationWorker: false })),
      withIsolatedMachineChecks,
    ),
);

it.effect(
  "fails closed when latestSequence cannot be read after restart instead of allocating order 1",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sharedDatabase = yield* Layer.build(SqlitePersistence.layerMemory);
        const dbLayer = Layer.succeedContext(sharedDatabase);

        const { olderChat, newerChat, olderOrder } = yield* Effect.gen(function* () {
          const olderChat = yield* chatWaitingForCommand("restart-seq-older");
          const newerChat = yield* chatWaitingForCommand("restart-seq-newer");
          yield* endCommand(olderChat);
          const olderWake = yield* runOf(olderChat);
          assert.isDefined(olderWake.resultArrivalOrder);
          return {
            olderChat,
            newerChat,
            olderOrder: olderWake.resultArrivalOrder!,
          };
        }).pipe(Effect.provide(layerMachine(1, { databaseLayer: dbLayer })));

        // Reopen on a fresh orchestrator, then inject a latestSequence failure right before
        // claiming newerChat's result: claim must fail closed rather than persisting order 1.
        const restarted: Machine = {
          databaseLayer: dbLayer,
          failLatestSequence: false,
          runContinuationWorker: false,
        };
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const queue = yield* RepoCapWakeQueue.make;
          const task = (yield* orchestrator.getThreadProjection(newerChat)).subagents[0]!;

          restarted.failLatestSequence = true;
          const failed = yield* orchestrator
            .dispatch({
              type: "delegated_task.command.complete",
              commandId: CommandId.make(`command:complete-fail-seq:${task.id}`),
              parentThreadId: newerChat,
              taskId: task.id,
              status: "completed",
              result: "exit code 0",
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(failed));
          assert.isUndefined(
            (yield* orchestrator.getThreadProjection(newerChat)).runs[0]?.delegatedCompletion
              ?.delivery?.claimedOrder,
          );

          restarted.failLatestSequence = false;
          yield* orchestrator.dispatch({
            type: "delegated_task.command.complete",
            commandId: CommandId.make(`command:complete-retry-seq:${task.id}`),
            parentThreadId: newerChat,
            taskId: task.id,
            status: "completed",
            result: "exit code 0",
          });
          const newerParent = (yield* orchestrator.getThreadProjection(newerChat)).runs[0]!;
          const newerClaimOrder = newerParent.delegatedCompletion?.delivery?.claimedOrder;
          assert.isDefined(newerClaimOrder);
          assert.isAbove(newerClaimOrder!, olderOrder);

          yield* queue.queueChanged;
          assert.deepEqual(yield* activeChats([olderChat, newerChat]), [olderChat]);
        }).pipe(Effect.provide(layerMachine(1, restarted)));
      }),
    ).pipe(withIsolatedMachineChecks),
);

it.effect(
  "invalidates result backoff when a blocked chat's runtime mode drops to the managed ceiling",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const queue = yield* RepoCapWakeQueue.make;

      const blockedOlder = yield* chatWaitingForCommand("ceiling-older", {
        runtimeMode: "auto-accept-edits",
      });
      yield* endCommand(blockedOlder);
      // Simulate a chat created before the managed ceiling was lowered to auto-accept-edits.
      const olderThread = (yield* orchestrator.getThreadProjection(blockedOlder)).thread;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:raise-mode-older"),
            type: "thread.runtime-mode-updated",
            threadId: blockedOlder,
            occurredAt: yield* DateTime.now,
            payload: { ...olderThread, runtimeMode: "full-access" },
          },
        ],
      });
      // Initial sweep refuses blockedOlder under the auto-accept-edits ceiling and places it in backoff.
      yield* queue.queueChanged;
      assert.deepEqual(yield* activeChats([blockedOlder]), []);

      // Lower blockedOlder's runtime mode to satisfy the ceiling, then deliver a newer result.
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("command:lower-mode-older"),
        threadId: blockedOlder,
        runtimeMode: "auto-accept-edits",
      });
      const newer = yield* chatWaitingForCommand("ceiling-newer", {
        runtimeMode: "auto-accept-edits",
      });
      yield* endCommand(newer);

      // The backoff for blockedOlder must invalidate immediately so older starts ahead of newer.
      yield* queue.queueChanged;
      assert.deepEqual(yield* activeChats([blockedOlder, newer]), [blockedOlder]);
    }).pipe(
      Effect.provide(
        layerMachine(1, {
          managedPolicy: {
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { maxRuntimeMode: "auto-accept-edits" },
          },
        }),
      ),
      withIsolatedMachineChecks,
    ),
);

it.effect(
  "shares latestExecutedRun semantics in SQL so a never-started cancellation does not hide a manual continuation barrier",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const queue = yield* RepoCapWakeQueue.make;
      const now = yield* DateTime.now;

      // Chat A: interrupted run, held manual continuation for it, later never-started cancellation,
      // and a cap-held result.
      const heldChat = yield* chatWaitingForCommand("manual-cont-barrier");
      yield* endCommand(heldChat);
      const runsA = (yield* orchestrator.getThreadProjection(heldChat)).runs;
      const firstRun = runsA[0]!;
      const resultRunA = runsA.at(-1)!;
      const interruptedFirst = {
        ...firstRun,
        status: "interrupted" as const,
        startedAt: now,
        completedAt: now,
      };
      const manualContId = RunId.make("run:manual-cont-barrier");
      const cancelledNeverStartedId = RunId.make("run:cancelled-never-started");
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:interrupt-first"),
            type: "run.updated",
            threadId: heldChat,
            runId: firstRun.id,
            occurredAt: now,
            payload: interruptedFirst,
          },
          {
            id: EventId.make("event:manual-cont-held"),
            type: "run.created",
            threadId: heldChat,
            runId: manualContId,
            occurredAt: now,
            payload: {
              ...resultRunA,
              id: manualContId,
              ordinal: resultRunA.ordinal + 1,
              status: "queued",
              queueHeld: true,
              queueHeldByRepoCap: undefined,
              deliversResult: undefined,
              manualContinuationOfRunId: firstRun.id,
            },
          },
          {
            id: EventId.make("event:never-started-cancel"),
            type: "run.created",
            threadId: heldChat,
            runId: cancelledNeverStartedId,
            occurredAt: now,
            payload: {
              ...resultRunA,
              id: cancelledNeverStartedId,
              ordinal: resultRunA.ordinal + 2,
              status: "cancelled",
              startedAt: null,
              completedAt: now,
              queueHeld: undefined,
              queueHeldByRepoCap: undefined,
              deliversResult: undefined,
            },
          },
        ],
      });

      // Chat B has a newer result. SQL must agree with the queue that heldChat is behind a live
      // manual continuation barrier, so Chat B starts immediately on the single free seat.
      const newerChat = yield* chatWaitingForCommand("after-manual-cont-barrier");
      yield* endCommand(newerChat);
      const newerResult = yield* runOf(newerChat);
      assert.equal(
        yield* projections.countThreadsWithHeldResults({
          excluding: [],
          before: newerResult.id,
          limit: 2,
        }),
        0,
      );
      yield* queue.queueChanged;
      assert.deepEqual(yield* activeChats([heldChat, newerChat]), [newerChat]);
    }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect(
  "keeps buffered provider notifications held behind a pending continuation even when a held result is also queued",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;

      const chat = yield* runningChat("simultaneous-result-and-pending-cont");
      const activeRun = yield* runOf(chat);
      // Queue both a buffered provider notification and a cap-held result behind the active turn.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:buffered-notif-with-result"),
        threadId: chat,
        messageId: MessageId.make("message:buffered-notif-with-result"),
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
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:result-with-buffered-notif"),
        threadId: chat,
        messageId: MessageId.make("message:result-with-buffered-notif"),
        text: "Command completed",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        modelSelection,
        createdBy: "agent",
        creationSource: "server",
        deliversResult: true,
      });

      // Cancel the active turn with a pending provider-runtime.continue effect.
      yield* sink.writeWithEffects({
        events: [
          {
            id: EventId.make(`event:cut-simultaneous:${activeRun.id}`),
            type: "run.updated",
            threadId: chat,
            runId: activeRun.id,
            occurredAt: now,
            payload: { ...activeRun, status: "cancelled", startedAt: now, completedAt: now },
          },
        ],
        effects: [
          EffectOutbox.restartContinuationEffect({
            commandId: CommandId.make(`command:cont-simultaneous:${activeRun.id}`),
            threadId: chat,
            sourceRunId: activeRun.id,
          }),
        ],
      });

      yield* orchestrator.resumeQueuedRuns;
      const afterRuns = (yield* orchestrator.getThreadProjection(chat)).runs;
      const notifRun = afterRuns.find(
        (run) => run.userMessageId === MessageId.make("message:buffered-notif-with-result"),
      )!;
      const resultRun = afterRuns.find(
        (run) => run.userMessageId === MessageId.make("message:result-with-buffered-notif"),
      )!;
      assert.equal(notifRun.status, "queued");
      assert.isTrue(notifRun.queueHeldByRestart);
      assert.equal(resultRun.status, "queued");
      assert.isTrue(resultRun.queueHeld);
      assert.isFalse(supersededRun(activeRun, afterRuns));
    }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect(
  "bounds legacy result classification reads and batches blocked-chat validation without reading completed history",
  () => {
    const machine: Machine = {};
    return Effect.gen(function* () {
      // Part 1: Deterministic operation-count bound on oldestQueuedResult legacy classification.
      const now = yield* DateTime.now;
      const total = 2_000;
      let messageIdReads = 0;
      const messages = Array.from({ length: total }, (_, index) => {
        const id = MessageId.make(`message:perf:${index}`);
        const msg = {
          delegatedCompletion:
            index === total - 1
              ? { parentRunId: RunId.make("run:perf:0"), generation: 1, mode: "automatic" }
              : undefined,
        } as unknown as OrchestrationV2ConversationMessage;
        Object.defineProperty(msg, "id", {
          enumerable: true,
          get() {
            messageIdReads += 1;
            return id;
          },
        });
        return msg;
      });
      const completedRuns = Array.from(
        { length: total },
        (_, index) =>
          ({
            id: RunId.make(`run:perf:${index}`),
            threadId: ThreadId.make("thread:perf"),
            ordinal: index + 1,
            status: "completed",
            userMessageId: MessageId.make(`message:perf:${index}`),
            requestedAt: now,
          }) as unknown as OrchestrationV2Run,
      );
      assert.isUndefined(
        oldestQueuedResult(completedRuns, completedRuns.at(-1)!, {
          messages,
          classifyAutomaticCompletions: true,
        }),
      );
      assert.equal(messageIdReads, 0);

      const legacyQueuedRuns = Array.from(
        { length: 50 },
        (_, offset) =>
          ({
            id: RunId.make(`run:perf:queued:${offset}`),
            threadId: ThreadId.make("thread:perf"),
            ordinal: total + offset + 1,
            status: "queued",
            userMessageId: MessageId.make(`message:perf:${total - 50 + offset}`),
            requestedAt: now,
          }) as unknown as OrchestrationV2Run,
      );
      const picked = oldestQueuedResult(
        [...completedRuns, ...legacyQueuedRuns],
        completedRuns.at(-1)!,
        {
          messages,
          classifyAutomaticCompletions: true,
        },
      );
      assert.equal(picked?.id, legacyQueuedRuns.at(-1)?.id);
      // Bounded linear O(M) message scan instead of O(R * M) quadratic reads.
      assert.isAtMost(messageIdReads, total * 2);

      // Part 2: Batched blocked-chat validation in real SQLite uses 1 batched query and 0 full
      // getThreadRecords history reads under admission.
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const blockedChats: Array<ThreadId> = [];
      const snapshots = new Map<ThreadId, RepoConcurrencyAdmission.BlockedResultSnapshot>();
      for (let index = 0; index < 3; index++) {
        const chat = yield* chatWaitingForCommand(`batched-blocked-${index}`);
        yield* endCommand(chat);
        const proj = yield* orchestrator.getThreadProjection(chat);
        const held = proj.runs.at(-1)!;
        blockedChats.push(chat);
        snapshots.set(
          chat,
          RepoConcurrencyAdmission.blockedResultSnapshotOf(proj.thread, proj.runs, held.id),
        );
      }
      yield* admission.setBlockedResults!(snapshots);

      machine.threadRecordsReads = 0;
      machine.blockedValidationReads = 0;
      const check = yield* admission.check({ projectId });
      assert.isTrue(check.allowed);
      assert.equal(check.resultsAhead ?? 0, 0);
      assert.equal(machine.threadRecordsReads, 0);
      assert.equal(machine.blockedValidationReads, 1);

      // Changing one blocked chat's runtimeMode invalidates its cached exclusion live.
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("command:mutate-batched-blocked-0"),
        threadId: blockedChats[0]!,
        runtimeMode: "auto-accept-edits",
      });
      const afterMutation = yield* admission.check({ projectId });
      assert.isFalse(afterMutation.allowed);
      assert.equal(afterMutation.resultsAhead, 1);

      // Part 3: Capture the actual production SQL statements via Effect's Tracer and verify
      // EXPLAIN QUERY PLAN uses the partial recovery index for 1, 3, and 100 blocked chats as well
      // as for getHeldResultRuns (never falling back to thread_ordinal_idx or full table scan).
      const sql = yield* SqlClient.SqlClient;
      const captureStatements = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          const statements: Array<string> = [];
          const tracer = Tracer.make({
            span: (options) => {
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
          const value = yield* effect.pipe(Effect.withTracer(tracer));
          return { value, statements };
        });

      const projections = yield* ProjectionStore.ProjectionStoreV2;
      // Seed 97 additional real live thread rows so the 100-chat batch queries 100 live IDs.
      const extraLiveChats: Array<ThreadId> = [];
      for (let i = blockedChats.length; i < 100; i++) {
        extraLiveChats.push(yield* createChat(`plan-live-${i}`));
      }
      const allLiveChats = [...blockedChats, ...extraLiveChats];
      for (const batchSize of [1, 3, 100]) {
        const ids = allLiveChats.slice(0, batchSize);
        const { value: states, statements: captured } = yield* captureStatements(
          projections.getBlockedResultValidationStates(ids),
        );
        assert.equal(states.size, batchSize);
        const runQuery = captured.find((statement) =>
          statement.includes("FROM orchestration_v2_projection_runs"),
        );
        assert.isDefined(runQuery);
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${runQuery}`,
        );
        const details = plan.map((row) => row.detail).join(" | ");
        assert.include(details, "orchestration_v2_projection_runs_recovery_idx");
        assert.notInclude(details, "orchestration_v2_projection_runs_thread_ordinal_idx");
        assert.notInclude(details, "SCAN orchestration_v2_projection_runs");
      }

      const { statements: heldStatements } = yield* captureStatements(
        projections.getHeldResultRuns({ limit: 50 }),
      );
      const heldQuery = heldStatements.find((statement) =>
        statement.includes("FROM orchestration_v2_projection_runs"),
      );
      assert.isDefined(heldQuery);
      const heldPlan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${heldQuery}`,
      );
      const heldDetails = heldPlan.map((row) => row.detail).join(" | ");
      assert.include(heldDetails, "orchestration_v2_projection_runs_recovery_idx");
      assert.notInclude(heldDetails, "SCAN orchestration_v2_projection_runs");
    }).pipe(Effect.provide(layerMachine(1, machine)), withIsolatedMachineChecks);
  },
);

it.effect(
  "does not cache a post-refusal runtime-mode change made between dispatch refusal and wake-queue snapshot read",
  () => {
    const machine: Machine = {
      managedPolicy: {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { maxRuntimeMode: "auto-accept-edits" },
      },
    };
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;

      const blockedOlder = yield* chatWaitingForCommand("race-ceiling-older", {
        runtimeMode: "auto-accept-edits",
      });
      yield* endCommand(blockedOlder);
      const olderThread = (yield* orchestrator.getThreadProjection(blockedOlder)).thread;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:race-raise-mode-older"),
            type: "thread.runtime-mode-updated",
            threadId: blockedOlder,
            occurredAt: yield* DateTime.now,
            payload: { ...olderThread, runtimeMode: "full-access" },
          },
        ],
      });

      const newer = yield* chatWaitingForCommand("race-ceiling-newer", {
        runtimeMode: "auto-accept-edits",
      });
      yield* endCommand(newer);

      // Interleave lowering blockedOlder's mode right after run.repo-cap-admit refuses it under
      // the thread lock and before RepoCapWakeQueue.admit reads threadOf(run.threadId).
      let refusalObserved = false;
      let refusalMode: OrchestrationV2AppThread["runtimeMode"] | undefined;
      const wrappedOrchestrator: Orchestrator.OrchestratorV2Shape = {
        ...orchestrator,
        dispatch: (command) =>
          orchestrator.dispatch(command).pipe(
            Effect.tap((result) => {
              if (
                command.type !== "run.repo-cap-admit" ||
                command.threadId !== blockedOlder ||
                refusalObserved
              ) {
                return Effect.void;
              }
              refusalObserved = true;
              refusalMode = result.repoCapRefusalSnapshot?.runtimeMode;
              return orchestrator
                .dispatch({
                  type: "thread.runtime-mode.set",
                  commandId: CommandId.make("command:race-lower-mode-older"),
                  threadId: blockedOlder,
                  runtimeMode: "auto-accept-edits",
                })
                .pipe(Effect.asVoid, Effect.orDie);
            }),
          ),
      };
      const queue = yield* RepoCapWakeQueue.make.pipe(
        Effect.provideService(Orchestrator.OrchestratorV2, wrappedOrchestrator),
      );

      // Sweep 1 must reject the stale exclusion instead of stamping the newly eligible mode as
      // refused, so newer CANNOT jump ahead of blockedOlder.
      yield* queue.queueChanged;
      assert.isTrue(refusalObserved);
      assert.equal(refusalMode, "full-access");
      assert.isFalse(queue.isBlockedResultThread(blockedOlder));
      assert.deepEqual(yield* activeChats([blockedOlder, newer]), []);

      // Sweep 2 immediately admits blockedOlder first.
      yield* queue.queueChanged;
      assert.deepEqual(yield* activeChats([blockedOlder, newer]), [blockedOlder]);
    }).pipe(Effect.provide(layerMachine(1, machine)), withIsolatedMachineChecks);
  },
);

it.effect(
  "applies restart hold ahead of repo-cap reclassification when pending continuation, cap-held result, and unheld legacy completion coexist",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const queue = yield* RepoCapWakeQueue.make;
      const now = yield* DateTime.now;

      // Chat A: active turn cut with a pending continuation, an existing cap-held result, and an
      // unheld pre-upgrade completion run (delegatedCompletion on message, no deliversResult/hold).
      const chatA = yield* chatWaitingForCommand("pending-cont-legacy-reclassify");
      yield* endCommand(chatA);
      const projA = yield* orchestrator.getThreadProjection(chatA);
      const firstRun = projA.runs[0]!;
      const legacyCompletion = projA.runs.at(-1)!;
      const {
        deliversResult: _d,
        queueHeld: _h,
        queueHeldByRepoCap: _rc,
        resultArrivalOrder: _o,
        ...legacyBase
      } = legacyCompletion;

      // Add a second cap-held result on Chat A and cut firstRun with a pending continuation.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:cap-held-alongside-legacy"),
        threadId: chatA,
        messageId: MessageId.make("message:cap-held-alongside-legacy"),
        text: "Second result",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        modelSelection,
        createdBy: "agent",
        creationSource: "server",
        deliversResult: true,
      });
      yield* sink.writeWithEffects({
        events: [
          {
            id: EventId.make("event:cut-first-with-legacy"),
            type: "run.updated",
            threadId: chatA,
            runId: firstRun.id,
            occurredAt: now,
            payload: { ...firstRun, status: "cancelled", startedAt: now, completedAt: now },
          },
          {
            id: EventId.make("event:strip-legacy-completion-hold"),
            type: "run.updated",
            threadId: chatA,
            runId: legacyCompletion.id,
            occurredAt: now,
            payload: { ...legacyBase, status: "queued" },
          },
        ],
        effects: [
          EffectOutbox.restartContinuationEffect({
            commandId: CommandId.make(`command:cont-legacy:${firstRun.id}`),
            threadId: chatA,
            sourceRunId: firstRun.id,
          }),
        ],
      });

      const newerChat = yield* chatWaitingForCommand("after-pending-cont-legacy");
      yield* endCommand(newerChat);
      const newerResult = yield* runOf(newerChat);

      // resumeQueuedRuns must place the unheld legacy completion on a restart hold (not repo-cap
      // hold) so SQL sees an off-cap barrier on chatA and newerChat starts immediately on 1 seat.
      yield* orchestrator.resumeQueuedRuns;
      const afterResume = (yield* orchestrator.getThreadProjection(chatA)).runs.find(
        (run) => run.id === legacyCompletion.id,
      )!;
      assert.isTrue(afterResume.deliversResult);
      assert.isTrue(afterResume.queueHeld);
      assert.isTrue(afterResume.queueHeldByRestart);
      assert.isUndefined(afterResume.queueHeldByRepoCap);
      assert.equal(
        yield* projections.countThreadsWithHeldResults({
          excluding: [],
          before: newerResult.id,
          limit: 2,
        }),
        0,
      );

      // Re-seed legacyCompletion with queueHeldByUpdateDrain: true (drain reconciliation path) and
      // verify drain reconciliation also honors pendingRestart instead of moving it to repo-cap.
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:drain-legacy-behind-pending-cont"),
            type: "run.updated",
            threadId: chatA,
            runId: legacyCompletion.id,
            occurredAt: now,
            payload: { ...legacyBase, status: "queued", queueHeldByUpdateDrain: true },
          },
        ],
      });
      yield* orchestrator.resumeQueuedRuns;
      const afterDrainReconcile = (yield* orchestrator.getThreadProjection(chatA)).runs.find(
        (run) => run.id === legacyCompletion.id,
      )!;
      assert.isTrue(afterDrainReconcile.deliversResult);
      assert.isTrue(afterDrainReconcile.queueHeld);
      assert.isTrue(afterDrainReconcile.queueHeldByRestart);
      assert.isUndefined(afterDrainReconcile.queueHeldByRepoCap);

      yield* queue.queueChanged;
      assert.deepEqual(yield* activeChats([chatA, newerChat]), [newerChat]);
    }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect(
  "keeps message classification and run launch checks strictly linear during MCP queue.resume and drain reconciliation",
  () => {
    let counting = false;
    let messageIdReads = 0;
    let runStartedAtReads = 0;
    const machine: Machine = {
      wrapOrchestratorProjections: (store) => ({
        ...store,
        getThreadRecords: ((threadId: ThreadId, tables: ReadonlyArray<string>, filter?: unknown) =>
          (
            store.getThreadRecords as (
              id: ThreadId,
              t: ReadonlyArray<string>,
              f?: unknown,
            ) => Effect.Effect<Record<string, unknown>, ProjectionStore.ProjectionStoreV2Error>
          )(threadId, tables, filter).pipe(
            Effect.map((records) => {
              if (!counting) return records;
              const next: Record<string, unknown> = { ...records };
              if (Array.isArray(records.messages)) {
                next.messages = (
                  records.messages as ReadonlyArray<OrchestrationV2ConversationMessage>
                ).map((msg) => {
                  const id = msg.id;
                  const wrapped = { ...msg };
                  Object.defineProperty(wrapped, "id", {
                    enumerable: true,
                    get() {
                      messageIdReads += 1;
                      return id;
                    },
                  });
                  return wrapped;
                });
              }
              if (Array.isArray(records.runs)) {
                next.runs = (records.runs as ReadonlyArray<OrchestrationV2Run>).map((run) => {
                  const startedAt = run.startedAt;
                  const wrapped = { ...run };
                  Object.defineProperty(wrapped, "startedAt", {
                    enumerable: true,
                    get() {
                      runStartedAtReads += 1;
                      return startedAt;
                    },
                  });
                  return wrapped;
                });
              }
              return next;
            }),
          )) as ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"],
      }),
    };
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const now = yield* DateTime.now;

      const chat = yield* chatWaitingForCommand("mcp-linear-resume");
      yield* endCommand(chat);
      const siblingCount = 25;
      for (let i = 0; i < siblingCount; i++) {
        yield* send(chat, `mcp-linear-sibling-${i}`, "agent at a full machine");
      }
      // Put all queued runs on a plain hold so MCP queue.resume processes all 26 queued runs.
      const queued = (yield* orchestrator.getThreadProjection(chat)).runs.filter(
        (run) => run.status === "queued",
      );
      yield* sink.write({
        events: queued.map((run) => {
          const { queueHeldByRepoCap: _drop, ...rest } = run;
          return {
            id: EventId.make(`event:plain-hold-linear:${run.id}`),
            type: "run.updated" as const,
            threadId: chat,
            runId: run.id,
            occurredAt: now,
            payload: { ...rest, queueHeld: true },
          };
        }),
      });
      const totalMessages = (yield* orchestrator.getThreadProjection(chat)).messages.length;
      assert.isAtLeast(totalMessages, siblingCount + 2);

      messageIdReads = 0;
      runStartedAtReads = 0;
      counting = true;
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("command:mcp-linear-resume-dispatch"),
        threadId: chat,
        respectRepoCapHold: true,
      });
      counting = false;

      // With O(R * M) scans, 26 queued runs x 27+ messages x 2 scans would exceed 1,400 reads.
      assert.isAtMost(messageIdReads, totalMessages * 5);

      // Part 2: Pending restart continuation + unstarted repoCapLaunch with many queued siblings
      // must evaluate awaitsRepoCapLaunch once per projection instead of O(R^2).
      const restartChat = yield* createChat("mcp-linear-restart-launch");
      yield* send(restartChat, "restart-launch-0", "agent at a full machine");
      for (let i = 1; i <= siblingCount; i++) {
        yield* send(restartChat, `restart-launch-${i}`, "agent at a full machine");
      }
      const restartRuns = (yield* orchestrator.getThreadProjection(restartChat)).runs;
      const firstRun = restartRuns[0]!;
      yield* sink.writeWithEffects({
        commandId: CommandId.make("command:seed-linear-restart"),
        events: [
          {
            id: EventId.make("event:linear-restart-source"),
            type: "run.updated",
            threadId: restartChat,
            runId: firstRun.id,
            occurredAt: now,
            payload: {
              ...firstRun,
              status: "cancelled",
              // A started run revives on resume and bypasses the pending continuation.
              startedAt: null,
              completedAt: now,
              cancelledByRestart: true,
            },
          },
          ...restartRuns.slice(1).map((run, idx) => {
            const { queueHeldByRepoCap: _drop, ...rest } = run;
            return {
              id: EventId.make(`event:linear-restart-queued:${run.id}`),
              type: "run.updated" as const,
              threadId: restartChat,
              runId: run.id,
              occurredAt: now,
              payload: {
                ...rest,
                queueHeld: true,
                ...(idx === 0 ? { repoCapLaunch: "slot" as const } : {}),
              },
            };
          }),
        ],
        effects: [
          EffectOutbox.restartContinuationEffect({
            commandId: CommandId.make("command:linear-restart-cont"),
            threadId: restartChat,
            sourceRunId: firstRun.id,
          }),
        ],
      });
      const totalRestartRuns = (yield* orchestrator.getThreadProjection(restartChat)).runs.length;
      runStartedAtReads = 0;
      counting = true;
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("command:mcp-linear-restart-resume"),
        threadId: restartChat,
        respectRepoCapHold: true,
      });
      counting = false;
      // O(R^2) awaitsRepoCapLaunch inside the loop reads startedAt > 25*25 = 625 times.
      assert.isAtMost(runStartedAtReads, totalRestartRuns * 8);

      const drainRuns = (yield* orchestrator.getThreadProjection(restartChat)).runs.filter(
        (run) => run.status === "queued",
      );
      assert.lengthOf(drainRuns, siblingCount);
      assert.isTrue(drainRuns.every((run) => run.queueHeldByRepoCap === true));

      // Part 3: Drain reconciliation across many drain-held completion runs stays linear in runs.
      yield* sink.write({
        events: drainRuns.map((run) => {
          const { queueHeld: _h, queueHeldByRepoCap: _rc, queueHeldByRestart: _rr, ...rest } = run;
          return {
            id: EventId.make(`event:linear-drain-held:${run.id}`),
            type: "run.updated" as const,
            threadId: restartChat,
            runId: run.id,
            occurredAt: now,
            payload: { ...rest, deliversResult: true as const, queueHeldByUpdateDrain: true },
          };
        }),
      });
      runStartedAtReads = 0;
      counting = true;
      yield* orchestrator.resumeQueuedRuns;
      counting = false;
      yield* outbox.cancelUnsettled({
        threadId: restartChat,
        effectTypes: ["provider-runtime.continue"],
        reason: "test-cleanup",
      });
      // O(R^2) awaitsRepoCapLaunch inside reconcileQueuedDrainHolds reads startedAt > 625 times.
      assert.isAtMost(runStartedAtReads, totalRestartRuns * 8);

      // Part 4: What a person types asks once whether the chat still waits for its launch.
      const typedChat = yield* createChat("linear-typed-launch");
      for (let i = 0; i <= siblingCount; i++) {
        yield* send(typedChat, `typed-launch-${i}`, "agent at a full machine");
      }
      const totalTypedRuns = (yield* orchestrator.getThreadProjection(typedChat)).runs.length;
      runStartedAtReads = 0;
      counting = true;
      yield* send(typedChat, "typed-launch-person", "person");
      counting = false;
      // O(R^2) awaitsRepoCapLaunch for each held run reads startedAt > 625 times.
      assert.isAtMost(runStartedAtReads, totalTypedRuns * 12);
    }).pipe(Effect.provide(layerMachine(1, machine)), withIsolatedMachineChecks);
  },
);

const seedPendingRestartNoteOnCompletedRun = Effect.fn("test.resultWake.seedPendingRestartNote")(
  function* (
    name: string,
    options?: {
      readonly processLossCount?: number;
      readonly includeStopInterrupt?: boolean;
      readonly startOpenCommand?: boolean;
    },
  ) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const now = yield* DateTime.now;
    const chat = yield* runningChat(name);
    if (options?.startOpenCommand !== false) {
      yield* startCommand(chat, name);
    }
    yield* endTurn(chat, "completed");
    yield* outbox.cancelUnsettled({
      threadId: chat,
      effectTypes: ["provider-turn.start"],
      reason: "test-completed-turn",
    });
    const completedRun = (yield* orchestrator.getThreadProjection(chat)).runs[0]!;
    const completedWithLostWork: OrchestrationV2Run = {
      ...completedRun,
      restartCancelledBackgroundWork: [
        {
          kind: "shell",
          id: `cmd:lost:${name}`,
          label: "lost background command",
          awaited: true,
        },
      ],
    };
    yield* sink.writeWithEffects({
      commandId: CommandId.make(`command:seed-restart-note:${name}`),
      events: [
        {
          id: EventId.make(`event:seed-restart-note:${name}`),
          type: "run.updated",
          threadId: chat,
          runId: completedRun.id,
          occurredAt: now,
          payload: completedWithLostWork,
        },
        ...(options?.includeStopInterrupt === true
          ? [
              {
                id: EventId.make(`event:seed-stop-interrupt:${name}`),
                type: "turn-item.updated" as const,
                threadId: chat,
                runId: completedRun.id,
                nodeId: completedRun.rootNodeId!,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make(`item:stop:${name}`),
                  type: "run_interrupt_request" as const,
                  threadId: chat,
                  runId: completedRun.id,
                  nodeId: completedRun.rootNodeId!,
                  providerThreadId: completedRun.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 99,
                  status: "completed" as const,
                  title: "Interrupt requested",
                  startedAt: now,
                  updatedAt: now,
                  completedAt: now,
                  message: "user_stop",
                },
              },
            ]
          : []),
      ],
      effects: [
        EffectOutbox.restartContinuationEffect({
          commandId: CommandId.make(`command:restart-continue:${name}`),
          threadId: chat,
          sourceRunId: completedRun.id,
          ...(options?.processLossCount === undefined
            ? {}
            : { processLossCount: options.processLossCount }),
        }),
      ],
    });
    return { chat, sourceRunId: completedRun.id };
  },
);

it.effect(
  "releases restart-held results and plain server wakes when continueThreadsAfterServerUpdate is false",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const queue = yield* RepoCapWakeQueue.make;

      // Case 1: result arrives while continuation is pending with continueThreadsAfterServerUpdate: false.
      const { chat: resultChat } = yield* seedPendingRestartNoteOnCompletedRun("standdown-result");
      yield* endCommand(resultChat);
      const heldResult = yield* runOf(resultChat);
      assert.equal(heldResult.status, "queued");
      assert.isTrue(heldResult.queueHeld);
      assert.isTrue(heldResult.queueHeldByRestart);
      assert.isUndefined(heldResult.queueHeldByRepoCap);

      // EffectWorker runs provider-runtime.continue -> stands down ("disabled") -> settles outbox
      // -> re-evaluates restart holds -> moves result onto repo-cap seat line.
      assert.isTrue(yield* worker.runOnce());
      const afterStandDown = (yield* orchestrator.getThreadProjection(resultChat)).runs.find(
        (run) => run.id === heldResult.id,
      )!;
      assert.isUndefined(afterStandDown.queueHeldByRestart);
      assert.isTrue(afterStandDown.queueHeldByRepoCap);

      yield* queue.queueChanged;
      assert.deepEqual(yield* activeChats([resultChat]), [resultChat]);

      // A second result arriving after stand-down also runs instead of getting stuck.
      yield* startCommand(resultChat, "standdown-result-2");
      yield* endTurn(resultChat, "completed");
      yield* endCommand(resultChat);
      yield* queue.queueChanged;
      assert.deepEqual(yield* activeChats([resultChat]), [resultChat]);
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* outbox.cancelUnsettled({
        threadId: resultChat,
        effectTypes: ["provider-turn.start"],
        reason: "test-admitted",
      });

      // Case 2: plain server wake with continueThreadsAfterServerUpdate: false starts immediately.
      const { chat: wakeChat } = yield* seedPendingRestartNoteOnCompletedRun("standdown-wake", {
        startOpenCommand: false,
      });
      yield* send(wakeChat, "plain-server-wake", "server wake");
      const heldWake = yield* runOf(wakeChat);
      assert.isTrue(heldWake.queueHeldByRestart);

      assert.isTrue(yield* worker.runOnce());
      const afterWakeStandDown = (yield* orchestrator.getThreadProjection(wakeChat)).runs.find(
        (run) => run.id === heldWake.id,
      )!;
      assert.isUndefined(afterWakeStandDown.queueHeldByRestart);
      assert.isNotTrue(afterWakeStandDown.queueHeld);
      assert.equal(afterWakeStandDown.status, "starting");
      assert.deepEqual(yield* activeChats([wakeChat]), [wakeChat]);
    }).pipe(
      Effect.provide(layerMachine(4, { continueThreadsAfterServerUpdate: false })),
      withIsolatedMachineChecks,
    ),
);

it.effect(
  "releases restart-held results on restart-loop limit and non-Stop cancellation, while keeping normal continuations and Stop holds intact",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const queue = yield* RepoCapWakeQueue.make;

      // Case 3: default settings with processLossCount: 4 (restart-loop limit) releases result.
      const { chat: loopChat } = yield* seedPendingRestartNoteOnCompletedRun("restart-loop-limit", {
        processLossCount: 4,
      });
      yield* endCommand(loopChat);
      const loopResult = yield* runOf(loopChat);
      assert.isTrue(loopResult.queueHeldByRestart);

      assert.isTrue(yield* worker.runOnce());
      const afterLoopLimit = (yield* orchestrator.getThreadProjection(loopChat)).runs.find(
        (run) => run.id === loopResult.id,
      )!;
      assert.isUndefined(afterLoopLimit.queueHeldByRestart);
      assert.isTrue(afterLoopLimit.queueHeldByRepoCap);
      yield* queue.queueChanged;
      assert.deepEqual(yield* activeChats([loopChat]), [loopChat]);
      yield* outbox.cancelUnsettled({
        threadId: loopChat,
        effectTypes: ["provider-turn.start"],
        reason: "test-admitted",
      });

      // Case 4: non-Stop cancellation of provider-runtime.continue releases restart-held result.
      const { chat: cancelChat } = yield* seedPendingRestartNoteOnCompletedRun("non-stop-cancel");
      yield* endCommand(cancelChat);
      const cancelResult = yield* runOf(cancelChat);
      assert.isTrue(cancelResult.queueHeldByRestart);
      yield* outbox.cancelUnsettled({
        threadId: cancelChat,
        effectTypes: ["provider-runtime.continue"],
        reason: "stale-continuation",
      });
      yield* orchestrator.resumeQueuedRuns;
      const afterCancel = (yield* orchestrator.getThreadProjection(cancelChat)).runs.find(
        (run) => run.id === cancelResult.id,
      )!;
      assert.isUndefined(afterCancel.queueHeldByRestart);
      assert.isTrue(afterCancel.queueHeldByRepoCap);
      yield* queue.queueChanged;
      assert.deepEqual(yield* activeChats([cancelChat]), [cancelChat]);
      yield* outbox.cancelUnsettled({
        threadId: cancelChat,
        effectTypes: ["provider-turn.start"],
        reason: "test-admitted",
      });

      // Control A: Stop (run_interrupt_request) must NOT auto-release restart holds.
      const { chat: stopChat } = yield* seedPendingRestartNoteOnCompletedRun("stop-preserved", {
        includeStopInterrupt: true,
      });
      yield* endCommand(stopChat);
      const stopResult = yield* runOf(stopChat);
      assert.isTrue(stopResult.queueHeldByRestart);
      assert.isTrue(yield* worker.runOnce());
      yield* queue.queueChanged;
      assert.deepEqual(yield* activeChats([stopChat]), []);
      assert.isTrue(
        (yield* orchestrator.getThreadProjection(stopChat)).runs.find(
          (run) => run.id === stopResult.id,
        )?.queueHeld,
      );

      // Control B: normal continuation (default settings, processLossCount: 1) starts its
      // continuation run and keeps the result held behind it until that continuation ends.
      const { chat: normalChat } = yield* seedPendingRestartNoteOnCompletedRun("normal-continue", {
        processLossCount: 1,
      });
      yield* endCommand(normalChat);
      const normalResult = yield* runOf(normalChat);
      assert.isTrue(normalResult.queueHeldByRestart);
      assert.isTrue(yield* worker.runOnce());
      const normalRuns = (yield* orchestrator.getThreadProjection(normalChat)).runs;
      assert.isTrue(
        normalRuns.some((run) => run.restartContinuationOfRunId !== undefined && isActiveRun(run)),
      );
      assert.equal(normalRuns.find((run) => run.id === normalResult.id)?.status, "queued");
    }).pipe(Effect.provide(layerMachine(4)), withIsolatedMachineChecks),
);

it.effect(
  "matches ProjectionStore SQL off-repo-cap hold exclusion with shared isActiveOffRepoCapHold",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;

      type HoldCase = {
        readonly name: string;
        readonly expectOffCapBarrier: boolean;
        readonly setup: (
          latestExecutedId: RunId,
          olderExecutedId: RunId,
          sibling: OrchestrationV2Run,
        ) => ReadonlyArray<OrchestrationV2Run>;
      };

      const cases: ReadonlyArray<HoldCase> = [
        {
          name: "plain-stop-hold",
          expectOffCapBarrier: true,
          setup: (_latest, _older, sibling) => [{ ...sibling, queueHeld: true }],
        },
        {
          name: "failure-hold",
          expectOffCapBarrier: true,
          setup: (latest, _older, sibling) => [
            { ...sibling, queueHeld: true, queueHeldByFailure: latest },
          ],
        },
        {
          name: "restart-hold",
          expectOffCapBarrier: true,
          setup: (_latest, _older, sibling) => [
            { ...sibling, queueHeld: true, queueHeldByRestart: true },
          ],
        },
        {
          name: "active-manual-resume",
          expectOffCapBarrier: true,
          setup: (latest, _older, sibling) => [
            { ...sibling, queueHeld: true, manualContinuationOfRunId: latest },
          ],
        },
        {
          name: "superseded-manual-resume",
          expectOffCapBarrier: false,
          setup: (_latest, older, sibling) => [
            { ...sibling, queueHeld: true, manualContinuationOfRunId: older },
          ],
        },
        {
          name: "repo-cap-hold",
          expectOffCapBarrier: false,
          setup: (_latest, _older, sibling) => [
            { ...sibling, queueHeld: true, queueHeldByRepoCap: true },
          ],
        },
        {
          name: "unheld-queued",
          expectOffCapBarrier: false,
          setup: (_latest, _older, sibling) => [{ ...sibling, queueHeld: false }],
        },
      ];

      const seenChats: Array<ThreadId> = [];
      for (const holdCase of cases) {
        const chat = yield* chatWaitingForCommand(`parity-${holdCase.name}`);
        const olderExecutedId = (yield* orchestrator.getThreadProjection(chat)).runs[0]!.id;
        // Add a second executed run so olderExecutedId is strictly older than latestExecutedRun.
        yield* continueTurn(chat);
        yield* endTurn(chat, "completed");
        const latestExecuted = (yield* orchestrator.getThreadProjection(chat)).runs.find(
          (run) => run.id !== olderExecutedId && run.status === "completed",
        )!;
        yield* endCommand(chat);
        // Queue a sibling without starting an active run on the idle chat.
        yield* send(chat, `parity-sibling-${holdCase.name}`, "agent at a full machine");
        const proj = yield* orchestrator.getThreadProjection(chat);
        const rawSibling = proj.runs.at(-1)!;
        assert.equal(rawSibling.status, "queued");
        const {
          queueHeld: _h,
          queueHeldByRepoCap: _rc,
          queueHeldByRestart: _rr,
          queueHeldByFailure: _rf,
          manualContinuationOfRunId: _mc,
          ...cleanSibling
        } = rawSibling;
        const updatedSiblings = holdCase.setup(latestExecuted.id, olderExecutedId, cleanSibling);
        yield* sink.write({
          events: updatedSiblings.map((payload) => ({
            id: EventId.make(`event:parity:${holdCase.name}:${payload.id}`),
            type: "run.updated" as const,
            threadId: chat,
            runId: payload.id,
            occurredAt: now,
            payload,
          })),
        });
        const afterRuns = (yield* orchestrator.getThreadProjection(chat)).runs;
        const jsHasOffCapBarrier = afterRuns.some((run) =>
          isActiveOffRepoCapHold(run, latestExecuted),
        );
        assert.equal(
          jsHasOffCapBarrier,
          holdCase.expectOffCapBarrier,
          `JS isActiveOffRepoCapHold expectation mismatch for ${holdCase.name}`,
        );
        const sqlCountForChat = yield* projections.countThreadsWithHeldResults({
          excluding: seenChats,
          limit: 10,
        });
        assert.equal(
          sqlCountForChat === 1,
          !jsHasOffCapBarrier,
          `SQL/JS off-repo-cap parity mismatch for ${holdCase.name}`,
        );
        seenChats.push(chat);
      }
    }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

const seedFailedContinuationWithRestartHold = Effect.fn(
  "test.resultWake.seedFailedContinuationWithRestartHold",
)(function* (
  name: string,
  options: {
    readonly scheduleRetry: boolean;
    readonly includeUserMessage?: boolean;
  },
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const now = yield* DateTime.now;
  const chat = yield* runningChat(name);
  yield* startCommand(chat, name);
  yield* outbox.cancelUnsettled({
    threadId: chat,
    effectTypes: ["provider-turn.start"],
    reason: "test-failed-continuation",
  });
  const activeRun = (yield* orchestrator.getThreadProjection(chat)).runs[0]!;
  yield* endCommand(chat);
  const rawResult = (yield* orchestrator.getThreadProjection(chat)).runs.find(
    (run) => run.id !== activeRun.id && run.status === "queued",
  )!;
  let rawUserMessage: OrchestrationV2Run | undefined;
  if (options.includeUserMessage === true) {
    yield* send(chat, `${name}-user`, "person queued");
    rawUserMessage = (yield* orchestrator.getThreadProjection(chat)).runs.at(-1)!;
  }
  const toRestartHold = (run: OrchestrationV2Run): OrchestrationV2Run => {
    const {
      queueHeldByRepoCap: _rc,
      queueHeldByFailure: _rf,
      queueHeldByUpdateDrain: _rd,
      ...rest
    } = run;
    return { ...rest, queueHeld: true, queueHeldByRestart: true };
  };
  const failedRun: OrchestrationV2Run = {
    ...activeRun,
    status: "failed",
    startedAt: now,
    completedAt: now,
  };
  yield* sink.writeWithEffects({
    commandId: CommandId.make(`command:fail-continuation:${name}`),
    events: [
      {
        id: EventId.make(`event:restart-hold-result:${name}`),
        type: "run.updated",
        threadId: chat,
        runId: rawResult.id,
        occurredAt: now,
        payload: toRestartHold(rawResult),
      },
      ...(rawUserMessage === undefined
        ? []
        : [
            {
              id: EventId.make(`event:restart-hold-user:${name}`),
              type: "run.updated" as const,
              threadId: chat,
              runId: rawUserMessage.id,
              occurredAt: now,
              payload: toRestartHold(rawUserMessage),
            },
          ]),
      {
        id: EventId.make(`event:fail-error:${name}`),
        type: "turn-item.updated",
        threadId: chat,
        runId: activeRun.id,
        nodeId: activeRun.rootNodeId!,
        providerInstanceId: activeRun.providerInstanceId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`item:error:${name}`),
          type: "error",
          threadId: chat,
          runId: activeRun.id,
          nodeId: activeRun.rootNodeId!,
          providerThreadId: activeRun.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "failed",
          title: "Transport error",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          failure: {
            class: "transport_error",
            resetAt: null,
            message: "Transient transport error",
            code: "transport_error",
            retryable: true,
          },
        },
      },
      {
        id: EventId.make(`event:fail-run:${name}`),
        type: "run.updated",
        threadId: chat,
        runId: activeRun.id,
        providerInstanceId: activeRun.providerInstanceId,
        occurredAt: now,
        payload: failedRun,
      },
    ],
    effects: options.scheduleRetry
      ? [
          EffectOutbox.restartContinuationEffect({
            commandId: CommandId.make(`command:retry-continuation:${name}`),
            threadId: chat,
            sourceRunId: activeRun.id,
          }),
        ]
      : [],
  });
  return {
    chat,
    failedRunId: activeRun.id,
    resultRunId: rawResult.id,
    userRunId: rawUserMessage?.id,
  };
});

it.effect(
  "holds restart-held results under failure takeover when a failed continuation retry stands down or heals",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const queue = yield* RepoCapWakeQueue.make;

      // Control: when a continuation fails with no retry scheduled, adoptRestartHolds transfers
      // the restart-held result onto queueHeldByFailure immediately.
      const control = yield* seedFailedContinuationWithRestartHold("failed-no-retry", {
        scheduleRetry: false,
      });
      yield* queue.queueChanged;
      const controlResult = (yield* orchestrator.getThreadProjection(control.chat)).runs.find(
        (run) => run.id === control.resultRunId,
      )!;
      assert.equal(controlResult.status, "queued");
      assert.isTrue(controlResult.queueHeld);
      assert.equal(controlResult.queueHeldByFailure, control.failedRunId);
      assert.isUndefined(controlResult.queueHeldByRestart);
      assert.isUndefined(controlResult.queueHeldByRepoCap);
      assert.deepEqual(yield* activeChats([control.chat]), []);

      // Worker path: continuation fails with a scheduled retry, then the person snoozes the chat
      // so the retry stands down via EffectWorker -> onEffectSettled.
      const snoozed = yield* seedFailedContinuationWithRestartHold("failed-retry-snoozed", {
        scheduleRetry: true,
      });
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("command:snooze:failed-retry-snoozed"),
        threadId: snoozed.chat,
        snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 })),
      });
      assert.isTrue(yield* worker.runOnce());
      yield* queue.queueChanged;
      const snoozedResult = (yield* orchestrator.getThreadProjection(snoozed.chat)).runs.find(
        (run) => run.id === snoozed.resultRunId,
      )!;
      assert.equal(snoozedResult.status, "queued");
      assert.isTrue(snoozedResult.queueHeld);
      assert.equal(snoozedResult.queueHeldByFailure, snoozed.failedRunId);
      assert.isUndefined(snoozedResult.queueHeldByRestart);
      assert.isUndefined(snoozedResult.queueHeldByRepoCap);
      assert.deepEqual(yield* activeChats([snoozed.chat]), []);

      // Heal path: retry is cancelled in the outbox without EffectWorker firing onEffectSettled,
      // then resumeQueuedRuns heals the restart holds (both command result and ordinary message).
      const healed = yield* seedFailedContinuationWithRestartHold("failed-retry-healed", {
        scheduleRetry: true,
        includeUserMessage: true,
      });
      yield* outbox.cancelUnsettled({
        threadId: healed.chat,
        effectTypes: ["provider-runtime.continue"],
        reason: "stale-failed-retry",
      });
      yield* orchestrator.resumeQueuedRuns;
      yield* queue.queueChanged;
      const healedRuns = (yield* orchestrator.getThreadProjection(healed.chat)).runs;
      const healedResult = healedRuns.find((run) => run.id === healed.resultRunId)!;
      const healedUser = healedRuns.find((run) => run.id === healed.userRunId)!;
      assert.equal(healedResult.status, "queued");
      assert.isTrue(healedResult.queueHeld);
      assert.equal(healedResult.queueHeldByFailure, healed.failedRunId);
      assert.isUndefined(healedResult.queueHeldByRestart);
      assert.isUndefined(healedResult.queueHeldByRepoCap);
      assert.equal(healedUser.status, "queued");
      assert.isTrue(healedUser.queueHeld);
      assert.equal(healedUser.queueHeldByFailure, healed.failedRunId);
      assert.isUndefined(healedUser.queueHeldByRestart);
      assert.deepEqual(yield* activeChats([healed.chat]), []);
    }).pipe(Effect.provide(layerMachine(4)), withIsolatedMachineChecks),
);

const seedPostFailureRestartHeldResult = Effect.fn(
  "test.resultWake.seedPostFailureRestartHeldResult",
)(function* (
  name: string,
  options: {
    readonly scheduleRetry: boolean;
    readonly failureClass: "transport_error" | "provider_error";
    readonly includePreFailureUserMessage?: boolean;
    readonly processLossCount?: number;
  },
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const now = yield* DateTime.now;
  const chat = yield* runningChat(name);
  yield* startCommand(chat, name);
  yield* outbox.cancelUnsettled({
    threadId: chat,
    effectTypes: ["provider-turn.start"],
    reason: "test-post-failure-continuation",
  });
  const activeRun = (yield* orchestrator.getThreadProjection(chat)).runs[0]!;
  let preFailureUserRun: OrchestrationV2Run | undefined;
  if (options.includePreFailureUserMessage === true) {
    yield* send(chat, `${name}-pre-user`, "person queued");
    preFailureUserRun = (yield* orchestrator.getThreadProjection(chat)).runs.at(-1)!;
  }
  const toRestartHold = (run: OrchestrationV2Run): OrchestrationV2Run => {
    const {
      queueHeldByRepoCap: _rc,
      queueHeldByFailure: _rf,
      queueHeldByUpdateDrain: _rd,
      ...rest
    } = run;
    return { ...rest, queueHeld: true, queueHeldByRestart: true };
  };
  const failedRun: OrchestrationV2Run = {
    ...activeRun,
    status: "failed",
    startedAt: now,
    completedAt: now,
  };
  yield* sink.writeWithEffects({
    commandId: CommandId.make(`command:fail-post:${name}`),
    events: [
      ...(preFailureUserRun === undefined
        ? []
        : [
            {
              id: EventId.make(`event:pre-failure-user-hold:${name}`),
              type: "run.updated" as const,
              threadId: chat,
              runId: preFailureUserRun.id,
              occurredAt: now,
              payload: toRestartHold(preFailureUserRun),
            },
          ]),
      {
        id: EventId.make(`event:post-fail-error:${name}`),
        type: "turn-item.updated",
        threadId: chat,
        runId: activeRun.id,
        nodeId: activeRun.rootNodeId!,
        providerInstanceId: activeRun.providerInstanceId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`item:post-error:${name}`),
          type: "error",
          threadId: chat,
          runId: activeRun.id,
          nodeId: activeRun.rootNodeId!,
          providerThreadId: activeRun.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "failed",
          title: options.failureClass === "transport_error" ? "Transport error" : "Provider error",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          failure: {
            class: options.failureClass,
            resetAt: null,
            message: `Synthetic ${options.failureClass}`,
            code: options.failureClass,
            retryable: options.failureClass === "transport_error",
          },
        },
      },
      {
        id: EventId.make(`event:post-fail-run:${name}`),
        type: "run.updated",
        threadId: chat,
        runId: activeRun.id,
        providerInstanceId: activeRun.providerInstanceId,
        occurredAt: now,
        payload: failedRun,
      },
    ],
    effects: options.scheduleRetry
      ? [
          EffectOutbox.restartContinuationEffect({
            commandId: CommandId.make(`command:post-retry:${name}`),
            threadId: chat,
            sourceRunId: activeRun.id,
            ...(options.processLossCount === undefined
              ? {}
              : { processLossCount: options.processLossCount }),
          }),
        ]
      : [],
  });
  // Command finishes 10 seconds AFTER the continuation failed (during the retry window).
  yield* TestClock.adjust("10 seconds");
  yield* endCommand(chat);
  const resultRun = (yield* orchestrator.getThreadProjection(chat)).runs.at(-1)!;
  return {
    chat,
    failedRunId: activeRun.id,
    resultRunId: resultRun.id,
    preFailureUserRunId: preFailureUserRun?.id,
  };
});

it.effect.each(["transport_error", "provider_error"] as const)(
  "starts results arriving after a %s continuation failure when the retry stands down or heals, while keeping mixed pre-failure holds",
  (failureClass) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const queue = yield* RepoCapWakeQueue.make;

      // Control: no retry pending -> post-failure result starts normally.
      const noRetry = yield* seedPostFailureRestartHeldResult(`post-no-retry-${failureClass}`, {
        scheduleRetry: false,
        failureClass,
      });
      yield* queue.queueChanged;
      assert.deepEqual(yield* activeChats([noRetry.chat]), [noRetry.chat]);
      yield* outbox.cancelUnsettled({
        threadId: noRetry.chat,
        effectTypes: ["provider-turn.start"],
        reason: "test-admitted",
      });

      // Worker path: retry stands down because the person snoozed the chat.
      const snoozed = yield* seedPostFailureRestartHeldResult(`post-snoozed-${failureClass}`, {
        scheduleRetry: true,
        failureClass,
      });
      const snoozedBefore = (yield* orchestrator.getThreadProjection(snoozed.chat)).runs.find(
        (run) => run.id === snoozed.resultRunId,
      )!;
      assert.isTrue(snoozedBefore.queueHeldByRestart);
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make(`command:snooze:post-${failureClass}`),
        threadId: snoozed.chat,
        snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 })),
      });
      assert.isTrue(yield* worker.runOnce());
      yield* queue.queueChanged;
      assert.deepEqual(yield* activeChats([snoozed.chat]), [snoozed.chat]);
      yield* outbox.cancelUnsettled({
        threadId: snoozed.chat,
        effectTypes: ["provider-turn.start"],
        reason: "test-admitted",
      });

      // Heal path: retry cancelled in outbox, then resumeQueuedRuns heals the post-failure result.
      const healed = yield* seedPostFailureRestartHeldResult(`post-healed-${failureClass}`, {
        scheduleRetry: true,
        failureClass,
      });
      const healedBefore = (yield* orchestrator.getThreadProjection(healed.chat)).runs.find(
        (run) => run.id === healed.resultRunId,
      )!;
      assert.isTrue(healedBefore.queueHeldByRestart);
      yield* outbox.cancelUnsettled({
        threadId: healed.chat,
        effectTypes: ["provider-runtime.continue"],
        reason: "stale-post-retry",
      });
      yield* orchestrator.resumeQueuedRuns;
      yield* queue.queueChanged;
      assert.deepEqual(yield* activeChats([healed.chat]), [healed.chat]);
      yield* outbox.cancelUnsettled({
        threadId: healed.chat,
        effectTypes: ["provider-turn.start"],
        reason: "test-admitted",
      });

      // Mixed ordering control: an older pre-failure hold still keeps a newer post-failure result
      // behind queueHeldByFailure so the newer result cannot jump ahead of the older hold.
      const mixed = yield* seedPostFailureRestartHeldResult(`post-mixed-${failureClass}`, {
        scheduleRetry: true,
        failureClass,
        includePreFailureUserMessage: true,
        processLossCount: 4,
      });
      assert.isTrue(yield* worker.runOnce());
      yield* queue.queueChanged;
      const mixedRuns = (yield* orchestrator.getThreadProjection(mixed.chat)).runs;
      const mixedUser = mixedRuns.find((run) => run.id === mixed.preFailureUserRunId)!;
      const mixedResult = mixedRuns.find((run) => run.id === mixed.resultRunId)!;
      assert.equal(mixedUser.queueHeldByFailure, mixed.failedRunId);
      assert.equal(mixedResult.queueHeldByFailure, mixed.failedRunId);
      assert.deepEqual(yield* activeChats([mixed.chat]), []);
    }).pipe(Effect.provide(layerMachine(4)), withIsolatedMachineChecks),
);

it.effect(
  "starts results arriving after a continuation failure when continueThreadsAfterServerUpdate is false",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const queue = yield* RepoCapWakeQueue.make;

      const disabled = yield* seedPostFailureRestartHeldResult("post-setting-off", {
        scheduleRetry: true,
        failureClass: "provider_error",
      });
      const before = (yield* orchestrator.getThreadProjection(disabled.chat)).runs.find(
        (run) => run.id === disabled.resultRunId,
      )!;
      assert.isTrue(before.queueHeldByRestart);

      assert.isTrue(yield* worker.runOnce());
      yield* queue.queueChanged;
      assert.deepEqual(yield* activeChats([disabled.chat]), [disabled.chat]);
    }).pipe(
      Effect.provide(layerMachine(4, { continueThreadsAfterServerUpdate: false })),
      withIsolatedMachineChecks,
    ),
);

it.effect(
  "allocates positive claimedOrder on interrupted-delivery successors so a newer sibling never jumps ahead of an older chat",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dbContext = yield* Layer.build(SqlitePersistence.layerMemory);
        const sharedDatabase: Layer.Layer<SqlClient.SqlClient> = Layer.succeedContext(dbContext);

        // Phase 1: Chat A occupies the only seat delivering gen 1. Chat B claims a result while
        // A runs. A second sibling on A completes and gen 1 is interrupted, reserving A's gen 2
        // successor delivery.
        const { chatA, chatB, bWakeRunId, bClaimOrder, successorMessageId } = yield* Effect.gen(
          function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const projections = yield* ProjectionStore.ProjectionStoreV2;
            const sink = yield* EventSink.EventSinkV2;
            const queue = yield* RepoCapWakeQueue.make;

            const chatA = yield* runningChat("succ-order-a");
            yield* startCommand(chatA, "succ-order-a-1");
            yield* startCommand(chatA, "succ-order-a-2");
            yield* endTurn(chatA);

            const chatB = yield* runningChat("succ-order-b");
            yield* startCommand(chatB, "succ-order-b-1");
            yield* endTurn(chatB);

            // A's first sibling completes and takes the single seat on this machine.
            yield* endCommand(chatA);
            yield* queue.queueChanged;
            const aGen1Wake = (yield* orchestrator.getThreadProjection(chatA)).runs.find(
              isActiveRun,
            )!;
            assert.equal(aGen1Wake.status, "starting");

            // B's command completes while A occupies the seat -> B is queued behind A.
            yield* endCommand(chatB);
            const bProjection = yield* orchestrator.getThreadProjection(chatB);
            const bClaimOrder = bProjection.runs[0]?.delegatedCompletion?.delivery?.claimedOrder;
            assert.isNumber(bClaimOrder);
            const bWakeRun = bProjection.runs.find((run) => run.status === "queued")!;
            assert.equal(bWakeRun.resultArrivalOrder, bClaimOrder);

            // A's second sibling completes while A's gen 1 delivery is still active (pending).
            const aSecondTask = (yield* orchestrator.getThreadProjection(chatA)).subagents.find(
              (task) => task.status !== "completed",
            )!;
            yield* orchestrator.dispatch({
              type: "delegated_task.command.complete",
              commandId: CommandId.make("command:end:succ-order-a-2"),
              parentThreadId: chatA,
              taskId: aSecondTask.id,
              status: "completed",
              result: "exit code 0",
            });

            // Interrupt A's gen 1 delivery without holding queue -> finalize reserves gen 2.
            const beforeInterrupt = yield* sink.latestSequence();
            yield* orchestrator.dispatch({
              type: "run.interrupt",
              commandId: CommandId.make("command:interrupt:succ-order-a-1"),
              threadId: chatA,
              runId: aGen1Wake.id,
            });
            yield* sink.stream({ afterSequence: beforeInterrupt, threadId: chatA }).pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.delegated-completion-updated" &&
                  event.payload.delegatedCompletion.delivery?.generation === 2,
              ),
              Stream.take(1),
              Stream.runDrain,
            );

            const aAfterInterrupt = yield* orchestrator.getThreadProjection(chatA);
            const successor = aAfterInterrupt.runs[0]?.delegatedCompletion?.delivery;
            assert.equal(successor?.generation, 2);
            assert.isNumber(successor?.claimedOrder);
            assert.isAbove(successor!.claimedOrder!, bClaimOrder!);

            // Before wake creation, SQL must NOT count A's newer gen 2 successor ahead of B.
            assert.equal(
              yield* projections.countThreadsWithHeldResults({
                excluding: [],
                before: bWakeRun.id,
                limit: 10,
              }),
              0,
            );

            // Wait for A's gen 2 wake message/run to be created as well.
            const hasGen2Wake = aAfterInterrupt.runs.some(
              (run) => run.userMessageId === successor!.messageId,
            );
            if (!hasGen2Wake) {
              yield* sink
                .stream({
                  afterSequence: beforeInterrupt,
                  threadId: chatA,
                  eventType: "run.created",
                })
                .pipe(
                  Stream.filter(
                    ({ event }) =>
                      event.type === "run.created" &&
                      event.payload.userMessageId === successor!.messageId,
                  ),
                  Stream.take(1),
                  Stream.runDrain,
                );
            }
            const aGen2Wake = (yield* orchestrator.getThreadProjection(chatA)).runs.find(
              (run) => run.userMessageId === successor!.messageId,
            )!;
            assert.equal(aGen2Wake.resultArrivalOrder, successor!.claimedOrder);
            assert.isAbove(aGen2Wake.resultArrivalOrder!, bWakeRun.resultArrivalOrder!);

            return {
              chatA,
              chatB,
              bWakeRunId: bWakeRun.id,
              bClaimOrder: bClaimOrder!,
              successorMessageId: successor!.messageId,
            };
          },
        ).pipe(Effect.provide(layerMachine(1, { databaseLayer: sharedDatabase })));

        // Phase 2: Across a server restart on the same database, B still wins the single seat
        // ahead of A's gen 2 successor.
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const queue = yield* RepoCapWakeQueue.make;
          const aProjection = yield* orchestrator.getThreadProjection(chatA);
          const aGen2 = aProjection.runs.find((run) => run.userMessageId === successorMessageId)!;
          const bProjection = yield* orchestrator.getThreadProjection(chatB);
          const bWake = bProjection.runs.find((run) => run.id === bWakeRunId)!;
          assert.isAbove(aGen2.resultArrivalOrder!, bClaimOrder);
          assert.equal(bWake.resultArrivalOrder, bClaimOrder);

          // If A's gen 2 wake was active or queued, put both in their held repo-cap state as after
          // a restart with a single free seat and verify B starts first.
          if (bWake.status === "queued" && aGen2.status === "queued") {
            yield* orchestrator.resumeQueuedRuns;
            yield* queue.queueChanged;
          }
          assert.deepEqual(yield* activeChats([chatA, chatB]), [chatB]);
        }).pipe(Effect.provide(layerMachine(1, { databaseLayer: sharedDatabase })));
      }),
    ).pipe(withIsolatedMachineChecks),
);

it.effect(
  "uses indexed message-to-run lookup for pending-claim wake checks independent of completed run history",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;

      const chat = yield* chatWaitingForCommand("claim-indexed-lookup");
      const baseRun = (yield* orchestrator.getThreadProjection(chat)).runs[0]!;
      // Seed 150 completed historical runs on the same chat.
      yield* sink.write({
        events: Array.from({ length: 150 }, (_, idx) => {
          const histRunId = RunId.make(`run:claim-history:${idx}`);
          return {
            id: EventId.make(`event:claim-history:${idx}`),
            type: "run.created" as const,
            threadId: chat,
            runId: histRunId,
            occurredAt: now,
            payload: {
              ...baseRun,
              id: histRunId,
              ordinal: idx + 10,
              userMessageId: MessageId.make(`message:claim-history:${idx}`),
              status: "completed" as const,
              startedAt: now,
              completedAt: now,
            },
          };
        }),
      });
      // Seed an open pending claim without a wake run yet.
      const pendingMessageId = MessageId.make("message:claim-pending-indexed");
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:claim-pending-indexed"),
            type: "run.delegated-completion-updated",
            threadId: chat,
            runId: baseRun.id,
            occurredAt: now,
            payload: {
              runId: baseRun.id,
              delegatedCompletion: {
                disposition: "open",
                nextGeneration: 2,
                delivery: {
                  generation: 1,
                  messageId: pendingMessageId,
                  taskIds: [(yield* orchestrator.getThreadProjection(chat)).subagents[0]!.id],
                  claimedOrder: 999,
                },
              },
            },
          },
        ],
      });

      const statements: Array<string> = [];
      const tracer = Tracer.make({
        span: (options) => {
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
      const countPending = yield* projections
        .countThreadsWithHeldResults({ excluding: [], limit: 10 })
        .pipe(Effect.withTracer(tracer));
      assert.equal(countPending, 1);

      const countQuery = statements.find((statement) =>
        statement.includes("delegatedCompletion.delivery"),
      );
      assert.isDefined(countQuery);
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${countQuery}`,
      );
      const details = plan.map((row) => row.detail).join(" | ");
      assert.include(details, "orchestration_v2_projection_messages");
      assert.notInclude(
        details,
        "SEARCH wake USING INDEX orchestration_v2_projection_runs_thread_ordinal_idx",
      );
      assert.notInclude(details, "SCAN wake");

      // Once the wake message + wake run exist, the pending-claim branch no longer double-counts it.
      const wakeRunId = RunId.make("run:claim-pending-indexed-wake");
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:claim-pending-indexed-msg"),
            type: "message.updated",
            threadId: chat,
            runId: wakeRunId,
            occurredAt: now,
            payload: {
              id: pendingMessageId,
              threadId: chat,
              runId: wakeRunId,
              nodeId: baseRun.rootNodeId,
              role: "user",
              text: "Completed background command",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
              updatedAt: now,
              delegatedCompletion: {
                parentRunId: baseRun.id,
                generation: 1,
                taskIds: [(yield* orchestrator.getThreadProjection(chat)).subagents[0]!.id],
              },
            },
          },
          {
            id: EventId.make("event:claim-pending-indexed-wake"),
            type: "run.created",
            threadId: chat,
            runId: wakeRunId,
            occurredAt: now,
            payload: {
              ...baseRun,
              id: wakeRunId,
              ordinal: 200,
              userMessageId: pendingMessageId,
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          },
        ],
      });
      assert.equal(yield* projections.countThreadsWithHeldResults({ excluding: [], limit: 10 }), 0);
    }).pipe(
      Effect.provide(layerMachine(1, { runContinuationWorker: false })),
      withIsolatedMachineChecks,
    ),
);
