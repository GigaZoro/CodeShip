import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as UpdateDrain from "../cloud/updateDrain.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  CONTINUE_PROMPT,
  restartContinuationRun,
  continueRestartedRun,
  RestartResumeRequest,
  restartResumeRun,
  restartRetryRun,
} from "./RestartContinuation.ts";
import {
  cancelledRosterTaskWork,
  continuationStartRetryDelayMs,
  latestStartedRun,
  restartCancelledBackgroundWorkNote,
  restartRetryDelivery,
  restartRetryNoticeId,
} from "./RestartBackgroundNote.ts";
import { hasConfirmedProviderStart } from "./QueuedRunOrder.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";

const threadId = ThreadId.make("thread:restart");
const runId = RunId.make("run:restart");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const providerThreadId = ProviderThreadId.make("provider-thread:restart");
const sessionId = ProviderSessionId.make("session:restart");
const attemptId = RunAttemptId.make("attempt:restart");
const scratchProjectId = ProjectId.make("project:scratch");
const now = DateTime.makeUnsafe("2026-10-03T12:00:00.000Z");

function makeProjection() {
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("restart-project"),
      providerInstanceId: instanceId,
      archivedAt: null,
      deletedAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
    },
    runs: [
      {
        id: runId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-6" },
        providerThreadId,
        activeAttemptId: attemptId,
        status: "running",
        requestedAt: now,
        completedAt: null,
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        appThreadId: threadId,
        ownerNodeId: null,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: sessionId,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        status: "active",
      },
    ],
    providerSessions: [
      { id: sessionId, driver, providerInstanceId: instanceId, status: "running" },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("turn:restart"),
        providerThreadId,
        runAttemptId: attemptId,
        status: "running",
      },
    ],
    runtimeRequests: [],
    attempts: [],
    nodes: [],
    subagents: [],
    messages: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
}

// A delegated chat on the VPS was cut mid-turn and never resumed: its parent's recovery ran first
// and set the chat's provider thread idle (ProjectionStore.test.ts keeps the parent away from it).
it("resumes a delegated chat's cut run only while its provider thread is still active", () => {
  const projection = makeProjection();
  const delegated = {
    ...projection,
    thread: {
      ...projection.thread,
      lineage: { parentThreadId: ThreadId.make("thread:parent"), relationshipToParent: "subagent" },
    },
  } as OrchestrationV2ThreadProjection;
  const resetByParent = {
    ...delegated,
    providerThreads: [{ ...delegated.providerThreads[0]!, status: "idle" }],
  } as OrchestrationV2ThreadProjection;
  assert.equal(restartResumeRun(delegated, now)?.id, runId);
  assert.isUndefined(restartResumeRun(resetByParent, now));
});

it("requires matching saved native state for an unfinished root run", () => {
  const projection = makeProjection();
  assert.equal(restartContinuationRun(projection, now)?.id, runId);
  for (const invalid of [
    { ...projection, thread: { ...projection.thread, archivedAt: {} } },
    { ...projection, thread: { ...projection.thread, deletedAt: {} } },
    {
      ...projection,
      thread: { ...projection.thread, providerInstanceId: ProviderInstanceId.make("other") },
    },
    {
      ...projection,
      providerThreads: [{ ...projection.providerThreads[0]!, nativeThreadRef: null }],
    },
    {
      ...projection,
      providerSessions: [
        {
          ...projection.providerSessions[0]!,
          providerInstanceId: ProviderInstanceId.make("other"),
        },
      ],
    },
    { ...projection, providerTurns: [] },
    ...[
      "queued",
      "preparing",
      "starting",
      "waiting",
      "completed",
      "cancelled",
      "failed",
      "interrupted",
    ].map((status) => ({ ...projection, runs: [{ ...projection.runs[0]!, status }] })),
  ])
    assert.isUndefined(restartContinuationRun(invalid as OrchestrationV2ThreadProjection, now));
});

it("continues a live turn whose session the adapter never marked running", () => {
  const projection = makeProjection();
  const withSessionStatus = (status: string) =>
    ({
      ...projection,
      providerSessions: [{ ...projection.providerSessions[0]!, status }],
    }) as OrchestrationV2ThreadProjection;
  for (const status of ["starting", "ready", "running", "waiting"])
    assert.equal(restartContinuationRun(withSessionStatus(status), now)?.id, runId, status);
  for (const status of ["stopped", "error"])
    assert.isUndefined(restartContinuationRun(withSessionStatus(status), now), status);
});

it.effect("recovers an admitted continuation after another crash before provider start", () =>
  Effect.gen(function* () {
    const projection = makeProjection();
    const starting = {
      ...projection,
      runs: [
        {
          ...projection.runs[0]!,
          status: "starting" as const,
          restartContinuationOfRunId: RunId.make("run:previous-crash"),
        },
      ],
      providerThreads: [{ ...projection.providerThreads[0]!, status: "idle" as const }],
      providerSessions: [{ ...projection.providerSessions[0]!, status: "stopped" as const }],
      providerTurns: [],
    };
    assert.equal(restartContinuationRun(starting, now)?.id, runId);

    // Marked running, but the provider never accepted its prompt.
    const running = {
      ...projection,
      runs: [
        { ...projection.runs[0]!, restartContinuationOfRunId: RunId.make("run:previous-crash") },
      ],
      providerTurns: [],
    } as unknown as OrchestrationV2ThreadProjection;
    const commits: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0][] = [];
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ThreadCommandExecutor.layer,
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(running),
            getThreadRecords: () => Effect.succeed(running),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            commitCommand: (input) =>
              Effect.sync(() => {
                commits.push(input);
                return { committed: true, cancelledEffectCount: 0 } as never;
              }),
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            get: () => Effect.succeedNone,
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );
    yield* recovery.reconcile("startup");
    assert.deepEqual(
      commits.flatMap((commit) => commit.effects.map((effect) => effect.request)),
      [{ type: "provider-runtime.continue", sourceRunId: runId, processLossCount: 1 }],
    );
  }),
);

it("continues a settled root run for background work it recorded, only while its session lives", () => {
  const projection = makeProjection();
  const settled = (input: {
    readonly kind: "shell" | "task";
    readonly session: "ready" | "stopped";
    readonly status: "completed" | "waiting";
    readonly projectId: typeof scratchProjectId;
  }) => ({
    ...projection,
    thread: { ...projection.thread, projectId: input.projectId },
    runs: [
      {
        ...projection.runs[0]!,
        status: input.status,
        restartCancelledBackgroundWork: [{ kind: input.kind, label: "sleep 25" }],
      },
    ],
    providerThreads: [{ ...projection.providerThreads[0]!, status: "idle" as const }],
    providerSessions: [{ ...projection.providerSessions[0]!, status: input.session }],
    providerTurns: [],
  });
  for (const projectId of [scratchProjectId, projection.thread.projectId])
    for (const status of ["completed", "waiting"] as const)
      for (const [kind, session, continues] of [
        ["task", "ready", true],
        ["task", "stopped", false],
        ["shell", "ready", false],
        ["shell", "stopped", false],
      ] as const)
        assert.equal(
          restartContinuationRun(settled({ kind, session, status, projectId }), now)?.id,
          continues ? runId : undefined,
          `${status} kind=${kind} session=${session}`,
        );
});

