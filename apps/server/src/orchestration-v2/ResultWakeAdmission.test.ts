import { assert, it } from "@effect/vitest";
import { CommandId, EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as UpdateDrain from "../cloud/updateDrain.ts";
import { withIsolatedMachineChecks } from "../peer/MachinePlacement.testkit.ts";
import * as RepoConcurrencyAdmission from "../peer/RepoConcurrencyAdmission.ts";
import * as RepoWorktreeCapacity from "../peer/RepoWorktreeCapacity.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as RepoCapWakeQueue from "./RepoCapWakeQueue.ts";
import { isActiveRun } from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const projectId = ProjectId.make("project:result-wake");
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process is needed to admit a result"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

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
}

/** The store, the result worker, the wake queue and the seat count of one machine, all real. */
const layerMachine = (seats: number, machine: Machine = {}) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerProjections = ProjectionStore.layer.pipe(Layer.provide(layerDatabase));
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
    layerProjections,
    ProviderReplayHarness.layerWithRegistry(
      { name: "result-wake-admission" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false, runContinuationWorker: true },
    ),
  ).pipe(Layer.provideMerge(layerAdmission), Layer.provideMerge(UpdateDrain.layer));
};

const send = Effect.fn("test.resultWake.send")(function* (
  threadId: ThreadId,
  name: string,
  sender: "person" | "agent at a full machine",
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`command:send:${name}`),
    threadId,
    messageId: MessageId.make(`message:${name}`),
    text: `Work on ${name}`,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    modelSelection,
    ...(sender === "person"
      ? { createdBy: "user", creationSource: "web" }
      : { createdBy: "agent", creationSource: "mcp", holdForRepoCap: true }),
  });
});

const runOf = Effect.fn("test.resultWake.runOf")(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
});

const createChat = Effect.fn("test.resultWake.createChat")(function* (
  name: string,
  tags?: ReadonlyArray<string>,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make(`thread:${name}`);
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
    interactionMode: "default",
    branch: name,
    worktreePath: `/worktrees/${name}`,
    ...(tags === undefined ? {} : { tags }),
  });
  return threadId;
});

/** A chat whose turn runs, as a person starts it. */
const runningChat = Effect.fn("test.resultWake.runningChat")(function* (
  name: string,
  tags?: ReadonlyArray<string>,
) {
  const threadId = yield* createChat(name, tags);
  yield* send(threadId, name, "person");
  return threadId;
});

const endTurn = Effect.fn("test.resultWake.endTurn")(function* (threadId: ThreadId) {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const run = yield* runOf(threadId);
  yield* sink.write({
    events: [
      {
        id: EventId.make(`event:end:${run.id}`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", startedAt: now, completedAt: now },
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
  tags?: ReadonlyArray<string>,
) {
  const threadId = yield* runningChat(name, tags);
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
  yield* TestClock.adjust("1 millis");
});

const running = Effect.fn("test.resultWake.running")(function* (threads: ReadonlyArray<ThreadId>) {
  const runs = yield* Effect.forEach(threads, (threadId) =>
    runOf(threadId).pipe(Effect.map((run) => ({ threadId, run }))),
  );
  return runs.filter(({ run }) => isActiveRun(run)).map(({ threadId }) => threadId);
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
      assert.deepEqual(yield* running(everyChat), [...others, ...arrival.slice(0, 3)]);

      // The queue is made after the results were held, as it is after a restart.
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
      assert.isFalse(yield* queue.isWaiting);
    }).pipe(Effect.provide(layerMachine(9)), withIsolatedMachineChecks),
);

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
    assert.deepEqual(yield* running([busy, reviewer]), [busy, reviewer]);
  }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

it.effect("a result for a chat whose turn runs joins that turn's chat without a seat", () =>
  Effect.gen(function* () {
    const waiting = yield* chatWaitingForCommand("busy-again");
    yield* send(waiting, "busy-again-person", "person");
    const [person] = [yield* runOf(waiting)];
    yield* endCommand(waiting);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { runs } = yield* orchestrator.getThreadProjection(waiting);
    assert.deepEqual(
      runs.filter(isActiveRun).map((run) => run.id),
      [person!.id],
    );
    assert.isFalse(runs.some((run) => run.queueHeldByRepoCap === true));
  }).pipe(Effect.provide(layerMachine(1)), withIsolatedMachineChecks),
);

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
    const sink = yield* EventSink.EventSinkV2;
    const claimed = yield* chatWaitingForCommand("claimed");
    const next = yield* chatWaitingForCommand("next");
    const busy = yield* runningChat("busy");
    yield* endCommand(claimed);
    yield* endCommand(next);
    const claim = Effect.fnUntraced(function* (isClaimed: boolean) {
      const { repoCapStartedByPerson: _, ...run } = yield* runOf(claimed);
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:claim:${run.id}:${isClaimed}`),
            type: "run.updated",
            threadId: claimed,
            runId: run.id,
            occurredAt: yield* DateTime.now,
            payload: { ...run, ...(isClaimed ? { repoCapStartedByPerson: true } : {}) },
          },
        ],
      });
    });
    yield* claim(true);
    yield* endTurn(busy);

    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;
    const chats = [claimed, next, busy];
    assert.deepEqual(yield* running(chats), [next]);
    yield* endTurn(next);
    yield* queue.queueChanged;
    assert.deepEqual(yield* running(chats), []);
    assert.isTrue((yield* admission.check({ projectId })).allowed);

    yield* claim(false);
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