it.effect.each([
  ["completed", "background_task"],
  ["waiting", "background_task"],
  ["cancelled", "background_task"],
  ["completed", "command"],
  ["completed", "monitor"],
] as const)(
  "wakes a %s run whose awaited %s the restart cancelled, with the note as its prompt",
  ([status, kind]) =>
    Effect.gen(function* () {
      const base = makeProjection();
      const work = [
        cancelledRosterTaskWork({
          kind,
          taskId: "landing",
          description: "Finish landing",
          awaited: true,
        }),
        { kind: "shell" as const, label: "vp run dev" },
      ];
      const projection = {
        ...base,
        runs: [{ ...base.runs[0]!, status, restartCancelledBackgroundWork: work }],
        providerTurns: [{ ...base.providerTurns[0]!, status: "completed" }],
      } as unknown as OrchestrationV2ThreadProjection;
      const commands: Parameters<
        ThreadManagementService.ThreadManagementService["Service"]["dispatch"]
      >[0][] = [];
      yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
        Effect.provide(
          Layer.merge(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: () => Effect.succeed(projection),
              recoverDelegatedTask: () => Effect.void,
              dispatch: (command) => {
                commands.push(command);
                return Effect.succeed({} as never);
              },
            }),
            ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          ),
        ),
      );
      assert.lengthOf(commands, 1);
      const command = commands[0]!;
      assert.equal(command.type, "message.dispatch");
      if (command.type !== "message.dispatch") return;
      assert.equal(command.restartContinuationOfRunId, runId);
      assert.include(command.text, "Finish landing (id landing)");
      assert.include(command.text, "- shell: vp run dev");
    }),
);

it.effect.each([
  { told: ["id:ci"], wakes: false },
  { told: ["id:dev"], wakes: true },
] as const)(
  "leaves out of a wake what a prompt of the run already told its agent: %j",
  ({ told, wakes }) =>
    Effect.gen(function* () {
      const base = makeProjection();
      const ci = { kind: "task" as const, label: "Watch CI run 42", id: "ci" };
      const dev = { kind: "shell" as const, label: "vp run dev", id: "dev" };
      // The run started again after it recorded this work, and that prompt named part of it.
      const projection = {
        ...base,
        runs: [
          { ...base.runs[0]!, status: "completed", restartCancelledBackgroundWork: [ci, dev] },
        ],
        providerTurns: [{ ...base.providerTurns[0]!, status: "completed" }],
        attempts: [{ id: attemptId, runId, backgroundWorkNote: [{ runId, work: told }] }],
      } as unknown as OrchestrationV2ThreadProjection;
      const commands: Parameters<
        ThreadManagementService.ThreadManagementService["Service"]["dispatch"]
      >[0][] = [];
      yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
        Effect.provide(
          Layer.merge(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: () => Effect.succeed(projection),
              recoverDelegatedTask: () => Effect.void,
              dispatch: (command) => {
                commands.push(command);
                return Effect.succeed({} as never);
              },
            }),
            ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          ),
        ),
      );
      assert.deepEqual(
        commands.map((command) => (command.type === "message.dispatch" ? command.text : "")),
        wakes ? [restartCancelledBackgroundWorkNote([ci])] : [],
      );
    }),
);

it.effect.each([
  [false, undefined, false],
  [true, undefined, false],
  [false, true, false],
  [true, false, false],
  [false, false, true],
] as const)(
  "atomically records restart intent with cancellation when opt-in is %s, project override is %s and a safe update is %s",
  ([enabled, projectOverride, resumeRequested]) =>
    Effect.gen(function* () {
      let committed: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | undefined;
      const prepared: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
      const continues = resumeRequested || (projectOverride ?? enabled);
      const recovery = yield* ProviderRuntimeRecovery.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            ThreadCommandExecutor.layer,
            Layer.succeed(RestartResumeRequest, Effect.succeed(resumeRequested)),
            ServerSettings.layerTest({
              continueThreadsAfterServerUpdate: enabled,
              projectSettingsOverrides:
                projectOverride === undefined
                  ? {}
                  : {
                      [ProjectId.make("restart-project")]: {
                        continueThreadsAfterServerUpdate: projectOverride,
                      },
                    },
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: () => Effect.succeed([threadId]),
              getRuntimeRecoveryProjection: () => Effect.succeed(makeProjection()),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              lastCommittedAt: Effect.succeed(null),
              writeWithEffects: (input) =>
                Effect.sync(() => {
                  prepared.push(...input.effects);
                  return [];
                }),
              commitCommand: (input) => {
                committed = input;
                return Effect.succeed({ committed: true, cancelledEffectCount: 1 } as never);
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
      yield* recovery.prepareForShutdown;
      assert.lengthOf(prepared, continues ? 1 : 0);
      yield* recovery.reconcile("startup");
      assert.isDefined(committed);
      assert.isTrue(
        committed!.events.some(
          (event) => event.type === "run.updated" && event.payload.status === "cancelled",
        ),
      );
      assert.lengthOf(committed!.effects, continues ? 1 : 0);
      if (continues)
        assert.deepEqual(committed!.effects[0]?.request, {
          type: "provider-runtime.continue",
          sourceRunId: runId,
          processLossCount: 1,
        });
    }),
);

it.effect("lets a cut blocking delegate_task wake its parent like an async task", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    const task = (id: string, completionWake: "settled_only" | "always", status: string) => ({
      id: NodeId.make(id),
      threadId,
      runId,
      origin: "app_owned",
      childThreadId: ThreadId.make(`thread:${id}`),
      driver,
      providerInstanceId: instanceId,
      completionWake,
      status,
    });
    const projection = {
      ...base,
      subagents: [
        task("task:waited", "settled_only", "running"),
        task("task:async", "always", "running"),
        task("task:finished", "settled_only", "completed"),
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    let committed: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | undefined;
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ThreadCommandExecutor.layer,
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            commitCommand: (input) => {
              committed = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );
    yield* recovery.reconcile("startup");
    const upgraded = (committed?.events ?? []).flatMap((event) =>
      event.type === "subagent.updated" ? [event.payload] : [],
    );
    assert.deepEqual(
      upgraded.map((row) => ({ id: row.id, completionWake: row.completionWake })),
      [{ id: NodeId.make("task:waited"), completionWake: "always" }],
    );
  }),
);

it.effect.each(["running", "waiting"])(
  "wakes a %s run to restart the native subagent it waited on",
  (status) =>
    Effect.gen(function* () {
      const base = makeProjection();
      const item = (id: string, extra: Record<string, unknown>) => ({
        id,
        threadId,
        runId,
        nodeId: null,
        status: "running",
        ...extra,
      });
      const projection = {
        ...base,
        runs: [{ ...base.runs[0]!, status }],
        providerTurns: [
          { ...base.providerTurns[0]!, status: status === "waiting" ? "completed" : "running" },
        ],
        turnItems: [
          item("item:native", {
            type: "subagent",
            origin: "provider_native",
            providerThreadId: ProviderThreadId.make("provider-thread:child"),
            nativeItemRef: { driver, nativeId: "agent-1" },
            title: "Sleeper",
            childThreadId: ThreadId.make("thread:child"),
          }),
          item("item:shell", { type: "command_execution", providerThreadId, input: "ls" }),
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      let committed: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | undefined;
      const recovery = yield* ProviderRuntimeRecovery.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            ThreadCommandExecutor.layer,
            ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: () => Effect.succeed([threadId]),
              getRuntimeRecoveryProjection: () => Effect.succeed(projection),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              lastCommittedAt: Effect.succeed(null),
              commitCommand: (input) => {
                committed = input;
                return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
              },
            }),
            IdAllocator.layer,
            Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              listByCommandId: () => Effect.succeed([]),
              reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
            }),
          ),
        ),
      );
      yield* recovery.reconcile("startup");
      const work = (committed?.events ?? []).flatMap((event) =>
        event.type === "run.background-work-cancelled" ? [event.payload] : [],
      );
      assert.deepEqual(work, [
        {
          runId,
          restartCancelledBackgroundWork: [
            { kind: "subagent", label: "Sleeper (id agent-1)", id: "item:native" },
            ...(status === "waiting"
              ? [{ kind: "shell" as const, label: "ls", id: "item:shell" }]
              : []),
          ],
        },
      ]);
      assert.deepEqual(
        committed?.effects.map((effect) => effect.request),
        [{ type: "provider-runtime.continue", sourceRunId: runId, processLossCount: 1 }],
      );
    }),
);

it.effect(
  "does not duplicate delivery and yields to newer user work or opt-out unless resume was asked",
  () =>
    Effect.gen(function* () {
      let projection = makeProjection();
      projection = { ...projection, runs: [{ ...projection.runs[0]!, status: "cancelled" }] };
      const commands: Parameters<
        ThreadManagementService.ThreadManagementService["Service"]["dispatch"]
      >[0][] = [];
      const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: () => Effect.succeed(projection),
        recoverDelegatedTask: () => Effect.void,
        dispatch: (command) => {
          commands.push(command);
          if (command.type === "message.dispatch")
            projection = { ...projection, messages: [{ id: command.messageId } as never] };
          return Effect.succeed({} as never);
        },
      });
      const layerEnabled = Layer.merge(
        layerThreads,
        ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
      );
      yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
        Effect.provide(layerEnabled),
      );
      yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
        Effect.provide(layerEnabled),
      );
      assert.lengthOf(commands, 1);
      assert.match(String(commands[0]!.commandId), /run:restart$/);
      if (commands[0]!.type === "message.dispatch")
        assert.equal(commands[0]!.restartContinuationOfRunId, runId);
      projection = {
        ...projection,
        messages: [],
        runs: [
          ...projection.runs,
          {
            ...projection.runs[0]!,
            id: RunId.make("run:user-newer"),
            ordinal: 2,
            status: "completed",
          },
        ],
      };
      yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
        Effect.provide(layerEnabled),
      );
      assert.lengthOf(commands, 1);
      projection = { ...projection, runs: [projection.runs[0]!] };
      const layerOptedOut = Layer.merge(
        layerThreads,
        ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false }),
      );
      yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
        Effect.provide(layerOptedOut),
      );
      assert.lengthOf(commands, 1);
      // A safe update asked for the resume, so it outranks the opt-out.
      yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
        Effect.provide(layerOptedOut),
        Effect.provideService(RestartResumeRequest, Effect.succeed(true)),
      );
      assert.lengthOf(commands, 2);
    }),
);

it.effect("prepares no continuation for background work another provider thread launched", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    const claudeThreadId = ProviderThreadId.make("provider-thread:claude");
    const projection = {
      ...base,
      runs: [{ ...base.runs[0]!, status: "completed" }],
      providerTurns: [{ ...base.providerTurns[0]!, status: "completed" }],
      turnItems: [
        {
          id: "turn-item:claude-subagent",
          runId: RunId.make("run:claude"),
          providerThreadId: claudeThreadId,
          type: "subagent",
          status: "running",
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const writes: Parameters<EventSink.EventSinkV2["Service"]["writeWithEffects"]>[0][] = [];
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ThreadCommandExecutor.layer,
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            writeWithEffects: (input) =>
              Effect.sync(() => {
                writes.push(input);
                return [];
              }),
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({}),
        ),
      ),
    );
    yield* recovery.prepareForShutdown;
    assert.lengthOf(writes, 0);
    const ownWork = {
      ...projection,
      turnItems: [{ ...projection.turnItems[0]!, providerThreadId }],
    } as OrchestrationV2ThreadProjection;
    const ownRecovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ThreadCommandExecutor.layer,
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(ownWork),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            writeWithEffects: (input) =>
              Effect.sync(() => {
                writes.push(input);
                return [];
              }),
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({}),
        ),
      ),
    );
    yield* ownRecovery.prepareForShutdown;
    assert.lengthOf(writes, 1);
    assert.deepEqual(writes[0]!.effects[0]?.request, {
      type: "provider-runtime.continue",
      sourceRunId: runId,
      processLossCount: 0,
    });
  }),
);

const backgroundSubagent = {
  turnItem: {
    id: "turn-item:background-subagent",
    runId,
    nodeId: null,
    providerThreadId,
    providerInstanceId: instanceId,
    type: "subagent",
    subagentId: "subagent:background",
    title: "Background reviewer",
    status: "running",
  },
  work: {
    kind: "subagent" as const,
    label: "Background reviewer",
    id: "turn-item:background-subagent",
  },
};
const devServer = {
  turnItem: {
    id: "turn-item:dev-server",
    runId,
    nodeId: null,
    providerThreadId,
    providerInstanceId: instanceId,
    type: "command_execution",
    input: "vp run dev",
    status: "running",
  },
  work: { kind: "shell" as const, label: "vp run dev", id: "turn-item:dev-server" },
};

const retryDecisions = (entries: Array<unknown>, warningsOnly = false) =>
  Logger.layer([
    Logger.make(({ logLevel, message }) => {
      if (
        (!warningsOnly || logLevel === "Warn") &&
        Array.isArray(message) &&
        message[0] === "orchestration-v2.restart-retry.decision"
      )
        entries.push(message[1]);
    }),
  ]);

const unacceptedFollowUp = {
  id: RunId.make("run:follow-up"),
  ordinal: 2,
  activeAttemptId: RunAttemptId.make("attempt:follow-up"),
  userMessageId: MessageId.make("message:follow-up"),
  status: "running",
  startedAt: now,
};

it.effect.each([
  ["completed", scratchProjectId, backgroundSubagent, true, ""],
  ["waiting", ProjectId.make("restart-project"), backgroundSubagent, true, ""],
  ["completed", ProjectId.make("restart-project"), devServer, false, ""],
  ["waiting", scratchProjectId, devServer, false, ""],
  [
    "completed",
    ProjectId.make("restart-project"),
    backgroundSubagent,
    true,
    // The prompt it sends again tells the agent about the work.
    ", but first sends again a later prompt the provider never accepted",
  ],
  [
    "completed",
    ProjectId.make("restart-project"),
    backgroundSubagent,
    false,
    ", but leaves a later prompt unsent while continuing after an update is off",
  ],
] as const)(
  "cleans up background work of a $0 run in project $1 and wakes it only for awaited work$4",
  ([status, projectId, background, wakes, followUp]) =>
    Effect.gen(function* () {
      // Awaited work wakes the run unless the setting is off.
      const continues = wakes || background !== backgroundSubagent;
      const base = makeProjection();
      const projection = {
        ...base,
        thread: { ...base.thread, projectId },
        runs: [
          { ...base.runs[0]!, status },
          ...(followUp === "" ? [] : [{ ...base.runs[0]!, ...unacceptedFollowUp }]),
        ],
        providerTurns: [{ ...base.providerTurns[0]!, status: "completed" }],
        turnItems: [background.turnItem],
        subagents:
          background === backgroundSubagent
            ? [
                {
                  id: "subagent:background",
                  runId,
                  origin: "provider_native",
                  driver,
                  providerInstanceId: instanceId,
                  status: "running",
                },
              ]
            : [],
      } as unknown as OrchestrationV2ThreadProjection;
      for (const trigger of ["startup", "shutdown"] as const) {
        const commits: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0][] = [];
        const writes: Parameters<EventSink.EventSinkV2["Service"]["writeWithEffects"]>[0][] = [];
        const recovery = yield* ProviderRuntimeRecovery.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              ThreadCommandExecutor.layer,
              ServerSettings.layerTest({ continueThreadsAfterServerUpdate: continues }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getRecoveryThreadIds: () => Effect.succeed([threadId]),
                getRuntimeRecoveryProjection: () => Effect.succeed(projection),
                getThreadRecords: () => Effect.succeed(projection),
                getMessagesById: () =>
                  Effect.succeed(
                    new Map([
                      [
                        unacceptedFollowUp.userMessageId,
                        { id: unacceptedFollowUp.userMessageId, createdBy: "user" } as never,
                      ],
                    ]),
                  ),
              }),
              Layer.mock(EventSink.EventSinkV2)({
                lastCommittedAt: Effect.succeed(null),
                writeWithEffects: (input) =>
                  Effect.sync(() => {
                    writes.push(input);
                    return [];
                  }),
                commitCommand: (input) =>
                  Effect.sync(() => {
                    commits.push(input);
                    return { committed: true, cancelledEffectCount: 0 } as never;
                  }),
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
        if (trigger === "shutdown") yield* recovery.prepareForShutdown;
        const decisions: Array<unknown> = [];
        yield* recovery.reconcile(trigger).pipe(Effect.provide(retryDecisions(decisions)));
        if (followUp !== "" && !continues) {
          assert.deepEqual(decisions, [
            { threadId, sourceRunId: unacceptedFollowUp.id, reason: "disabled" },
          ]);
        }
        const recorded = [...writes.flatMap((write) => write.effects), ...commits[0]!.effects];
        // Both shutdown steps queue a prompt sent again; the outbox keeps one row per effect id.
        const queuedTwice = trigger === "shutdown" && followUp !== "";
        assert.lengthOf(recorded, !wakes ? 0 : queuedTwice ? 2 : 1);
        assert.equal(new Set(recorded.map((effect) => effect.id)).size, wakes ? 1 : 0);
        for (const effect of recorded) {
          assert.deepEqual(effect.request, {
            type: "provider-runtime.continue",
            sourceRunId: followUp === "" ? runId : unacceptedFollowUp.id,
            processLossCount: trigger === "shutdown" ? 0 : 1,
          });
        }
        assert.lengthOf(commits, 1);
        const events = commits[0]!.events;
        assert.isTrue(
          events.some(
            (event) => event.type === "turn-item.updated" && event.payload.status === "cancelled",
          ),
        );
        const note = events.find((event) => event.type === "run.background-work-cancelled");
        assert.equal(note?.runId, followUp === "" ? runId : unacceptedFollowUp.id);
        assert.deepEqual(note?.payload.restartCancelledBackgroundWork, [background.work]);
        if (followUp !== "") {
          const run = events
            .filter((event) => event.type === "run.updated")
            .find((event) => event.runId === unacceptedFollowUp.id)?.payload;
          assert.isDefined(run);
          assert.equal(run.startedAt, unacceptedFollowUp.startedAt);
          assert.isTrue(run.restartDeliveryUnconfirmed);
          assert.isFalse(hasConfirmedProviderStart([run]));
          assert.equal(latestStartedRun([run], providerThreadId)?.id, run.id);
          assert.equal(restartRetryDelivery(run, []), "unconfirmed");
          assert.equal(restartRetryDelivery({ ...run, startedAt: null }, []), "unconfirmed");
        }
        if (status === "completed")
          assert.isFalse(
            events.some((event) => event.type === "run.updated" && event.runId === runId),
          );
      }
    }),
);

it("does not wake a settled run for work left by a session that already stopped", () => {
  const base = makeProjection();
  const projection = {
    ...base,
    runs: [{ ...base.runs[0]!, status: "completed" }],
    providerThreads: [{ ...base.providerThreads[0]!, status: "idle" }],
    turnItems: [backgroundSubagent.turnItem],
  } as unknown as OrchestrationV2ThreadProjection;
  assert.equal(restartContinuationRun(projection, now)?.id, runId);
  for (const status of ["stopped", "error"])
    assert.isUndefined(
      restartContinuationRun(
        {
          ...projection,
          providerSessions: [{ ...projection.providerSessions[0]!, status }],
        } as OrchestrationV2ThreadProjection,
        now,
      ),
      status,
    );
});

it.effect("wakes a run whose subagent's own shell the restart cut, past a wake it cut first", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    const cutWake = {
      ...base.runs[0]!,
      id: RunId.make("run:wake"),
      ordinal: 2,
      status: "starting",
      startedAt: null,
    };
    const withShell = (parentTaskId?: string) =>
      ({
        ...base,
        runs: [{ ...base.runs[0]!, status: "waiting", startedAt: now }, cutWake],
        providerThreads: [
          {
            ...base.providerThreads[0]!,
            status: "idle",
            pendingBackgroundTasks: [
              {
                kind: "command",
                taskId: "shell:1",
                description: "sleep 150",
                ...(parentTaskId === undefined ? {} : { parentTaskId }),
              },
            ],
          },
        ],
        providerTurns: [{ ...base.providerTurns[0]!, status: "completed" }],
      }) as unknown as OrchestrationV2ThreadProjection;
    assert.equal(restartContinuationRun(withShell("agent:1"), now)?.id, runId);
    assert.isUndefined(restartContinuationRun(withShell(), now));

    const texts = yield* continuationTexts({
      ...base,
      runs: [
        {
          ...base.runs[0]!,
          status: "completed",
          startedAt: now,
          completedAt: now,
          restartCancelledBackgroundWork: [
            { kind: "subagent", label: "sleep 150 (subagent agent:1)", id: "agent:1" },
          ],
        },
        { ...cutWake, status: "cancelled", completedAt: now },
      ],
      providerTurns: [{ ...base.providerTurns[0]!, status: "completed" }],
    } as unknown as OrchestrationV2ThreadProjection);
    assert.lengthOf(texts, 1);
    assert.include(texts[0], "- subagent: sleep 150 (subagent agent:1)");
    const stopped = yield* continuationTexts({
      ...base,
      runs: [
        {
          ...base.runs[0]!,
          status: "completed",
          startedAt: now,
          completedAt: now,
          restartCancelledBackgroundWork: [
            { kind: "subagent", label: "sleep 150 (subagent agent:1)", id: "agent:1" },
          ],
        },
        { ...cutWake, status: "interrupted", completedAt: now },
      ],
      providerTurns: [{ ...base.providerTurns[0]!, status: "completed" }],
    } as unknown as OrchestrationV2ThreadProjection);
    assert.lengthOf(stopped, 0);
  }),
);

it.effect("does not cancel or resume a run that completes while shutdown intent commits", () =>
  Effect.gen(function* () {
    let projection = makeProjection();
    const commits: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0][] = [];
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ThreadCommandExecutor.layer,
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.sync(() => projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            writeWithEffects: (input) =>
              Effect.sync(() => {
                assert.lengthOf(input.events, 0);
                assert.equal(input.effects[0]?.request.type, "provider-runtime.continue");
                projection = {
                  ...projection,
                  runs: [{ ...projection.runs[0]!, status: "completed" }],
                };
                return [];
              }),
            commitCommand: (input) =>
              Effect.sync(() => {
                commits.push(input);
                return { committed: true, cancelledEffectCount: 0 } as never;
              }),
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
    yield* recovery.prepareForShutdown;
    yield* recovery.reconcile("shutdown");
    assert.isFalse(
      commits.some((commit) => commit.events.some((event) => event.type === "run.updated")),
    );
    let dispatched = false;
    yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(projection),
            recoverDelegatedTask: () => Effect.void,
            dispatch: () =>
              Effect.sync(() => {
                dispatched = true;
                return {} as never;
              }),
          }),
        ),
      ),
    );
    assert.isFalse(dispatched);
  }),
);

const continuationDispatches = (
  projection: OrchestrationV2ThreadProjection,
  sourceRunId: RunId = runId,
) =>
  Effect.gen(function* () {
    const dispatches: Array<Extract<OrchestrationV2Command, { type: "message.dispatch" }>> = [];
    yield* continueRestartedRun({ threadId, sourceRunId }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(projection),
            recoverDelegatedTask: () => Effect.void,
            dispatch: (command) => {
              if (command.type === "message.dispatch") dispatches.push(command);
              return Effect.succeed({} as never);
            },
          }),
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
        ),
      ),
    );
    return dispatches;
  });

it.effect.each([
  [3, "running"],
  [3, "completed"],
  [3, "waiting"],
] as const)("persists recovery after count %s and %s work", ([previousCount, status]) =>
  Effect.gen(function* () {
    const base = makeProjection();
    const source = RunId.make("run:previous-loss");
    const projection = {
      ...base,
      runs: [
        {
          ...base.runs[0]!,
          status,
          restartContinuationOfRunId: source,
          requestedAt: DateTime.subtract(now, { minutes: 22 }),
        },
      ],
      providerTurns: [
        { ...base.providerTurns[0]!, status: status === "running" ? "running" : "completed" },
      ],
      turnItems: status === "running" ? [] : [backgroundSubagent.turnItem],
    } as unknown as OrchestrationV2ThreadProjection;
    const commits: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0][] = [];
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ThreadCommandExecutor.layer,
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            commitCommand: (input) => {
              commits.push(input);
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            get: (id) => {
              return Effect.succeed(
                id === `effect:restart-continuation:${source}`
                  ? Option.some({
                      request: {
                        type: "provider-runtime.continue",
                        sourceRunId: source,
                        processLossCount: previousCount,
                      },
                    } as EffectOutbox.OrchestrationEffectV2)
                  : Option.none(),
              );
            },
            listByCommandId: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );
    yield* recovery.reconcile("startup");
    assert.deepEqual(commits[0]?.effects[0]?.request, {
      type: "provider-runtime.continue",
      sourceRunId: runId,
      processLossCount: status === "running" ? previousCount + 1 : 1,
    });
  }),
);

const continuationTexts = (projection: OrchestrationV2ThreadProjection) =>
  continuationDispatches(projection).pipe(
    Effect.map((dispatches) => dispatches.map((command) => command.text)),
  );

const cutMidTurn = (extra: Record<string, unknown> = {}) => {
  const base = makeProjection();
  return {
    ...base,
    runs: [
      {
        ...base.runs[0]!,
        status: "cancelled",
        completedAt: now,
        userMessageId: MessageId.make("message:user"),
        ...extra,
      },
    ],
    providerTurns: [{ ...base.providerTurns[0]!, status: "cancelled" }],
  } as unknown as OrchestrationV2ThreadProjection;
};

const queuedFollowUp = {
  id: RunId.make("run:queued"),
  ordinal: 2,
  providerInstanceId: instanceId,
  providerThreadId,
  status: "queued",
  queueHeld: true,
};

it.effect("continues a cut run past queued follow-ups, which stay held", () =>
  Effect.gen(function* () {
    const live = makeProjection();
    assert.equal(
      restartContinuationRun(
        {
          ...live,
          runs: [...live.runs, queuedFollowUp],
        } as unknown as OrchestrationV2ThreadProjection,
        now,
      )?.id,
      runId,
    );
    const cut = cutMidTurn();
    const texts = yield* continuationTexts({
      ...cut,
      runs: [...cut.runs, queuedFollowUp],
    } as unknown as OrchestrationV2ThreadProjection);
    assert.deepEqual(texts, [
      "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.",
    ]);
  }),
);

it.effect("names the calls the restart cut when it continues the turn", () =>
  Effect.gen(function* () {
    const item = (id: string, type: string, completedAt: DateTime.Utc, fields: object) => ({
      id,
      runId,
      nodeId: null,
      providerThreadId,
      type,
      status: "cancelled",
      title: null,
      completedAt,
      nativeItemRef: { nativeId: id },
      ...fields,
    });
    const reviewer = { kind: "subagent" as const, label: "Review (id toolu_1)", id: "item:review" };
    const devServer = {
      kind: "shell" as const,
      label: "vp run dev (id bdev1)",
      id: "bdev1",
      nativeItemId: "toolu_dev",
    };
    const texts = yield* continuationTexts({
      ...cutMidTurn({ restartCancelledBackgroundWork: [reviewer, devServer] }),
      turnItems: [
        // Its own note already names the subagent and the background command the restart cut.
        item("item:review", "subagent", now, { origin: "provider_native", title: "Review" }),
        item("item:dev", "command_execution", now, {
          input: "vp run dev",
          nativeItemRef: { nativeId: "toolu_dev" },
        }),
        item("item:bash", "command_execution", now, { input: "vp run typecheck" }),
        item("item:edit", "file_change", now, { fileName: "src/a.ts" }),
        // The agent saw this one end before the restart.
        item("item:earlier", "command_execution", DateTime.subtract(now, { minutes: 1 }), {
          input: "rm -rf dist",
        }),
        item("item:answer", "assistant_message", now, {}),
        item("item:landing", "system_notice", now, {
          status: "completed",
          awaitedTaskId: "b-landing",
          message: "b-landing completed with exit code 0 at abcdef12",
        }),
      ],
    } as unknown as OrchestrationV2ThreadProjection);
    assert.deepEqual(texts, [
      [
        restartCancelledBackgroundWorkNote([reviewer, devServer]),
        "Note: the restart stopped these tool calls of your last turn before they reported a result. Some may have run in part and some may never have started, so check each one before you run it again:\n- shell: vp run typecheck\n- task: src/a.ts",
        "These awaited tasks already reported before the restart:\nb-landing completed with exit code 0 at abcdef12",
        CONTINUE_PROMPT,
      ].join("\n\n"),
    ]);
  }),
);

it.effect("continues a resumed queued run that ran after an earlier continuation", () =>
  Effect.gen(function* () {
    const finishedContinuation = {
      id: RunId.make("run:earlier-continuation"),
      ordinal: 3,
      providerInstanceId: instanceId,
      providerThreadId,
      status: "completed",
      completedAt: DateTime.makeUnsafe("2026-10-03T10:00:00.000Z"),
    };
    const live = makeProjection();
    assert.equal(
      restartContinuationRun(
        {
          ...live,
          runs: [...live.runs, finishedContinuation],
        } as unknown as OrchestrationV2ThreadProjection,
        now,
      )?.id,
      runId,
    );
    const cut = cutMidTurn({ completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00.000Z") });
    const texts = yield* continuationTexts({
      ...cut,
      runs: [...cut.runs, finishedContinuation],
    } as unknown as OrchestrationV2ThreadProjection);
    assert.deepEqual(texts, [
      "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.",
    ]);
  }),
);

it.effect("tells a resumed parent the ids of the delegated tasks its cut turn started", () =>
  Effect.gen(function* () {
    const texts = yield* continuationTexts({
      ...cutMidTurn(),
      subagents: [
        {
          id: NodeId.make("node:delegated-task:cut"),
          runId,
          origin: "app_owned",
          childThreadId: ThreadId.make("thread:delegated-task:cut"),
          title: "Fix the build",
          prompt: "Fix the failing build.",
          status: "running",
        },
        {
          id: NodeId.make("node:native"),
          runId,
          origin: "provider_native",
          childThreadId: null,
          title: "Explore",
          prompt: "Explore.",
          status: "running",
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection);
    assert.deepEqual(texts, [
      `Note: that turn started these delegated tasks. Use their ids with task_status or task_cancel instead of delegating them again:\n- Fix the build: taskId node:delegated-task:cut, childThreadId thread:delegated-task:cut, running\n\n${CONTINUE_PROMPT}`,
    ]);
  }),
);

it("backs off twice from a continuation the provider never took, then lets it fail", () => {
  const base = makeProjection();
  const failedStart = (id: string, of: RunId) => ({
    ...base.runs[0]!,
    id: RunId.make(id),
    activeAttemptId: RunAttemptId.make(`attempt:${id}`),
    status: "failed" as const,
    restartContinuationOfRunId: of,
  });
  const first = failedStart("run:retry-1", runId);
  const second = failedStart("run:retry-2", first.id);
  const third = failedStart("run:retry-3", second.id);
  const projection = (failureClass = "provider_error", providerTurns = base.providerTurns) =>
    ({
      runs: [{ ...base.runs[0]!, status: "cancelled" }, first, second, third],
      providerTurns,
      turnItems: [first, second, third].map((run) => ({
        id: `error:${run.id}`,
        type: "error",
        status: "failed",
        runId: run.id,
        nodeId: run.rootNodeId,
        ordinal: 1,
        updatedAt: now,
        failure: { class: failureClass, message: "Failed.", code: null, retryable: null },
      })),
    }) as unknown as Parameters<typeof continuationStartRetryDelayMs>[1];
  assert.deepEqual(
    [first, second, third].map((run) => continuationStartRetryDelayMs(run, projection())),
    [60_000, 180_000, undefined],
  );
  for (const failureClass of ["usage_limit", "permission_error", "validation_error"])
    assert.isUndefined(continuationStartRetryDelayMs(first, projection(failureClass)));
  // Once the provider took the prompt, starting again would repeat the turn.
  assert.isUndefined(
    continuationStartRetryDelayMs(
      first,
      projection("provider_error", [
        { ...base.providerTurns[0]!, runAttemptId: first.activeAttemptId, status: "failed" },
      ] as never),
    ),
  );
});

it.effect("continues again after a continuation fails before its prompt", () =>
  Effect.gen(function* () {
    const cut = cutMidTurn();
    const failedStart = {
      ...cut.runs[0]!,
      id: RunId.make("run:failed-start"),
      ordinal: 2,
      activeAttemptId: RunAttemptId.make("attempt:failed-start"),
      status: "failed",
      restartContinuationOfRunId: runId,
    };
    const dispatches = yield* continuationDispatches(
      { ...cut, runs: [...cut.runs, failedStart] } as unknown as OrchestrationV2ThreadProjection,
      failedStart.id,
    );
    assert.deepEqual(
      dispatches.map((command) => command.restartContinuationOfRunId),
      [failedStart.id],
    );
  }),
);

it.effect.each([
  ["running", null, 0],
  ["completed", "Done.", 1],
] as const)(
  "a parent's Stop on the task's run blocks the child only while the task is %s",
  ([status, result, expected]) =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:parent");
      const parentRunId = RunId.make("run:parent");
      const taskId = NodeId.make("node:task");
      const cut = cutMidTurn();
      const child = {
        ...cut,
        thread: {
          ...cut.thread,
          lineage: { parentThreadId, relationshipToParent: "subagent" },
          forkedFrom: { type: "node", nodeId: taskId },
        },
      } as unknown as OrchestrationV2ThreadProjection;
      const parent = {
        thread: { id: parentThreadId },
        subagents: [{ id: taskId, runId: parentRunId, origin: "app_owned", status, result }],
        turnItems: [{ id: "turn-item:stop", runId: parentRunId, type: "run_interrupt_request" }],
      };
      let dispatched = 0;
      yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
        Effect.provide(
          Layer.merge(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: (id) =>
                Effect.succeed((id === parentThreadId ? parent : child) as never),
              recoverDelegatedTask: () => Effect.void,
              dispatch: () =>
                Effect.sync(() => {
                  dispatched += 1;
                  return {} as never;
                }),
            }),
            ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          ),
        ),
      );
      assert.equal(dispatched, expected);
    }),
);

it.effect("does not continue a run the user asked to stop before the restart", () =>
  Effect.gen(function* () {
    const texts = yield* continuationTexts({
      ...cutMidTurn(),
      turnItems: [{ id: "turn-item:interrupt", runId, type: "run_interrupt_request" }],
    } as unknown as OrchestrationV2ThreadProjection);
    assert.deepEqual(texts, []);
  }),
);

it.effect("continues a /compact with what it owes but never repeats a /logout", () =>
  Effect.gen(function* () {
    for (const [text, expected] of [
      [" /COMPACT ", ["/compact"]],
      [" /LOGOUT ", []],
    ] satisfies ReadonlyArray<readonly [string, Array<string>]>) {
      const texts = yield* continuationTexts({
        ...cutMidTurn(),
        messages: [{ id: MessageId.make("message:user"), role: "user", text, attachments: [] }],
      } as unknown as OrchestrationV2ThreadProjection);
      assert.deepEqual(texts, expected, text);
    }
    const texts = yield* continuationTexts({
      ...cutMidTurn(),
      messages: [
        {
          id: MessageId.make("message:user"),
          role: "user",
          text: "/compact later",
          attachments: [],
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection);
    assert.deepEqual(texts, [CONTINUE_PROMPT]);
    // A compaction that finished still owes the note of the background work it lost afterwards.
    const lost = [{ kind: "task" as const, label: "build" }];
    const settled = makeProjection();
    for (const [text, expected] of [
      ["/compact", [restartCancelledBackgroundWorkNote(lost)]],
      ["/logout", []],
    ] satisfies ReadonlyArray<readonly [string, Array<string>]>) {
      const texts = yield* continuationTexts({
        ...settled,
        runs: [
          {
            ...settled.runs[0]!,
            status: "completed",
            completedAt: now,
            userMessageId: MessageId.make("message:user"),
            restartCancelledBackgroundWork: lost,
          },
        ],
        providerTurns: [{ ...settled.providerTurns[0]!, status: "completed" }],
        messages: [{ id: MessageId.make("message:user"), role: "user", text, attachments: [] }],
      } as unknown as OrchestrationV2ThreadProjection);
      assert.deepEqual(texts, expected, text);
    }
  }),
);

it.effect(
  "carries the note forward when its continuation was cut before reaching the provider",
  () =>
    Effect.gen(function* () {
      const base = makeProjection();
      const original = {
        ...base.runs[0]!,
        id: RunId.make("run:original"),
        status: "completed",
        activeAttemptId: RunAttemptId.make("attempt:original"),
        restartCancelledBackgroundWork: [{ kind: "shell", label: "sleep 25 && echo DONE" }],
      };
      const projection = {
        ...base,
        runs: [
          original,
          {
            ...base.runs[0]!,
            ordinal: 2,
            status: "cancelled",
            restartContinuationOfRunId: original.id,
          },
        ],
        providerTurns: [
          {
            ...base.providerTurns[0]!,
            runAttemptId: original.activeAttemptId,
            status: "completed",
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const texts = yield* continuationTexts(projection);
      assert.lengthOf(texts, 1);
      assert.include(texts[0]!, "sleep 25 && echo DONE");
      assert.notInclude(texts[0]!, "Continue where");
    }),
);

it.effect("prepares later threads' continuations when one thread fails", () =>
  Effect.gen(function* () {
    const brokenThreadId = ThreadId.make("thread:broken");
    const writes: Parameters<EventSink.EventSinkV2["Service"]["writeWithEffects"]>[0][] = [];
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ThreadCommandExecutor.layer,
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([brokenThreadId, threadId]),
            getRuntimeRecoveryProjection: (id) =>
              id === brokenThreadId
                ? Effect.fail(
                    new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId: id }),
                  )
                : Effect.succeed(makeProjection()),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            lastCommittedAt: Effect.succeed(null),
            writeWithEffects: (input) =>
              Effect.sync(() => {
                writes.push(input);
                return [];
              }),
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({}),
        ),
      ),
    );
    yield* recovery.prepareForShutdown;
    assert.deepEqual(
      writes.map((write) => write.effects[0]?.request),
      [{ type: "provider-runtime.continue", sourceRunId: runId, processLossCount: 0 }],
    );
  }),
);

// The restart keeps a question answerable by message, and the answer continues the thread. Every
// other open request expires, so the resumed agent asks again.
it.effect.each([
  ["question", "pending", "live", false],
  ["user_input", "pending", "live", true],
  ["user_input", "expired", "not_resumable", true],
  ["user_input", "cancelled", "not_resumable", true],
  ["command", "pending", "live", true],
  ["command", "expired", "not_resumable", true],
  ["user_input", "resolved", "live", true],
  ["command", "cancelled", "live", true],
  ["user_input", "pending", "message", true],
  ["dynamic_tool_call", "pending", "live", true],
  ["auth_refresh", "pending", "live", true],
] as const)(
  "a %s request that is %s with %s capability allows continuation: %s",
  ([request, status, capability, shouldContinue]) =>
    Effect.gen(function* () {
      const kind = request === "question" ? "user_input" : request;
      const questionItems =
        request === "question"
          ? [
              {
                type: "user_input_request",
                requestId: RuntimeRequestId.make("request:restart"),
                nodeId: NodeId.make("node:restart-question"),
                questions: [{ question: "Which branch?" }],
              },
            ]
          : [];
      const base = { ...makeProjection(), turnItems: questionItems };
      const runtimeRequests = [
        {
          id: RuntimeRequestId.make("request:restart"),
          nodeId: NodeId.make("node:restart-question"),
          providerTurnId: base.providerTurns[0]!.id,
          kind,
          status,
          responseCapability:
            capability === "live"
              ? { type: capability, providerSessionId: sessionId }
              : capability === "not_resumable"
                ? { type: capability, reason: "The server restarted." }
                : { type: capability },
        },
      ];
      const live = { ...base, runtimeRequests } as unknown as OrchestrationV2ThreadProjection;
      assert.equal(restartContinuationRun(live, now) !== undefined, shouldContinue);
      const cut = {
        ...cutMidTurn(),
        runtimeRequests,
        turnItems: questionItems,
      } as unknown as OrchestrationV2ThreadProjection;
      assert.lengthOf(yield* continuationTexts(cut), shouldContinue ? 1 : 0);
    }),
);

it.effect("does not wake a snoozed or settled thread, but continues once a snooze elapsed", () =>
  Effect.gen(function* () {
    const live = makeProjection();
    for (const held of [
      { snoozedUntil: DateTime.add(now, { days: 1 }) },
      { settledOverride: "settled" as const },
    ]) {
      const thread = { ...live.thread, ...held };
      assert.isUndefined(restartContinuationRun({ ...live, thread }, now));
      assert.deepEqual(yield* continuationTexts({ ...cutMidTurn(), thread }), []);
    }
    const thread = { ...live.thread, snoozedUntil: DateTime.subtract(now, { minutes: 1 }) };
    assert.equal(restartContinuationRun({ ...live, thread }, now)?.id, runId);
  }),
);

it.effect("continues a run waiting on a secret the restart closed, so the agent asks again", () =>
  Effect.gen(function* () {
    const completedAt = DateTime.makeUnsafe("2026-10-03T10:05:00.000Z");
    const secret = (secretStatus: string, at: DateTime.Utc | null) =>
      ({ type: "secret_request", runId, secretStatus, completedAt: at }) as never;
    assert.equal(
      restartContinuationRun({ ...makeProjection(), turnItems: [secret("pending", null)] }, now)
        ?.id,
      runId,
    );
    const cut = cutMidTurn({ completedAt });
    assert.lengthOf(
      yield* continuationTexts({ ...cut, turnItems: [secret("cancelled", completedAt)] }),
      1,
    );
  }),
);

it.effect.each(["completed", "failed", "interrupted"] as const)(
  "does not continue when the provider turn %s before the app run settled",
  (status) =>
    Effect.gen(function* () {
      const cut = cutMidTurn();
      assert.deepEqual(
        yield* continuationTexts({
          ...cut,
          providerTurns: [{ ...cut.providerTurns[0]!, status }],
        }),
        [],
      );
    }),
);

// A run the provider never saw starts again with its own message: no "Continue", no copy of it.
const cutBeforePrompt = (extra: Record<string, unknown> = {}) =>
  ({
    ...cutMidTurn(extra),
    providerTurns: [],
  }) as unknown as OrchestrationV2ThreadProjection;

const resumeCommands = (projection: OrchestrationV2ThreadProjection) =>
  Effect.gen(function* () {
    const commands: Array<OrchestrationV2ServerCommand> = [];
    yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(projection),
            recoverDelegatedTask: () => Effect.void,
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {} as never;
              }),
          }),
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
        ),
      ),
    );
    return { commands };
  });

it.each(["preparing", "starting", "running"] as const)(
  "starts again a run the restart cut while %s, before its provider took the prompt",
  (status) => {
    const live = makeProjection();
    const cut = {
      ...live,
      runs: [{ ...live.runs[0]!, status, startedAt: null }],
      // Before the provider created its native thread or turn.
      providerThreads: [{ ...live.providerThreads[0]!, nativeThreadRef: null, status: "idle" }],
      providerSessions: [{ ...live.providerSessions[0]!, status: "stopped" }],
      providerTurns: [],
    } as unknown as OrchestrationV2ThreadProjection;
    assert.equal(restartResumeRun(cut, now)?.id, runId);
    const unconfirmed = {
      ...cut,
      runs: [{ ...cut.runs[0]!, startedAt: now, restartDeliveryUnconfirmed: true as const }],
    };
    assert.equal(restartRetryRun(unconfirmed, now)?.id, runId);
    // An automatic start still waiting for memory keeps its place instead.
    const waiting = {
      ...cut,
      runs: [
        ...cut.runs,
        {
          ...cut.runs[0]!,
          id: RunId.make("run:waits-for-memory"),
          status: "starting",
          memoryAdmission: { waitingSince: now },
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    assert.isUndefined(restartResumeRun(waiting, now));
    for (const blocked of [
      { ...cut, thread: { ...cut.thread, archivedAt: now } },
      { ...cut, thread: { ...cut.thread, settledOverride: "settled" } },
      { ...cut, thread: { ...cut.thread, snoozedUntil: DateTime.add(now, { days: 1 }) } },
      // A restart continuation keeps its own path.
      { ...cut, runs: [{ ...cut.runs[0]!, restartContinuationOfRunId: RunId.make("run:older") }] },
      // The usage-limit worker sends a cut resume again itself.
      {
        ...cut,
        runs: [{ ...cut.runs[0]!, usageLimitContinuationOfRunId: RunId.make("run:limited") }],
      },
      // Recovery rewinds unaccepted runs, so a start left on one means a provider took a prompt.
      { ...cut, runs: [{ ...cut.runs[0]!, startedAt: now }] },
    ])
      assert.isUndefined(
        restartRetryRun(blocked as unknown as OrchestrationV2ThreadProjection, now),
      );
  },
);

it.effect(
  "dispatches automatic prepared-run.retry without blocking an EffectWorker fiber during an active UpdateDrain",
  () =>
    Effect.gen(function* () {
      const { commands } = yield* UpdateDrain.whileDraining(
        resumeCommands(
          cutBeforePrompt({ workspacePreparation: { type: "worktree", baseRef: "main" } }),
        ),
        "automatic",
      ).pipe(Effect.provide(UpdateDrain.layer));
      assert.deepEqual(commands, [
        {
          type: "prepared-run.retry",
          automatic: true,
          commandId: CommandId.make(`command:restart-retry:${runId}:1`),
          threadId,
          runId,
        },
      ]);
    }),
);

it.effect(
  "sends the original message again instead of continuing a run the provider never saw",
  () =>
    Effect.gen(function* () {
      const { commands } = yield* resumeCommands(
        cutBeforePrompt({ workspacePreparation: { type: "worktree", baseRef: "main" } }),
      );
      assert.deepEqual(commands, [
        {
          type: "prepared-run.retry",
          automatic: true,
          commandId: CommandId.make(`command:restart-retry:${runId}:1`),
          threadId,
          runId,
        },
      ]);
    }),
);

it.effect.each(["queued", "stopped", "settled"] as const)(
  "logs one restart retry decision when the delegate is %s",
  (reason) =>
    Effect.gen(function* () {
      const cut = cutBeforePrompt({ startedAt: null, cancelledByRestart: true });
      const decisions: Array<unknown> = [];
      yield* resumeCommands({
        ...cut,
        thread: { ...cut.thread, settledOverride: reason === "settled" ? "settled" : null },
        turnItems:
          reason === "stopped" ? [{ id: "stop", runId, type: "run_interrupt_request" }] : [],
      } as unknown as OrchestrationV2ThreadProjection).pipe(
        Effect.provide(retryDecisions(decisions)),
      );
      assert.deepEqual(decisions, [{ threadId, sourceRunId: runId, reason }]);
    }),
);

it.effect("stops starting a run again after three restarts in five minutes", () =>
  Effect.gen(function* () {
    const notices = (minutesBefore: number) =>
      [1, 2, 3].map((ordinal) => ({
        id: restartRetryNoticeId(runId, ordinal, ordinal === 2 ? "unconfirmed" : "unsent"),
        type: "system_notice",
        runId,
        updatedAt: DateTime.subtract(now, { minutes: minutesBefore }),
      }));
    const warnings: Array<unknown> = [];
    const looping = yield* resumeCommands({
      ...cutBeforePrompt({ completedAt: now }),
      turnItems: notices(1),
    } as unknown as OrchestrationV2ThreadProjection).pipe(
      Effect.provide(retryDecisions(warnings, true)),
    );
    assert.deepEqual(warnings, [{ threadId, sourceRunId: runId, reason: "restart-limit" }]);
    assert.deepEqual(looping.commands, []);
    const later = yield* resumeCommands({
      ...cutBeforePrompt({ completedAt: now }),
      turnItems: notices(30),
    } as unknown as OrchestrationV2ThreadProjection);
    assert.deepEqual(
      later.commands.map((command) => command.commandId),
      [CommandId.make(`command:restart-retry:${runId}:4`)],
    );
  }),
);

it.effect("does not start again a run the user stopped before the restart", () =>
  Effect.gen(function* () {
    const { commands } = yield* resumeCommands({
      ...cutBeforePrompt(),
      turnItems: [{ id: "turn-item:interrupt", runId, type: "run_interrupt_request" }],
    } as unknown as OrchestrationV2ThreadProjection);
    assert.deepEqual(commands, []);
  }),
);

it.effect("prepares independent continuations together and waits for durable writes", () =>
  Effect.gen(function* () {
    const bothReading = yield* Deferred.make<void>();
    const bothWriting = yield* Deferred.make<void>();
    const committed = yield* Deferred.make<void>();
    let reads = 0;
    let writes = 0;
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ThreadCommandExecutor.layer,
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId, ThreadId.make("thread:second")]),
            getRuntimeRecoveryProjection: () =>
              Effect.gen(function* () {
                if (++reads === 2) yield* Deferred.succeed(bothReading, undefined);
                yield* Deferred.await(bothReading);
                return makeProjection();
              }),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            writeWithEffects: () =>
              Effect.gen(function* () {
                if (++writes === 2) yield* Deferred.succeed(bothWriting, undefined);
                yield* Deferred.await(committed);
                return [];
              }),
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({}),
        ),
      ),
    );
    const fiber = yield* recovery.prepareForShutdown.pipe(Effect.forkChild);
    yield* Deferred.await(bothWriting);
    assert.equal(writes, 2);
    assert.isUndefined(fiber.pollUnsafe());
    yield* Deferred.succeed(committed, undefined);
    yield* Fiber.join(fiber);
  }),
);

it.effect("skips restart discovery when no project enables continuation", () =>
  Effect.gen(function* () {
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ThreadCommandExecutor.layer,
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
          Layer.mock(EventSink.EventSinkV2)({}),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({}),
        ),
      ),
    );
    yield* recovery.prepareForShutdown;
    yield* recovery.prepareForShutdown;
  }),
);

it("does not continue a settled run whose only open subagent is a remote delegated task", () => {
  const base = makeProjection();
  for (const status of ["completed", "waiting"] as const) {
    const projection = {
      ...base,
      runs: [{ ...base.runs[0]!, status }],
      providerTurns: [{ ...base.providerTurns[0]!, status: "completed" }],
      turnItems: [
        {
          id: "item:remote-delegated",
          threadId,
          runId,
          nodeId: NodeId.make("task:remote"),
          providerThreadId,
          type: "subagent",
          subagentId: NodeId.make("task:remote"),
          origin: "app_owned",
          driver,
          providerInstanceId: instanceId,
          childThreadId: null,
          remoteChild: {
            environmentId: "env:box",
            threadId: ThreadId.make("thread:remote-child"),
            label: "Box",
          },
          status: "running",
          title: "Remote task",
          prompt: "Check remote tests",
          result: null,
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    assert.isUndefined(restartContinuationRun(projection, now), status);
  }
});
