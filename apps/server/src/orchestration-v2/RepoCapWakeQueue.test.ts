import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type AutoRouteDecision,
  ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  orchestrationV2RunAwaitsMemory,
} from "@t3tools/contracts/orchestrationV2";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderWorkflowRounds } from "@t3tools/contracts/providerWorkflow";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as UpdateDrain from "../cloud/updateDrain.ts";
import * as ServerSettings from "../serverSettings.ts";
import dropInheritedAutoRoute from "../persistence/CodeShipMigrations/120_ChildrenDropInheritedAutoRoute.ts";
import routeParkedAutoRuns from "../persistence/CodeShipMigrations/121_RouteParkedAutoRuns.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { withIsolatedMachineChecks } from "../peer/MachinePlacement.testkit.ts";
import * as RepoConcurrencyAdmission from "../peer/RepoConcurrencyAdmission.ts";
import * as RepoConcurrencyAdmissionTestkit from "../peer/RepoConcurrencyAdmission.testkit.ts";
import * as RepoWorktreeCapacity from "../peer/RepoWorktreeCapacity.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as AccountRouting from "./AccountRouting.ts";
import * as AutoQuotaRouting from "./AutoQuotaRouting.ts";
import { workflowRetryFingerprint } from "./AutoWorkflowDemand.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventStore from "./EventStore.ts";
import { networkRecoveryPlan } from "./NetworkRecoveryPlan.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as QueuedAutoRouteWorker from "./QueuedAutoRouteWorker.ts";
import { queuedRouteDemand } from "./QueuedRunOrder.ts";
import * as RepoCapWakeQueue from "./RepoCapWakeQueue.ts";
import { restartRetryNoticeId, restartRetryNotices } from "./RestartBackgroundNote.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const projectId = ProjectId.make("project:repo-cap-queue");
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for repo-cap queue tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerReplay = ProviderReplayHarness.layerWithRegistry(
  { name: "repo-cap-wake-queue" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  { databaseLayer: layerDatabase, runEffectWorker: false },
);
const layerTestOn = (replay: typeof layerReplay) =>
  Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
    replay,
  ).pipe(Layer.provideMerge(UpdateDrain.layer));
const layerTest = layerTestOn(layerReplay);

const createIdleThread = Effect.fn("test.repoCapWakeQueue.createIdleThread")(function* (
  name: string,
  worktreePath: string | null = null,
  targetProjectId: ProjectId = projectId,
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
    projectId: targetProjectId,
    title: name,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath,
    ...(tags === undefined ? {} : { tags }),
  });
  return threadId;
});

/** An agent's send to an idle thread, as `t3_thread_send` makes it. */
const agentSend = Effect.fn("test.repoCapWakeQueue.agentSend")(function* (
  threadId: ThreadId,
  name: string,
  holdForRepoCap: boolean,
  senderThreadId?: ThreadId,
  linkedSender?: OrchestrationV2LinkedSender,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    ...(senderThreadId === undefined ? {} : { senderThreadId }),
    ...(linkedSender === undefined ? {} : { linkedSender }),
    type: "message.dispatch",
    commandId: CommandId.make(`command:msg:${name}`),
    threadId,
    messageId: MessageId.make(`message:${name}`),
    text: `Handoff ${name}`,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "mcp",
    modelSelection,
    ...(holdForRepoCap ? { holdForRepoCap: true } : {}),
  });
  const { runs } = yield* orchestrator.getThreadProjection(threadId);
  return runs.filter((run) => run.userMessageId === MessageId.make(`message:${name}`));
});

const runsOf = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return (yield* orchestrator.getThreadProjection(threadId)).runs;
  });

/** Ends a turn as its provider would, without a provider. */
const endTurn = (run: OrchestrationV2Run) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`${run.id}:ended`),
          type: "run.updated",
          threadId: run.threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, status: "completed", startedAt: now, completedAt: now },
        },
      ],
    });
  });

/** Records what an earlier release, or a provider, made of a run. */
const writeRun = (step: string, run: OrchestrationV2Run, type?: "run.created") =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`${run.id}:${step}`),
          type: type ?? "run.updated",
          threadId: run.threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: yield* DateTime.now,
          payload: run,
        },
      ],
    });
  });

const writeCompletedRun = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly text: string;
}) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const messageId = MessageId.make(`${input.runId}:message`);
    const providerThreadId = ProviderThreadId.make(`${input.runId}:provider-thread`);
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`${input.runId}:provider-thread`),
          type: "provider-thread.updated",
          threadId: input.threadId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: input.threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver,
              nativeId: `${input.runId}:native`,
              strength: "strong" as const,
            },
            nativeConversationHeadRef: null,
            status: "idle" as const,
            firstRunOrdinal: input.ordinal,
            lastRunOrdinal: input.ordinal,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`${input.runId}:created`),
          type: "run.created",
          threadId: input.threadId,
          runId: input.runId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: input.runId,
            threadId: input.threadId,
            ordinal: input.ordinal,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: messageId,
            rootNodeId: null,
            activeAttemptId: null,
            status: "completed" as const,
            queuePosition: null,
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          id: EventId.make(`${input.runId}:turn-item`),
          type: "turn-item.updated",
          threadId: input.threadId,
          runId: input.runId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`${input.runId}:user-item`),
            threadId: input.threadId,
            runId: input.runId,
            nodeId: null,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: input.ordinal * 100,
            status: "completed" as const,
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message" as const,
            messageId,
            inputIntent: "turn_start" as const,
            text: input.text,
            attachments: [],
            createdBy: "user" as const,
            creationSource: "web" as const,
          },
        },
      ],
    });
  });

/** An idle thread that has run before, so a message to it is no launch that waits for its first start. */
const createStartedThread = Effect.fn("test.repoCapWakeQueue.createStartedThread")(function* (
  name: string,
  worktreePath: string | null = null,
) {
  const threadId = yield* createIdleThread(name, worktreePath);
  yield* writeCompletedRun({
    threadId,
    runId: RunId.make(`run:${name}:earlier`),
    ordinal: 1,
    text: "Earlier turn",
  });
  return threadId;
});

const worktreeSetup = { type: "worktree", baseRef: "main" } as const;

/** A task an agent delegates at the cap, as `delegate_task` asks for it, and its held first run. */
type DelegatedTaskRequest = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "delegated_task.request" }
>;
const delegateHeld = Effect.fn("test.repoCapWakeQueue.delegateHeld")(function* (
  name: string,
  options: {
    readonly memory: boolean;
    readonly workspace?: typeof worktreeSetup;
    /** The checkout of a reviewing parent, which its child shares and holds no slot for. */
    readonly reviewerCheckout?: string;
    /** Starts the parent on Auto, with this decision. */
    readonly parentAutoRoute?: AutoRouteDecision;
    readonly childSelection?: ModelSelection;
    readonly childAutoRoute?: AutoRouteDecision;
    /** What else the task asks for. */
    readonly task?: Pick<
      DelegatedTaskRequest,
      "role" | "workflowParticipation" | "reviewAssignment"
    >;
  },
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const parentThreadId =
    options.reviewerCheckout === undefined
      ? yield* createIdleThread(name)
      : yield* createIdleThread(name, options.reviewerCheckout, projectId, ["review"]);
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`command:msg:${name}`),
    threadId: parentThreadId,
    messageId: MessageId.make(`message:${name}`),
    text: "Work",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
    modelSelection,
    ...(options.parentAutoRoute === undefined
      ? {}
      : {
          requestedModelSelection: { ...modelSelection, quotaAwareAuto: true as const },
          autoRoute: options.parentAutoRoute,
        }),
  });
  const parentRun = (yield* runsOf(parentThreadId))[0]!;
  const task = `Fix it ${name}`;
  yield* orchestrator.dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make(`command:delegate:${name}`),
    parentThreadId,
    parentRunId: parentRun.id,
    parentNodeId: parentRun.rootNodeId!,
    task,
    modelSelection: options.childSelection ?? modelSelection,
    ...(options.childAutoRoute === undefined ? {} : { autoRoute: options.childAutoRoute }),
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake: "always",
    holdForRepoCap: true,
    ...(options.memory ? { waitForMemory: true } : {}),
    ...(options.workspace === undefined ? {} : { workspaceStrategy: options.workspace }),
    ...options.task,
    createdBy: "agent",
    creationSource: "mcp",
  });
  const childThreadId = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
    (candidate) => candidate.prompt === task,
  )!.childThreadId!;
  const [held] = yield* runsOf(childThreadId);
  return { childThreadId, held: held! };
});

const workspacePreparesOf = (runId: RunId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly run_id: string }>`
      SELECT json_extract(payload_json, '$.runId') AS run_id
      FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'workspace.prepare'
    `;
    return rows.filter((row) => row.run_id === runId).length;
  });

/** Admits every start, except one that makes a worktree while the volume it goes on is full. */
const layerWorktreeVolume = (volume: { full: boolean }, reservedWorktrees: Array<boolean>) =>
  RepoConcurrencyAdmission.layerTest({
    withReservation: (input, use) =>
      Effect.gen(function* () {
        const createsWorktree = input.createsWorktree === true;
        reservedWorktrees.push(createsWorktree);
        const allowed = !(createsWorktree && volume.full);
        const decision = {
          allowed,
          activeCount: 0,
          requestedCount: 1,
          limit: 4,
          repoKey: "github.com/gigazoro/codeship",
          breakdown: [],
          ...(allowed ? {} : { diskShortage: { volume: "worktree" as const, freeBytes: 0 } }),
        };
        if (!allowed) return { admitted: false as const, decision };
        return { admitted: true as const, decision, value: yield* use(decision) };
      }),
  });

it.effect("a worktree disk refusal imposes no slot requirement on the next send", () => {
  const requirements: Array<string | undefined> = [];
  const admission = RepoConcurrencyAdmission.layerTest({
    withReservation: (input, use) =>
      Effect.gen(function* () {
        requirements.push(input.requiresSlot);
        const decision = {
          allowed: !input.createsWorktree,
          activeCount: 0,
          requestedCount: 1,
          limit: 4,
          repoKey: "repo",
          breakdown: [],
          ...(input.createsWorktree
            ? { diskShortage: { volume: "worktree" as const, freeBytes: 0 } }
            : {}),
        };
        if (!decision.allowed) return { admitted: false as const, decision };
        return { admitted: true as const, decision, value: yield* use(decision) };
      }),
  });
  return Effect.gen(function* () {
    yield* delegateHeld("volume-full", { memory: true, workspace: worktreeSetup });
    yield* TestClock.adjust("1 second");
    const other = yield* createIdleThread("no-checkout");
    yield* agentSend(other, "no-checkout", true);
    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;
    assert.deepEqual(requirements, [undefined, undefined]);
  }).pipe(Effect.provide(Layer.merge(layerTest, admission)));
});

it.effect("an agent's send to an idle thread at the cap waits held instead of starting", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* createIdleThread("held-at-cap");

    const [held] = yield* agentSend(threadId, "held-at-cap", true);
    assert.equal(held?.status, "queued");
    assert.equal(held?.queueHeld, true);
    assert.equal(held?.queueHeldByRepoCap, true);

    const line = yield* projections.getRepoCapHeldRuns();
    assert.deepEqual(
      line.map((run) => run.id),
      [held?.id],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a send that is not held starts at once when no send waits in the line", () =>
  Effect.gen(function* () {
    const threadId = yield* createIdleThread("free-slot");
    const [run] = yield* agentSend(threadId, "free-slot", false);
    assert.notEqual(run?.status, "queued");
    assert.notEqual(run?.queueHeld, true);
    assert.equal(run?.queueHeldByRepoCap, undefined);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "on a thread that has run, only an agent's MCP send joins the line; a server message starts as it always did",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* createStartedThread("server-message");
      yield* agentSend(threadId, "server-message-held", true);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:server-message"),
        threadId,
        messageId: MessageId.make("message:server-message"),
        text: "Compact now",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
        modelSelection,
      });
      const run = (yield* runsOf(threadId)).find(
        (candidate) => candidate.userMessageId === MessageId.make("message:server-message"),
      );
      assert.equal(run?.queueHeldByRepoCap, undefined);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("Stop takes over a send waiting for a slot: the queue no longer starts it", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* createIdleThread("stopped");
    const [held] = yield* agentSend(threadId, "stopped", true);
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("command:stop:stopped"),
      threadId,
    });
    const run = (yield* runsOf(threadId)).find((candidate) => candidate.id === held?.id);
    // Still queued and held, now by the person's Stop alone: only they release it.
    assert.equal(run?.status, "queued");
    assert.equal(run?.queueHeld, true);
    assert.equal(run?.queueHeldByRepoCap, undefined);
    assert.deepEqual(yield* projections.getRepoCapHeldRuns(), []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a later agent send joins the line behind the held one instead of starting first", () =>
  Effect.gen(function* () {
    const threadId = yield* createIdleThread("joins-line");
    const [first] = yield* agentSend(threadId, "joins-line-1", true);
    // The slot has since freed, so the sender does not ask to hold; the older send still goes first.
    const [second] = yield* agentSend(threadId, "joins-line-2", false);
    assert.equal(first?.queueHeldByRepoCap, true);
    assert.equal(second?.status, "queued");
    assert.equal(second?.queueHeldByRepoCap, true);
    assert.isTrue((second?.ordinal ?? 0) > (first?.ordinal ?? 0));
  }).pipe(Effect.provide(layerTest)),
);

/**
 * Two agent sends held for the cap, then a turn of the chat's own that ends after both arrived,
 * and a third send held once the chat was idle again.
 */
const holdAroundOwnTurn = Effect.fn("test.repoCapWakeQueue.holdAroundOwnTurn")(function* (
  name: string,
) {
  const sink = yield* EventSink.EventSinkV2;
  const threadId = yield* createIdleThread(name);
  const [first] = yield* agentSend(threadId, `${name}-1`, true);
  yield* TestClock.adjust("1 second");
  const [second] = yield* agentSend(threadId, `${name}-2`, true);
  yield* TestClock.adjust("1 second");
  const runId = RunId.make(`run:${name}-own-turn`);
  yield* writeCompletedRun({ threadId, runId, ordinal: 3, text: "Own turn" });
  const ownTurn = (yield* runsOf(threadId)).find((run) => run.id === runId)!;
  yield* TestClock.adjust("1 second");
  return {
    threadId,
    before: [first!.id, second!.id],
    /** The update that ends the turn, or a later one about the same turn. */
    updateOwnTurn: Effect.fn("test.repoCapWakeQueue.updateOwnTurn")(function* (
      status: typeof ownTurn.status,
    ) {
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:${name}:own-turn-updated`),
            type: "run.updated",
            threadId,
            runId,
            providerInstanceId: instanceId,
            occurredAt: yield* DateTime.now,
            payload: { ...ownTurn, status },
          },
        ],
      });
    }),
  };
});

const holdsOf = (threadId: ThreadId, ids: ReadonlyArray<RunId>) =>
  runsOf(threadId).pipe(
    Effect.map((runs) =>
      ids.map((id) => {
        const run = runs.find((candidate) => candidate.id === id);
        return [run?.status, run?.queueHeld === true, run?.queueHeldByRepoCap === true];
      }),
    ),
  );

it.effect("sends held for the cap follow the chat's own turn when it ends, oldest first", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const { threadId, before, updateOwnTurn } = yield* holdAroundOwnTurn("own-turn");
    yield* updateOwnTurn("completed");

    const started = yield* sink.stream({ threadId }).pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "run.updated" &&
          before.includes(event.payload.id) &&
          event.payload.status !== "queued",
      ),
      Stream.runHead,
      Effect.timeoutOption("10 seconds"),
      TestClock.withLive,
    );
    assert.isTrue(started._tag === "Some", "the oldest held send must start after the turn");
    assert.deepEqual(yield* holdsOf(threadId, before), [
      ["starting", false, false],
      ["queued", false, false],
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a restart releases only the sends held before the chat's last turn ended", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { threadId, before } = yield* holdAroundOwnTurn("restart-release");
    // The chat was idle again when this one came, so it takes a slot of its own.
    const [after] = yield* agentSend(threadId, "restart-release-3", true);

    yield* orchestrator.resumeQueuedRuns;
    assert.deepEqual(yield* holdsOf(threadId, [...before, after!.id]), [
      ["starting", false, false],
      ["queued", false, false],
      ["queued", true, true],
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["interrupted", "cancelled"] as const)(
  "sends held for the cap stay held after a turn of the chat's own that was %s",
  (status) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId, before, updateOwnTurn } = yield* holdAroundOwnTurn(`own-${status}`);
      yield* updateOwnTurn(status);

      yield* orchestrator.resumeQueuedRuns;
      assert.deepEqual(yield* holdsOf(threadId, before), [
        ["queued", true, true],
        ["queued", true, true],
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("run.repo-cap-admit lifts the hold and starts the run; a second one is a no-op", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = yield* createIdleThread("admit");
    const [held] = yield* agentSend(threadId, "admit", true);
    const admit = (suffix: string) =>
      orchestrator.dispatch({
        type: "run.repo-cap-admit",
        commandId: CommandId.make(`command:repo-cap-admit:${suffix}`),
        threadId,
        runId: held!.id,
      });

    yield* admit("1");
    const started = (yield* runsOf(threadId)).find((run) => run.id === held?.id);
    assert.notEqual(started?.status, "queued");
    assert.notEqual(started?.queueHeld, true);
    assert.equal(started?.queueHeldByRepoCap, undefined);

    const before = yield* runsOf(threadId);
    yield* admit("2");
    assert.deepEqual(yield* runsOf(threadId), before);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { start: "at once", effectType: "provider-turn.start", workspace: undefined, memory: false },
  {
    start: "after its worktree setup",
    effectType: "workspace.prepare",
    workspace: worktreeSetup,
    memory: false,
  },
  {
    start: "once memory admits it",
    effectType: "provider-turn.start",
    workspace: undefined,
    memory: true,
  },
  {
    start: "with its worktree setup once memory admits it",
    effectType: "workspace.prepare",
    workspace: worktreeSetup,
    memory: true,
  },
] as const)(
  "a task an agent delegates at the cap, to start $start, waits held until the queue admits it",
  ({ effectType, workspace, memory }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const name = `delegate-held-${effectType}-${memory ? "memory" : "slot"}`;
      const { childThreadId, held } = yield* delegateHeld(name, {
        memory,
        ...(workspace === undefined ? {} : { workspace }),
      });
      const starts = sql<{ readonly run_id: string }>`
        SELECT json_extract(payload_json, '$.runId') AS run_id
        FROM orchestration_v2_effect_outbox
        WHERE effect_type = ${effectType}
      `.pipe(Effect.map((rows) => rows.filter((row) => row.run_id === held.id).length));
      const whileHeld = {
        status: held.status,
        queueHeldByRepoCap: held.queueHeldByRepoCap,
        starts: yield* starts,
      };

      yield* orchestrator.dispatch({
        type: "run.repo-cap-admit",
        commandId: CommandId.make(`command:repo-cap-admit:${name}`),
        threadId: childThreadId,
        runId: held.id,
      });
      const admitted = (yield* runsOf(childThreadId)).find((run) => run.id === held.id);
      const startsWhenAdmitted = yield* starts;
      if (memory) {
        yield* orchestrator.dispatch({
          type: "run.memory-admit",
          commandId: CommandId.make(`command:memory-admit:${name}`),
          threadId: childThreadId,
          runId: held.id,
        });
      }

      assert.deepEqual(whileHeld, { status: "queued", queueHeldByRepoCap: true, starts: 0 });
      assert.notEqual(admitted?.status, "queued");
      assert.isUndefined(admitted?.queueHeldByRepoCap);
      assert.deepEqual(
        { awaitsMemory: orchestrationV2RunAwaitsMemory(admitted!), startsWhenAdmitted },
        { awaitsMemory: memory, startsWhenAdmitted: memory ? 0 : 1 },
      );
      assert.equal(yield* starts, 1);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a person's message starts a held delegation at once, without its memory wait", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const name = "delegate-held-person";
    const { childThreadId, held } = yield* delegateHeld(name, { memory: true });

    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`command:person:${name}`),
      threadId: childThreadId,
      messageId: MessageId.make(`message:person:${name}`),
      text: "Go ahead",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
      modelSelection,
    });
    const started = (yield* runsOf(childThreadId)).find((run) => run.id === held.id);

    assert.notEqual(started?.status, "queued");
    assert.isUndefined(started?.memoryAdmission);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { by: "an agent's t3_queue", respectRepoCapHold: true },
  { by: "a person's", respectRepoCapHold: false },
] as const)(
  "after Stop, $by resume of a held delegation keeps its slot and memory wait only for an agent",
  ({ respectRepoCapHold }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const name = `delegate-stopped-${respectRepoCapHold ? "agent" : "person"}`;
      const { childThreadId, held } = yield* delegateHeld(name, { memory: true });
      const runOf = runsOf(childThreadId).pipe(
        Effect.map((runs) => runs.find((run) => run.id === held.id)),
      );
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make(`command:stop:${name}`),
        threadId: childThreadId,
      });

      // An outside agent's resume carries no sender and takes no slot first: the line still holds it.
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(`command:resume:${name}`),
        threadId: childThreadId,
        ...(respectRepoCapHold ? { respectRepoCapHold } : {}),
      });
      const resumed = yield* runOf;
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      const started = yield* runOf;

      assert.deepEqual(
        {
          waits: resumed?.status === "queued",
          heldByRepoCap: resumed?.queueHeldByRepoCap === true,
        },
        { waits: respectRepoCapHold, heldByRepoCap: respectRepoCapHold },
      );
      assert.notEqual(started?.status, "queued");
      assert.equal(orchestrationV2RunAwaitsMemory(started!), respectRepoCapHold);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { change: "stopped", stop: true },
  { change: "cancelled", stop: false },
] as const)(
  "after a held worktree launch is $change, an agent's fresh send waits in the line and starts in its worktree with its memory wait once the volume has room",
  ({ stop }) => {
    const volume = { full: true };
    const reservedWorktrees: Array<boolean> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const name = `fresh-send-after-${stop ? "stop" : "cancel"}`;
      const { childThreadId, held } = yield* delegateHeld(name, {
        memory: true,
        workspace: worktreeSetup,
      });
      yield* orchestrator.dispatch(
        stop
          ? {
              type: "thread.stop",
              commandId: CommandId.make(`command:stop:${name}`),
              threadId: childThreadId,
            }
          : {
              type: "queued-run.cancel",
              commandId: CommandId.make(`command:cancel:${name}`),
              threadId: childThreadId,
              runId: held.id,
            },
      );
      const [fresh] = yield* agentSend(childThreadId, `${name}-fresh`, false);
      const freshRun = runsOf(childThreadId).pipe(
        Effect.map((runs) => runs.find((run) => run.id === fresh!.id)),
      );
      const queue = yield* RepoCapWakeQueue.make;

      yield* queue.queueChanged;
      const whileFull = yield* freshRun;
      const preparesWhileFull = yield* workspacePreparesOf(fresh!.id);
      volume.full = false;
      yield* queue.queueChanged;
      const started = yield* freshRun;
      const preparesBeforeMemory = yield* workspacePreparesOf(fresh!.id);
      yield* orchestrator.dispatch({
        type: "run.memory-admit",
        commandId: CommandId.make(`command:memory-admit:${name}`),
        threadId: childThreadId,
        runId: fresh!.id,
      });

      assert.deepEqual(
        {
          status: whileFull?.status,
          heldByRepoCap: whileFull?.queueHeldByRepoCap,
          prepares: preparesWhileFull,
        },
        { status: "queued", heldByRepoCap: true, prepares: 0 },
      );
      assert.notEqual(started?.status, "queued");
      assert.deepEqual(
        {
          awaitsMemory: orchestrationV2RunAwaitsMemory(started!),
          workspacePreparation: started?.workspacePreparation,
          preparesBeforeMemory,
          reservedWorktrees,
        },
        {
          awaitsMemory: true,
          workspacePreparation: worktreeSetup,
          preparesBeforeMemory: 0,
          reservedWorktrees: [true, true],
        },
      );
      assert.equal(yield* workspacePreparesOf(fresh!.id), 1);
    }).pipe(Effect.provide(Layer.merge(layerTest, layerWorktreeVolume(volume, reservedWorktrees))));
  },
);

it.effect(
  "a person's message after a held worktree launch was cancelled starts at once in its worktree, without its memory wait",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const name = "person-after-cancel";
      const { childThreadId, held } = yield* delegateHeld(name, {
        memory: true,
        workspace: worktreeSetup,
      });
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`command:cancel:${name}`),
        threadId: childThreadId,
        runId: held.id,
      });

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:person:${name}`),
        threadId: childThreadId,
        messageId: MessageId.make(`message:person:${name}`),
        text: "Go ahead",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
        modelSelection,
      });
      const started = (yield* runsOf(childThreadId)).find(
        (run) => run.userMessageId === MessageId.make(`message:person:${name}`),
      );

      assert.deepEqual(
        {
          status: started?.status,
          workspacePreparation: started?.workspacePreparation,
          awaitsMemory: orchestrationV2RunAwaitsMemory(started!),
          prepares: yield* workspacePreparesOf(started!.id),
        },
        {
          status: "preparing",
          workspacePreparation: worktreeSetup,
          awaitsMemory: false,
          prepares: 1,
        },
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "an agent's resume during an update drain leaves a stopped launch to the repo-cap queue, so the drain's end starts nothing past the cap",
  () => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const drain = yield* UpdateDrain.UpdateDrain;
      const name = "drain-resumed-launch";
      const { childThreadId, held } = yield* delegateHeld(name, { memory: false });
      const runOf = runsOf(childThreadId).pipe(
        Effect.map((runs) => runs.find((run) => run.id === held.id)),
      );
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make(`command:stop:${name}`),
        threadId: childThreadId,
      });
      yield* SubscriptionRef.update(drain, (state) => ({ ...state, holders: state.holders + 1 }));
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(`command:resume:${name}`),
        threadId: childThreadId,
        respectRepoCapHold: true,
      });

      yield* SubscriptionRef.update(drain, (state) => ({ ...state, holders: state.holders - 1 }));
      yield* orchestrator.resumeQueuedRuns;
      const afterDrain = yield* runOf;
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      const whileFull = yield* runOf;
      slots.free = 1;
      yield* queue.queueChanged;
      const admitted = yield* runOf;

      assert.deepEqual(
        {
          status: afterDrain?.status,
          heldByRepoCap: afterDrain?.queueHeldByRepoCap,
          whileFull: whileFull?.status,
        },
        { status: "queued", heldByRepoCap: true, whileFull: "queued" },
      );
      assert.notEqual(admitted?.status, "queued");
      assert.deepEqual({ attempts: attempts.length, free: slots.free }, { attempts: 2, free: 0 });
    }).pipe(Effect.provide(Layer.merge(layerTest, layerAdmission(slots, attempts))));
  },
);

const startedRuns = (threadId: ThreadId) =>
  runsOf(threadId).pipe(
    Effect.map((runs) =>
      runs.filter((run) => run.status !== "queued" && run.status !== "cancelled"),
    ),
  );

const stopThread = Effect.fn("test.repoCapWakeQueue.stopThread")(function* (
  threadId: ThreadId,
  name: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.stop",
    commandId: CommandId.make(`command:stop:${name}`),
    threadId,
  });
});

const cancelQueuedRun = Effect.fn("test.repoCapWakeQueue.cancelQueuedRun")(function* (
  threadId: ThreadId,
  runId: RunId,
  name: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "queued-run.cancel",
    commandId: CommandId.make(`command:cancel:${name}`),
    threadId,
    runId,
  });
});

it.effect.each([
  { by: "a workflow's", change: "held", workflow: true },
  { by: "the server's", change: "held", workflow: false },
  { by: "a workflow's", change: "stopped", workflow: true },
  { by: "the server's", change: "cancelled", workflow: false },
] as const)(
  "$by message to a launch the cap $change waits in its line and starts once a slot frees",
  ({ change, workflow }) => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const name = `launch-${change}-${workflow ? "workflow" : "server"}`;
      const { childThreadId, held } = yield* delegateHeld(name, { memory: false });
      if (change === "stopped") yield* stopThread(childThreadId, name);
      if (change === "cancelled") yield* cancelQueuedRun(childThreadId, held.id, name);
      const messageId = MessageId.make(`message:${name}:next`);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:msg:${name}:next`),
        threadId: childThreadId,
        messageId,
        text: "Next round",
        attachments: [],
        // A workflow's next round, as its agent threads send it, or the server's own message.
        ...(workflow
          ? {
              dispatchMode: { type: "queue_after_active" as const },
              explicitQueue: true as const,
              createdBy: "system" as const,
            }
          : { dispatchMode: { type: "start_immediately" as const }, createdBy: "agent" as const }),
        creationSource: "server",
        modelSelection,
      });
      const sent = (yield* runsOf(childThreadId)).find((run) => run.userMessageId === messageId);
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      const whileFull = yield* startedRuns(childThreadId);
      slots.free = 1;
      yield* queue.queueChanged;

      assert.deepEqual(
        { status: sent?.status, heldByRepoCap: sent?.queueHeldByRepoCap, whileFull },
        { status: "queued", heldByRepoCap: true, whileFull: [] },
      );
      assert.deepEqual(
        (yield* startedRuns(childThreadId)).map((run) => run.id),
        [change === "held" ? held.id : sent!.id],
      );
    }).pipe(Effect.provide(Layer.merge(layerTest, layerAdmission(slots, attempts))));
  },
);

it.effect(
  "a launch the cap held holds no repository slot once its only message is cancelled, until a person starts it",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const name = "cancelled-launch-slot";
      const threadId = yield* createIdleThread(name, `/worktrees/${name}`);
      const [held] = yield* agentSend(threadId, name, true);
      const holdsSlot = projections
        .getRepoCapacityWorktrees()
        .pipe(Effect.map((rows) => rows.some((row) => row.threadId === threadId)));
      const whileHeld = yield* holdsSlot;

      yield* cancelQueuedRun(threadId, held!.id, name);
      const afterCancel = yield* holdsSlot;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:person:${name}`),
        threadId,
        messageId: MessageId.make(`message:person:${name}`),
        text: "Go ahead",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
        modelSelection,
      });

      assert.deepEqual(
        { whileHeld, afterCancel, afterPersonStart: yield* holdsSlot },
        { whileHeld: false, afterCancel: false, afterPersonStart: true },
      );
    }).pipe(Effect.provide(layerTest)),
);

/**
 * Update drains of each kind, outermost first. Per docs/internals/server-updates.md ("Update drain
 * barrier"), a drain reads who started a run from its message, so an agent's held launch counts as
 * automatic and waits out even an automatic update's drain, though a person started it.
 */
const drainKinds = [
  { drain: "an automatic update's drain", holds: ["automatic"] },
  { drain: "a manual update's drain", holds: ["everything"] },
  { drain: "a manual drain inside an automatic one", holds: ["automatic", "everything"] },
] as const;

const takeDrains = Effect.fn("test.repoCapWakeQueue.takeDrains")(function* (
  holds: ReadonlyArray<UpdateDrain.DrainHolds>,
) {
  return yield* Effect.forEach(holds, (kind) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* UpdateDrain.drainUntilClosed(kind).pipe(Scope.provide(scope));
      return scope;
    }),
  );
});

/** Ends the innermost drain left, then starts what that end lets start, as the drain watchers do. */
const endInnermostDrain = Effect.fn("test.repoCapWakeQueue.endInnermostDrain")(function* (
  drains: Array<Scope.Closeable>,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* Scope.close(drains.pop()!, Exit.void);
  yield* orchestrator.resumeQueuedRuns;
});

it.effect.each(
  drainKinds.flatMap((kind) => [
    { ...kind, start: "Send now on its second message", sendNow: true },
    { ...kind, start: "resume", sendNow: false },
  ]),
)(
  "a person's $start of a held launch during $drain keeps their start: that message starts at the drain's end, past a full cap",
  ({ holds, sendNow }) => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const name = `person-drain-${holds.join("-")}-${sendNow ? "send-now" : "resume"}`;
      const { childThreadId, held } = yield* delegateHeld(name, { memory: true });
      const [second] = yield* agentSend(childThreadId, `${name}-next`, false);
      const picked = sendNow ? second!.id : held.id;
      const drains = yield* takeDrains(holds);
      yield* orchestrator.dispatch(
        sendNow
          ? {
              type: "queued-run.start",
              commandId: CommandId.make(`command:send-now:${name}`),
              threadId: childThreadId,
              runId: picked,
            }
          : {
              type: "queue.resume",
              commandId: CommandId.make(`command:resume:${name}`),
              threadId: childThreadId,
            },
      );
      const waiting = Effect.gen(function* () {
        const runs = yield* runsOf(childThreadId);
        return {
          started: (yield* startedRuns(childThreadId)).length,
          personStarts: runs
            .filter((run) => run.status === "queued" && run.repoCapStartedByPerson === true)
            .map((run) => run.id),
        };
      });
      const whileDraining: Array<{ started: number; personStarts: Array<RunId> }> = [];
      while (drains.length > 0) {
        whileDraining.push(yield* waiting);
        yield* endInnermostDrain(drains);
      }
      const started = yield* startedRuns(childThreadId);

      assert.deepEqual(
        whileDraining,
        holds.map(() => ({ started: 0, personStarts: [picked] })),
      );
      assert.deepEqual(
        started.map((run) => run.id),
        [picked],
      );
      assert.deepEqual(
        {
          awaitsMemory: orchestrationV2RunAwaitsMemory(started[0]!),
          personStart: started[0]?.repoCapStartedByPerson,
          capAsked: attempts.length,
        },
        { awaitsMemory: false, personStart: undefined, capAsked: 0 },
      );
    }).pipe(Effect.provide(Layer.merge(layerTest, layerAdmission(slots, attempts))));
  },
);

it.effect.each(
  drainKinds.flatMap((kind) => [
    { ...kind, change: "Stop", stop: true },
    { ...kind, change: "cancelling the message they picked", stop: false },
  ]),
)(
  "after $change during $drain, a person's start it put off is gone: an agent's fresh send waits for a slot at the drain's end, then for the launch's memory",
  ({ holds, stop }) => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const name = `stale-person-start-${holds.join("-")}-${stop ? "stop" : "cancel"}`;
      const { childThreadId } = yield* delegateHeld(name, { memory: true });
      const [second] = yield* agentSend(childThreadId, `${name}-next`, false);
      const drains = yield* takeDrains(holds);
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make(`command:send-now:${name}`),
        threadId: childThreadId,
        runId: second!.id,
      });
      if (stop) yield* stopThread(childThreadId, name);
      else yield* cancelQueuedRun(childThreadId, second!.id, name);
      const [fresh] = yield* agentSend(childThreadId, `${name}-fresh`, false);

      while (drains.length > 0) yield* endInnermostDrain(drains);
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      const runs = yield* runsOf(childThreadId);
      const afterDrain = {
        started: (yield* startedRuns(childThreadId)).length,
        freshHeldByRepoCap: runs.find((run) => run.id === fresh!.id)?.queueHeldByRepoCap,
        personStarts: runs.filter((run) => run.repoCapStartedByPerson === true).length,
        cancelledPick: stop
          ? undefined
          : runs.find((run) => run.id === second!.id)?.repoCapStartedByPerson,
      };
      slots.free = 1;
      yield* queue.queueChanged;

      assert.deepEqual(afterDrain, {
        started: 0,
        freshHeldByRepoCap: true,
        personStarts: 0,
        cancelledPick: undefined,
      });
      assert.deepEqual((yield* startedRuns(childThreadId)).map(orchestrationV2RunAwaitsMemory), [
        true,
      ]);
    }).pipe(Effect.provide(Layer.merge(layerTest, layerAdmission(slots, attempts))));
  },
);

it.effect(
  "after Stop, an agent's Send now on a held launch's second message keeps its pick: the repo-cap queue starts that one",
  () => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const name = "agent-send-now-pick";
      const { childThreadId, held } = yield* delegateHeld(name, { memory: false });
      const [second] = yield* agentSend(childThreadId, `${name}-next`, false);
      yield* stopThread(childThreadId, name);
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make(`command:send-now:${name}`),
        threadId: childThreadId,
        runId: second!.id,
        respectRepoCapHold: true,
      });
      const afterSendNow = yield* startedRuns(childThreadId);
      const queue = yield* RepoCapWakeQueue.make;
      slots.free = 1;

      yield* queue.queueChanged;
      const runs = yield* runsOf(childThreadId);

      assert.deepEqual(afterSendNow, []);
      assert.deepEqual(
        {
          started: (yield* startedRuns(childThreadId)).map((run) => run.id),
          first: runs.find((run) => run.id === held.id)?.status,
        },
        { started: [second!.id], first: "queued" },
      );
    }).pipe(Effect.provide(Layer.merge(layerTest, layerAdmission(slots, attempts))));
  },
);

it.effect.each([
  { editor: "an agent's", editedBy: { createdBy: "agent", creationSource: "mcp" }, keeps: false },
  { editor: "their own", editedBy: { createdBy: "user", creationSource: "web" }, keeps: true },
] as const)(
  "after a person's Send now during an update drain, $editor edit of that message decides whether it still starts past a full cap at the drain's end",
  ({ editedBy, keeps }) => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const name = `edited-person-start-${editedBy.createdBy}`;
      const { childThreadId } = yield* delegateHeld(name, { memory: false });
      const [second] = yield* agentSend(childThreadId, `${name}-next`, false);
      const drains = yield* takeDrains(["automatic"]);
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make(`command:send-now:${name}`),
        threadId: childThreadId,
        runId: second!.id,
      });
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make(`command:edit:${name}`),
        threadId: childThreadId,
        runId: second!.id,
        text: "Reworded handoff",
        editedBy,
      });

      while (drains.length > 0) yield* endInnermostDrain(drains);
      const afterDrain = (yield* startedRuns(childThreadId)).map((run) => run.id);
      const queue = yield* RepoCapWakeQueue.make;
      slots.free = 1;
      yield* queue.queueChanged;

      assert.deepEqual(afterDrain, keeps ? [second!.id] : []);
      assert.lengthOf(yield* startedRuns(childThreadId), 1);
    }).pipe(Effect.provide(Layer.merge(layerTest, layerAdmission(slots, attempts))));
  },
);

it.effect(
  "a person's second Send now during an update drain replaces their first: only the latest pick starts at the drain's end",
  () => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const name = "latest-person-pick";
      const { childThreadId, held } = yield* delegateHeld(name, { memory: false });
      const [second] = yield* agentSend(childThreadId, `${name}-next`, false);
      const drains = yield* takeDrains(["automatic"]);
      const sendNow = (runId: RunId, which: string) =>
        orchestrator.dispatch({
          type: "queued-run.start",
          commandId: CommandId.make(`command:send-now:${name}:${which}`),
          threadId: childThreadId,
          runId,
        });
      yield* sendNow(held.id, "first");
      yield* sendNow(second!.id, "second");
      const personStarts = (yield* runsOf(childThreadId))
        .filter((run) => run.status === "queued" && run.repoCapStartedByPerson === true)
        .map((run) => run.id);

      while (drains.length > 0) yield* endInnermostDrain(drains);

      assert.deepEqual(personStarts, [second!.id]);
      assert.deepEqual(
        { started: (yield* startedRuns(childThreadId)).map((run) => run.id), capAsked: attempts },
        { started: [second!.id], capAsked: [] },
      );
    }).pipe(Effect.provide(Layer.merge(layerTest, layerAdmission(slots, attempts))));
  },
);

it.effect(
  "replaying an older Send now receipt does not restore an obsolete pick or permission cleared by an agent edit",
  () => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      // Case A: Choose first, replace with second, then replay first's accepted commandId.
      const nameA = "replay-obsolete-send-now";
      const { childThreadId: threadA, held: heldA } = yield* delegateHeld(nameA, { memory: false });
      const [secondA] = yield* agentSend(threadA, `${nameA}-next`, false);
      assert.isDefined(secondA);
      const drainsA = yield* takeDrains(["automatic"]);
      const firstCmd = {
        type: "queued-run.start" as const,
        commandId: CommandId.make(`command:send-now:${nameA}:first`),
        threadId: threadA,
        runId: heldA.id,
      };
      yield* orchestrator.dispatch(firstCmd);
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make(`command:send-now:${nameA}:second`),
        threadId: threadA,
        runId: secondA.id,
      });
      const replayedA = yield* orchestrator.dispatch(firstCmd);
      assert.isTrue(replayedA.replayed);
      const picksAfterReplayA = (yield* runsOf(threadA))
        .filter((run) => run.repoCapStartedByPerson === true)
        .map((run) => run.id);
      assert.deepEqual(picksAfterReplayA, [secondA.id]);
      while (drainsA.length > 0) yield* endInnermostDrain(drainsA);
      assert.deepEqual(
        (yield* startedRuns(threadA)).map((run) => run.id),
        [secondA.id],
      );

      // Case B: Choose second, agent edits second (clearing permission), then replay second's commandId.
      const nameB = "replay-after-agent-edit";
      const { childThreadId: threadB } = yield* delegateHeld(nameB, { memory: false });
      const [secondB] = yield* agentSend(threadB, `${nameB}-next`, false);
      assert.isDefined(secondB);
      const drainsB = yield* takeDrains(["automatic"]);
      const secondCmd = {
        type: "queued-run.start" as const,
        commandId: CommandId.make(`command:send-now:${nameB}:second`),
        threadId: threadB,
        runId: secondB.id,
      };
      yield* orchestrator.dispatch(secondCmd);
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make(`command:edit:${nameB}`),
        threadId: threadB,
        runId: secondB.id,
        text: "Agent rewrote prompt",
        editedBy: { createdBy: "agent", creationSource: "mcp" },
      });
      const replayedB = yield* orchestrator.dispatch(secondCmd);
      assert.isTrue(replayedB.replayed);
      const picksAfterReplayB = (yield* runsOf(threadB))
        .filter((run) => run.repoCapStartedByPerson === true)
        .map((run) => run.id);
      assert.deepEqual(picksAfterReplayB, []);
      while (drainsB.length > 0) yield* endInnermostDrain(drainsB);
      assert.deepEqual(yield* startedRuns(threadB), []);
    }).pipe(Effect.provide(Layer.merge(layerTest, layerAdmission(slots, attempts))));
  },
);

it.effect(
  "Resume validates and starts an earlier deferred Send now pick instead of validating the delivery-order head",
  () => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const markNeedsAutoRoute = (threadId: ThreadId, run: OrchestrationV2Run, tag: string) =>
        sink.write({
          events: [
            {
              id: EventId.make(`event:needs-auto-route:${tag}`),
              type: "run.updated",
              threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: run.requestedAt,
              payload: { ...run, queueNeedsAutoRoute: true },
            },
          ],
        });

      // Direction 1: Deferred pick (second) needs auto-route while delivery head (held) does not.
      // Resume must refuse with OrchestratorAutoRouteUnavailableError rather than validating held.
      const name1 = "resume-validates-deferred-pick-refuse";
      const { childThreadId: t1 } = yield* delegateHeld(name1, { memory: false });
      const [second1] = yield* agentSend(t1, `${name1}-next`, false);
      assert.isDefined(second1);
      const drains1 = yield* takeDrains(["automatic"]);
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make(`command:send-now:${name1}`),
        threadId: t1,
        runId: second1.id,
      });
      const currentSecond1 = (yield* runsOf(t1)).find((run) => run.id === second1.id)!;
      yield* markNeedsAutoRoute(t1, currentSecond1, name1);
      const exit1 = yield* Effect.exit(
        orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`command:resume:${name1}`),
          threadId: t1,
        }),
      );
      if (!Exit.isFailure(exit1)) {
        assert.fail("expected queue.resume to fail with OrchestratorAutoRouteUnavailableError");
      }
      assert.include(String(exit1.cause), "OrchestratorAutoRouteUnavailableError");
      while (drains1.length > 0) yield* Scope.close(drains1.pop()!, Exit.void);

      // Direction 2: Delivery head (held) needs auto-route while deferred pick (second) does not.
      // Resume must validate second (not held), preserve it as the pick, and start second cleanly.
      const name2 = "resume-validates-deferred-pick-admit";
      const { childThreadId: t2, held: held2 } = yield* delegateHeld(name2, { memory: false });
      const [second2] = yield* agentSend(t2, `${name2}-next`, false);
      assert.isDefined(second2);
      const drains2 = yield* takeDrains(["automatic"]);
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make(`command:send-now:${name2}`),
        threadId: t2,
        runId: second2.id,
      });
      const currentHeld2 = (yield* runsOf(t2)).find((run) => run.id === held2.id)!;
      yield* markNeedsAutoRoute(t2, currentHeld2, name2);
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(`command:resume:${name2}`),
        threadId: t2,
      });
      assert.deepEqual(
        (yield* runsOf(t2))
          .filter((run) => run.repoCapStartedByPerson === true)
          .map((run) => run.id),
        [second2.id],
      );
      while (drains2.length > 0) yield* endInnermostDrain(drains2);
      assert.deepEqual(
        (yield* startedRuns(t2)).map((run) => run.id),
        [second2.id],
      );
    }).pipe(Effect.provide(Layer.merge(layerTest, layerAdmission(slots, attempts))));
  },
);

it.effect.each([
  {
    name: "deferred pick B alone needs Auto",
    needsAuto: "picked" as const,
  },
  {
    name: "delivery head A alone needs Auto",
    needsAuto: "head" as const,
  },
])(
  "ThreadManagementService Resume computes Auto proof for the persisted deferred Send now pick when $name, while preserving explicit Send now and stale-proof rejection",
  ({ needsAuto }) => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    const routedConstraintRuns: Array<RunId | undefined> = [];
    const routedSelectRequests: Array<CommandId> = [];
    const autoDecision = {
      version: 1 as const,
      selection: modelSelection,
      driver,
      entitlement: "codex-plan",
      decidedAt: "2026-12-08T12:00:00Z",
      workClass: "interactive" as const,
      reason: "only_available" as const,
      alternative: null,
      observedAt: null,
      resetsAt: null,
      inventory: "measured" as const,
    };
    const layerService = Layer.merge(
      ThreadManagementService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerTest,
            CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase)),
            ServerSettings.layerTest({
              providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
            }),
            Layer.mock(AccountRouting.AccountRouting)({
              route: (input) => Effect.succeed(input.selection),
              getAutoRoutingConstraints: (_threadId, runId) =>
                Effect.sync(() => {
                  routedConstraintRuns.push(runId);
                  return undefined;
                }),
            }),
            Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
              withAdmission: (effect) => effect,
              select: (input) =>
                Effect.sync(() => {
                  routedSelectRequests.push(input.requestId);
                  return autoDecision;
                }),
            }),
          ),
        ),
      ),
      layerAdmission(slots, attempts),
    );
    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const autoSelection = { ...modelSelection, quotaAwareAuto: true as const };
      const personEditor = { createdBy: "user" as const, creationSource: "web" as const };

      const name = `tms-resume-deferred-pick-${needsAuto}`;
      const { childThreadId: threadId, held } = yield* delegateHeld(name, { memory: false });
      const [second] = yield* agentSend(threadId, `${name}-next`, false);
      assert.isDefined(second);
      const drains = yield* takeDrains(["everything"]);
      yield* threads.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make(`command:send-now:${name}`),
        threadId,
        runId: second.id,
      });
      const editedRunId = needsAuto === "picked" ? second.id : held.id;
      yield* threads.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make(`command:edit:${name}`),
        threadId,
        runId: editedRunId,
        text: `edited ${needsAuto} to Auto`,
        modelSelection: autoSelection,
        editedBy: personEditor,
      });
      const beforeResume = yield* runsOf(threadId);
      assert.equal(
        beforeResume.find((run) => run.id === held.id)?.queueNeedsAutoRoute,
        needsAuto === "head" ? true : undefined,
      );
      assert.equal(
        beforeResume.find((run) => run.id === second.id)?.queueNeedsAutoRoute,
        needsAuto === "picked" ? true : undefined,
      );
      assert.equal(beforeResume.find((run) => run.id === second.id)?.repoCapStartedByPerson, true);

      // Stale proof for delivery head A must still be rejected by the orchestrator.
      const { thread, messages } = yield* orchestrator.getThreadProjection(threadId);
      const headOfQueue = beforeResume.find((run) => run.id === held.id)!;
      const staleExit = yield* Effect.exit(
        orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`command:resume-stale:${name}`),
          threadId,
          queuedAutoRoute: {
            runId: held.id,
            demand: queuedRouteDemand(
              thread,
              headOfQueue,
              messages.find((message) => message.id === headOfQueue.userMessageId),
            )!,
            decision: autoDecision,
          },
        }),
      );
      if (!Exit.isFailure(staleExit)) {
        assert.fail("expected stale queuedAutoRoute for A to fail");
      }
      assert.include(String(staleExit.cause), "OrchestratorAutoRouteUnavailableError");

      const resumeCmd = CommandId.make(`command:resume:${name}`);
      yield* threads.dispatch({
        type: "queue.resume",
        commandId: resumeCmd,
        threadId,
      });
      if (needsAuto === "picked") {
        assert.deepEqual(routedConstraintRuns, [second.id]);
        assert.deepEqual(routedSelectRequests, [resumeCmd]);
      } else {
        assert.deepEqual(routedConstraintRuns, []);
        assert.deepEqual(routedSelectRequests, []);
      }
      const afterResume = yield* runsOf(threadId);
      const secondAfter = afterResume.find((run) => run.id === second.id);
      const heldAfter = afterResume.find((run) => run.id === held.id);
      assert.equal(secondAfter?.repoCapStartedByPerson, true);
      if (needsAuto === "picked") {
        assert.isUndefined(secondAfter?.queueNeedsAutoRoute);
        assert.isDefined(secondAfter?.autoRoute);
      } else {
        assert.equal(heldAfter?.queueNeedsAutoRoute, true);
      }
      while (drains.length > 0) yield* endInnermostDrain(drains);
      assert.deepEqual(
        (yield* startedRuns(threadId)).map((run) => run.id),
        [second.id],
      );

      // Explicit Send now on A still routes and selects A even when B was previously picked.
      if (needsAuto === "head") {
        routedConstraintRuns.length = 0;
        routedSelectRequests.length = 0;
        const explicitName = "tms-explicit-send-now-a-needs-auto";
        const { childThreadId: t3, held: held3 } = yield* delegateHeld(explicitName, {
          memory: false,
        });
        const [second3] = yield* agentSend(t3, `${explicitName}-next`, false);
        assert.isDefined(second3);
        const drains3 = yield* takeDrains(["everything"]);
        yield* threads.dispatch({
          type: "queued-run.start",
          commandId: CommandId.make(`command:send-now-b:${explicitName}`),
          threadId: t3,
          runId: second3.id,
        });
        yield* threads.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make(`command:edit-a:${explicitName}`),
          threadId: t3,
          runId: held3.id,
          text: "edited A to Auto for explicit send now",
          modelSelection: autoSelection,
          editedBy: personEditor,
        });
        const sendNowACmd = CommandId.make(`command:send-now-a:${explicitName}`);
        yield* threads.dispatch({
          type: "queued-run.start",
          commandId: sendNowACmd,
          threadId: t3,
          runId: held3.id,
        });
        assert.deepEqual(routedConstraintRuns, [held3.id]);
        assert.deepEqual(routedSelectRequests, [sendNowACmd]);
        const afterSendNowA = yield* runsOf(t3);
        assert.isUndefined(afterSendNowA.find((run) => run.id === held3.id)?.queueNeedsAutoRoute);
        assert.isDefined(afterSendNowA.find((run) => run.id === held3.id)?.autoRoute);
        assert.equal(
          afterSendNowA.find((run) => run.id === held3.id)?.repoCapStartedByPerson,
          true,
        );
        assert.isUndefined(
          afterSendNowA.find((run) => run.id === second3.id)?.repoCapStartedByPerson,
        );
        while (drains3.length > 0) yield* endInnermostDrain(drains3);
        assert.deepEqual(
          (yield* startedRuns(t3)).map((run) => run.id),
          [held3.id],
        );
      }
    }).pipe(Effect.provide(layerService));
  },
);

it.effect.each([
  { name: "delivery head A alone needs Auto", needsAuto: "head" as const },
  { name: "deferred pick B alone needs Auto", needsAuto: "picked" as const },
  { name: "neither message needs Auto", needsAuto: "none" as const },
])(
  "MCP Resume preserves a deferred human Send now pick when $name and keeps Auto proof aligned with delivery",
  ({ needsAuto }) => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    const routedConstraintRuns: Array<RunId | undefined> = [];
    const routedSelectRequests: Array<CommandId> = [];
    const autoDecision = {
      version: 1 as const,
      selection: modelSelection,
      driver,
      entitlement: "codex-plan",
      decidedAt: "2026-12-08T12:00:00Z",
      workClass: "interactive" as const,
      reason: "only_available" as const,
      alternative: null,
      observedAt: null,
      resetsAt: null,
      inventory: "measured" as const,
    };
    const layerService = Layer.merge(
      ThreadManagementService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerTest,
            CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase)),
            ServerSettings.layerTest({
              providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
            }),
            Layer.mock(AccountRouting.AccountRouting)({
              route: (input) => Effect.succeed(input.selection),
              getAutoRoutingConstraints: (_threadId, runId) =>
                Effect.sync(() => {
                  routedConstraintRuns.push(runId);
                  return undefined;
                }),
            }),
            Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
              withAdmission: (effect) => effect,
              select: (input) =>
                Effect.sync(() => {
                  routedSelectRequests.push(input.requestId);
                  return autoDecision;
                }),
            }),
          ),
        ),
      ),
      layerAdmission(slots, attempts),
    );
    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const autoSelection = { ...modelSelection, quotaAwareAuto: true as const };
      const personEditor = { createdBy: "user" as const, creationSource: "web" as const };
      const name = `mcp-resume-preserves-human-pick-${needsAuto}`;

      const { childThreadId: threadId, held } = yield* delegateHeld(name, { memory: false });
      const [second] = yield* agentSend(threadId, `${name}-next`, false);
      assert.isDefined(second);
      const drains = yield* takeDrains(["everything"]);
      yield* threads.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make(`command:human-send-now:${name}`),
        threadId,
        runId: second.id,
      });
      if (needsAuto !== "none") {
        const editTarget = needsAuto === "picked" ? second.id : held.id;
        yield* threads.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make(`command:edit:${name}`),
          threadId,
          runId: editTarget,
          text: `edited ${needsAuto} to Auto before MCP resume`,
          modelSelection: autoSelection,
          editedBy: personEditor,
        });
      }

      // MCP Resume while drain is active must preserve B's human pick and align Auto proof with B.
      const mcpResumeCmd = CommandId.make(`command:mcp-resume:${name}`);
      yield* threads.dispatch({
        type: "queue.resume",
        commandId: mcpResumeCmd,
        threadId,
        respectRepoCapHold: true,
      });
      if (needsAuto === "picked") {
        assert.deepEqual(routedConstraintRuns, [second.id]);
        assert.deepEqual(routedSelectRequests, [mcpResumeCmd]);
      } else {
        assert.deepEqual(routedConstraintRuns, []);
        assert.deepEqual(routedSelectRequests, []);
      }
      const afterMcpResume = yield* runsOf(threadId);
      assert.equal(
        afterMcpResume.find((run) => run.id === second.id)?.repoCapStartedByPerson,
        true,
      );
      assert.isUndefined(afterMcpResume.find((run) => run.id === held.id)?.repoCapStartedByPerson);

      // Ending the drain must start B (never A and never stalling on A's Auto requirement).
      while (drains.length > 0) yield* endInnermostDrain(drains);
      assert.deepEqual(
        (yield* startedRuns(threadId)).map((run) => run.id),
        [second.id],
      );
    }).pipe(Effect.provide(layerService));
  },
);

const sessionAdapter = (
  startTurn: ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"],
): ProviderAdapter.ProviderAdapterV2["Service"] => ({
  ...adapter,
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
          cwd: session.runtimePolicy.cwd ?? process.cwd(),
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.fromQueue(events),
        ensureThread: ({ existingProviderThread }) =>
          existingProviderThread === undefined
            ? Effect.die("missing thread")
            : Effect.succeed(existingProviderThread),
        resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
        startTurn,
        steerTurn: () => Effect.void,
        interruptTurn: () => Effect.void,
        respondToRuntimeRequest: () => Effect.die("unused"),
        readThreadSnapshot: () => Effect.die("unused"),
        rollbackThread: () => Effect.die("unused"),
        forkThread: () => Effect.die("unused"),
      };
    }),
});

it.effect("a refused second attempt keeps the first delivery and retries in its slot", () => {
  const name = "repo-cap-retry-after-delivery";
  const refusing = sessionAdapter((turn) =>
    Effect.fail(
      new ProviderAdapter.ProviderAdapterTurnStartError({
        driver,
        threadId: turn.threadId,
        providerThreadId: turn.providerThread.id,
        runId: turn.runId,
        beforePrompt: true,
        cause: new Error("connect ECONNRESET"),
      }),
    ),
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const threadId = yield* createIdleThread(name, yield* checkpointWorkspace(name));
    const [run] = yield* agentSend(threadId, name, false);
    assert.isDefined(run);
    const first = (yield* orchestrator.getThreadProjection(threadId)).attempts[0]!;
    const now = yield* DateTime.now;
    const startedAt = DateTime.subtract(now, { minutes: 1 });
    const scope = {
      threadId,
      runId: run.id,
      nodeId: first.rootNodeId,
      providerInstanceId: instanceId,
      occurredAt: now,
    };
    const providerTurnId = ProviderTurnId.make("turn:first-delivery");
    const secondId = RunAttemptId.make("attempt:steering-restart");
    // A steer restarts the same admitted launch. Only the first attempt reached the provider.
    yield* sink.write({
      events: [
        {
          ...scope,
          id: EventId.make("event:first-delivery"),
          type: "provider-turn.updated",
          payload: {
            id: providerTurnId,
            providerThreadId: first.providerThreadId,
            runAttemptId: first.id,
            nodeId: first.rootNodeId,
            nativeTurnRef: null,
            ordinal: 1,
            status: "interrupted",
            startedAt,
            completedAt: now,
          },
        },
        {
          ...scope,
          id: EventId.make("event:first-attempt"),
          type: "run-attempt.updated",
          payload: { ...first, providerTurnId, status: "interrupted", startedAt, completedAt: now },
        },
        {
          ...scope,
          id: EventId.make("event:second-attempt"),
          type: "run-attempt.created",
          payload: { ...first, id: secondId, attemptOrdinal: 2, reason: "steering_restart" },
        },
        {
          ...scope,
          id: EventId.make("event:second-start"),
          type: "run.updated",
          payload: { ...run, repoCapLaunch: "slot", activeAttemptId: secondId, startedAt },
        },
      ],
    });
    yield* worker.drain();
    const failed = yield* orchestrator.getThreadProjection(threadId);
    const finalized = failed.runs[0]!;
    assert.equal(finalized.status, "failed");
    assert.deepEqual(finalized.startedAt, startedAt);
    assert.isTrue(
      failed.turnItems.some(
        (item) =>
          item.type === "error" &&
          item.failure.code === ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
      ),
    );
    const holdsSlot = projections
      .getRepoCapacityWorktrees()
      .pipe(Effect.map((rows) => rows.some((row) => row.threadId === threadId)));
    assert.isTrue(yield* holdsSlot);
    const plan = networkRecoveryPlan(
      {
        threadId,
        run: finalized,
        overloaded: false,
        undelivered: true,
        heldQueue: false,
        lastWorkAt: null,
      },
      DateTime.toEpochMillis(now),
    );
    assert.isNotNull(plan);
    yield* orchestrator.dispatch(plan!.command);
    const retried = (yield* runsOf(threadId))[0]!;
    assert.equal(retried.status, "starting");
    assert.deepEqual(retried.startedAt, startedAt);
    assert.isTrue(orchestrationV2RunAwaitsMemory(retried));
    assert.isTrue(yield* holdsSlot);

    // The slot belongs to the whole run, but a restart must recover the still-unsent attempt.
    yield* orchestrator.dispatch({
      type: "run.memory-admit",
      commandId: CommandId.make("command:admit-retried-attempt"),
      threadId,
      runId: run.id,
    });
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    yield* recovery.reconcile("startup");
    yield* worker.drain();
    const resumed = yield* orchestrator.getThreadProjection(threadId);
    const current = resumed.runs[0]!;
    assert.equal(current.status, "starting");
    assert.equal(current.activeAttemptId, secondId);
    assert.deepEqual(current.startedAt, startedAt);
    assert.isTrue(orchestrationV2RunAwaitsMemory(current));
    assert.isTrue(yield* holdsSlot);
    assert.deepEqual(
      restartRetryNotices(run.id, resumed.turnItems).map((notice) => notice.delivery),
      ["unsent"],
    );
  }).pipe(Effect.provide(layerWithRestart(name, { free: 0 }, [], { adapter: refusing })));
});

it.effect(
  "archiving or promoting a queued run clears repoCapStartedByPerson on every cancelled run",
  () => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    const steerableAdapter = sessionAdapter(() => Effect.die("unused"));
    const dbLayer = SqlitePersistence.layerMemory;
    const steerableLayer = Layer.mergeAll(
      dbLayer,
      ProjectionStore.layer.pipe(Layer.provide(dbLayer)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "repo-cap-archive-promote" },
        ProviderAdapterRegistry.layerFromAdapters([steerableAdapter]),
        { databaseLayer: dbLayer, runEffectWorker: false },
      ),
      layerAdmission(slots, attempts),
    ).pipe(Layer.provideMerge(UpdateDrain.layer));
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;

      // Case 1: Archiving a thread during a deferred Send now clears repoCapStartedByPerson.
      const archiveName = "archive-clears-person-pick";
      const { childThreadId: archiveThread, held: archiveHeld } = yield* delegateHeld(archiveName, {
        memory: false,
      });
      const [archiveSecond] = yield* agentSend(archiveThread, `${archiveName}-next`, false);
      assert.isDefined(archiveSecond);
      const drains1 = yield* takeDrains(["everything"]);
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make(`command:send-now:${archiveName}`),
        threadId: archiveThread,
        runId: archiveSecond.id,
      });
      assert.equal(
        (yield* runsOf(archiveThread)).find((run) => run.id === archiveSecond.id)
          ?.repoCapStartedByPerson,
        true,
      );
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make(`command:archive:${archiveName}`),
        threadId: archiveThread,
      });
      const afterArchive = yield* runsOf(archiveThread);
      assert.equal(afterArchive.find((run) => run.id === archiveHeld.id)?.status, "cancelled");
      assert.equal(afterArchive.find((run) => run.id === archiveSecond.id)?.status, "cancelled");
      assert.isUndefined(
        afterArchive.find((run) => run.id === archiveSecond.id)?.repoCapStartedByPerson,
      );
      while (drains1.length > 0) yield* Scope.close(drains1.pop()!, Exit.void);

      // Case 2: Promoting a queued run into a steer clears repoCapStartedByPerson on the cancelled run.
      const promoteName = "promote-clears-person-pick";
      const { childThreadId: promoteThread, held: promoteHeld } = yield* delegateHeld(promoteName, {
        memory: false,
      });
      const drains2 = yield* takeDrains(["everything"]);
      const promoteMsgId = MessageId.make(`message:${promoteName}-next`);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:queue-user:${promoteName}`),
        threadId: promoteThread,
        messageId: promoteMsgId,
        text: "Person message queued behind held launch",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
        modelSelection,
      });
      const promoteSecond = (yield* runsOf(promoteThread)).find(
        (run) => run.userMessageId === promoteMsgId,
      );
      assert.isDefined(promoteSecond);
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make(`command:send-now:${promoteName}`),
        threadId: promoteThread,
        runId: promoteSecond.id,
      });
      assert.equal(
        (yield* runsOf(promoteThread)).find((run) => run.id === promoteSecond.id)
          ?.repoCapStartedByPerson,
        true,
      );
      const beforePromote = yield* orchestrator.getThreadProjection(promoteThread);
      const activeRun = beforePromote.runs.find((run) => run.id === promoteHeld.id)!;
      const pickedRun = beforePromote.runs.find((run) => run.id === promoteSecond.id)!;
      const now = activeRun.requestedAt;
      const providerSessionId = ProviderSessionId.make(`provider-session:${promoteName}`);
      yield* sessionManager.open({
        threadId: promoteThread,
        providerSessionId,
        modelSelection,
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        },
      });
      const providerThreadId =
        activeRun.providerThreadId ?? ProviderThreadId.make(`provider-thread:${promoteName}`);
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:promote-provider-thread:${promoteName}`),
            type: "provider-thread.updated",
            threadId: promoteThread,
            runId: activeRun.id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: providerThreadId,
              appThreadId: promoteThread,
              driver,
              providerInstanceId: instanceId,
              providerSessionId,
              nativeThreadRef: { driver, nativeId: `native:${promoteName}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "active",
              ownerNodeId: null,
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make(`event:promote-provider-turn:${promoteName}`),
            type: "provider-turn.updated",
            threadId: promoteThread,
            runId: activeRun.id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make(`provider-turn:${promoteName}`),
              providerThreadId,
              runAttemptId: activeRun.activeAttemptId!,
              nodeId: activeRun.rootNodeId!,
              nativeTurnRef: { driver, nativeId: `native-turn:${promoteName}`, strength: "strong" },
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
          {
            id: EventId.make(`event:promote-run-running:${promoteName}`),
            type: "run.updated",
            threadId: promoteThread,
            runId: activeRun.id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...activeRun,
              status: "running",
              providerThreadId,
              queuePosition: null,
              startedAt: now,
            },
          },
        ],
      });
      while (drains2.length > 0) yield* Scope.close(drains2.pop()!, Exit.void);
      assert.equal(
        (yield* runsOf(promoteThread)).find((run) => run.id === pickedRun.id)
          ?.repoCapStartedByPerson,
        true,
      );
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make(`command:promote:${promoteName}`),
        threadId: promoteThread,
        queuedRunId: pickedRun.id,
        targetRunId: activeRun.id,
      });
      const afterPromote = yield* runsOf(promoteThread);
      const cancelledPromoted = afterPromote.find((run) => run.id === pickedRun.id);
      assert.equal(cancelledPromoted?.status, "cancelled");
      assert.isUndefined(cancelledPromoted?.repoCapStartedByPerson);
    }).pipe(Effect.provide(steerableLayer));
  },
);

const layerWithOnQueueStart = (
  name: string,
  slots: { free: number },
  attempts: Array<ThreadId | undefined>,
  onCanStartQueuedRun: (threadId: ThreadId) => Effect.Effect<void>,
) => {
  const dbLayer = SqlitePersistence.layerMemory;
  const wrappedReplay = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: dbLayer,
      runEffectWorker: false,
      wrapProjectionStore: (store) => ({
        ...store,
        canStartQueuedRun: (threadId) =>
          onCanStartQueuedRun(threadId).pipe(Effect.andThen(store.canStartQueuedRun(threadId))),
      }),
    },
  );
  return Layer.mergeAll(
    dbLayer,
    ProjectionStore.layer.pipe(Layer.provide(dbLayer)),
    wrappedReplay,
    layerAdmission(slots, attempts),
  ).pipe(Layer.provideMerge(UpdateDrain.layer));
};

it.effect.each([
  {
    edge: "relaxes from everything to automatic (first person-edited, second agent-authored)",
    initialDrains: ["automatic", "everything"] as const,
    personEdit: "first" as const,
    transition: "relax" as const,
    expectedImmediateStarts: [] as ReadonlyArray<"second">,
    expectedFirstDrainHold: undefined,
    expectedSecondDrainHold: true as true | undefined,
  },
  {
    edge: "tightens from automatic to everything (first agent-authored, second person-edited)",
    initialDrains: ["automatic"] as const,
    personEdit: "second" as const,
    transition: "tighten" as const,
    expectedImmediateStarts: [] as ReadonlyArray<"second">,
    expectedFirstDrainHold: true as true | undefined,
    expectedSecondDrainHold: true as true | undefined,
  },
  {
    edge: "ends completely (both agent-authored)",
    initialDrains: ["automatic"] as const,
    personEdit: "none" as const,
    transition: "end" as const,
    expectedImmediateStarts: ["second"] as ReadonlyArray<"second">,
    expectedFirstDrainHold: undefined,
    expectedSecondDrainHold: undefined,
  },
])(
  "a person's second Send now keeps only their latest pick when the update drain $edge after commit",
  ({
    initialDrains,
    personEdit,
    transition,
    expectedImmediateStarts,
    expectedFirstDrainHold,
    expectedSecondDrainHold,
  }) => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    let targetThreadId: ThreadId | null = null;
    let triggerDrainChange: (() => Effect.Effect<void>) | null = null;
    let changed = false;
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const name = `second-pick-drain-${transition}`;
      const { childThreadId, held } = yield* delegateHeld(name, { memory: true });
      const [second] = yield* agentSend(childThreadId, `${name}-next`, false);
      assert.isDefined(second);
      if (personEdit !== "none") {
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make(`command:edit-person:${name}`),
          threadId: childThreadId,
          runId: personEdit === "first" ? held.id : second.id,
          text: "Person-edited queued prompt",
          editedBy: { createdBy: "user", creationSource: "web" },
        });
      }
      const drains = yield* takeDrains(initialDrains);
      const sendNow = (runId: RunId, which: string) =>
        orchestrator.dispatch({
          type: "queued-run.start",
          commandId: CommandId.make(`command:send-now:${name}:${which}`),
          threadId: childThreadId,
          runId,
        });
      // First Send now commits and records `held` as the initial person pick.
      yield* sendNow(held.id, "first");
      assert.deepEqual(
        (yield* runsOf(childThreadId))
          .filter((run) => run.status === "queued" && run.repoCapStartedByPerson === true)
          .map((run) => run.id),
        [held.id],
      );

      // Flip the update drain right after the second Send now commits, before reconciliation runs.
      targetThreadId = childThreadId;
      triggerDrainChange = () =>
        Effect.gen(function* () {
          if (transition === "relax" || transition === "end") {
            yield* Scope.close(drains.pop()!, Exit.void);
          } else {
            const added = yield* takeDrains(["everything"]);
            drains.push(...added);
          }
        });

      yield* sendNow(second.id, "second");
      assert.isTrue(changed);

      const runsAfterSecond = yield* runsOf(childThreadId);
      const firstAfter = runsAfterSecond.find((run) => run.id === held.id);
      const secondAfter = runsAfterSecond.find((run) => run.id === second.id);
      const immediateStarts = (yield* startedRuns(childThreadId)).map((run) => run.id);
      assert.deepEqual(
        immediateStarts,
        expectedImmediateStarts.map(() => second.id),
      );
      assert.equal(firstAfter?.status, "queued");
      assert.equal(firstAfter?.repoCapStartedByPerson, undefined);
      assert.equal(firstAfter?.queueHeldByUpdateDrain, expectedFirstDrainHold);
      if (expectedImmediateStarts.length === 0) {
        assert.deepEqual(
          runsAfterSecond
            .filter((run) => run.status === "queued" && run.repoCapStartedByPerson === true)
            .map((run) => run.id),
          [second.id],
        );
        assert.equal(secondAfter?.queueHeldByUpdateDrain, expectedSecondDrainHold);
        while (drains.length > 0) yield* endInnermostDrain(drains);
      } else {
        assert.isFalse(orchestrationV2RunAwaitsMemory(secondAfter!));
      }

      const finalStarted = yield* startedRuns(childThreadId);
      assert.deepEqual(
        {
          started: finalStarted.map((run) => run.id),
          waitsForMemory: finalStarted.map((run) => orchestrationV2RunAwaitsMemory(run)),
          capAsked: attempts,
        },
        { started: [second.id], waitsForMemory: [false], capAsked: [] },
      );
    }).pipe(
      Effect.provide(
        layerWithOnQueueStart(
          `repo-cap-second-pick-drain-${transition}`,
          slots,
          attempts,
          (tid) => {
            if (changed || tid !== targetThreadId || triggerDrainChange === null)
              return Effect.void;
            changed = true;
            return triggerDrainChange();
          },
        ),
      ),
    );
  },
);

it.effect.each([
  { order: "wake_first" as const, label: "repository wake worker runs before resumeQueuedRuns" },
  { order: "resume_first" as const, label: "resumeQueuedRuns runs before repository wake worker" },
])(
  "the repository wake worker never overtakes a deferred human Send now pick when $label",
  ({ order }) => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    const allowDrainResume = Deferred.makeUnsafe<void>();
    const dbLayer = SqlitePersistence.layerMemory;
    const orderedLayer = Layer.mergeAll(
      dbLayer,
      ProjectionStore.layer.pipe(Layer.provide(dbLayer)),
      ProviderReplayHarness.layerWithRegistry(
        { name: `repo-cap-wake-human-order-${order}` },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          databaseLayer: dbLayer,
          runEffectWorker: false,
          wrapProjectionStore: (store) => ({
            ...store,
            getRecoveryThreadIds: (kind) =>
              order === "wake_first" && kind === "delegated-completions"
                ? Deferred.await(allowDrainResume).pipe(
                    Effect.andThen(store.getRecoveryThreadIds(kind)),
                  )
                : store.getRecoveryThreadIds(kind),
          }),
        },
      ),
      layerAdmission(slots, attempts),
    ).pipe(Layer.provideMerge(UpdateDrain.layer));
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const queue = yield* RepoCapWakeQueue.make;
      const name = `wake-never-overtakes-human-${order}`;

      const { childThreadId, held } = yield* delegateHeld(name, { memory: false });
      const [second] = yield* agentSend(childThreadId, `${name}-b`, false);
      assert.isDefined(second);

      // Person selects B during an update drain, then an agent queues C held for the repo cap.
      const drains = yield* takeDrains(["everything"]);
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make(`command:send-now-b:${name}`),
        threadId: childThreadId,
        runId: second.id,
      });
      const [third] = yield* agentSend(childThreadId, `${name}-c`, true);
      assert.isDefined(third);
      const beforeDrainEnd = yield* runsOf(childThreadId);
      assert.equal(
        beforeDrainEnd.find((run) => run.id === second.id)?.repoCapStartedByPerson,
        true,
      );
      assert.equal(beforeDrainEnd.find((run) => run.id === third.id)?.queueHeldByRepoCap, true);

      // Drain ends while a repository slot IS open.
      while (drains.length > 0) yield* Scope.close(drains.pop()!, Exit.void);
      slots.free = 1;

      if (order === "wake_first") {
        // The drain watcher is paused before resumeQueuedRuns so RepoCapWakeQueue runs first.
        yield* queue.queueChanged;
        assert.deepEqual(attempts, []);
        const afterWake = yield* runsOf(childThreadId);
        assert.equal(afterWake.find((run) => run.id === third.id)?.status, "queued");
        assert.equal(afterWake.find((run) => run.id === second.id)?.status, "queued");
        assert.equal(afterWake.find((run) => run.id === second.id)?.repoCapStartedByPerson, true);

        // Even a direct run.repo-cap-admit race under the thread lock must not start C ahead of B.
        yield* orchestrator.dispatch({
          type: "run.repo-cap-admit",
          commandId: CommandId.make(`command:admit-race:${name}`),
          threadId: childThreadId,
          runId: third.id,
        });
        const afterRace = yield* runsOf(childThreadId);
        assert.equal(afterRace.find((run) => run.id === third.id)?.status, "queued");
        assert.equal(afterRace.find((run) => run.id === second.id)?.status, "queued");
        assert.equal(afterRace.find((run) => run.id === second.id)?.repoCapStartedByPerson, true);

        yield* Deferred.succeed(allowDrainResume, undefined);
        yield* orchestrator.resumeQueuedRuns;
      } else {
        yield* orchestrator.resumeQueuedRuns;
        yield* queue.queueChanged;
      }

      const after = yield* runsOf(childThreadId);
      assert.deepEqual(
        (yield* startedRuns(childThreadId)).map((run) => run.id),
        [second.id],
      );
      assert.equal(after.find((run) => run.id === held.id)?.status, "queued");
      assert.equal(after.find((run) => run.id === third.id)?.status, "queued");
      assert.deepEqual(attempts, []);
    }).pipe(Effect.provide(orderedLayer));
  },
);

it.effect.each([
  { start: "admission", by: "a workflow's", workflow: true },
  { start: "admission", by: "the server's", workflow: false },
  { start: "Send now", by: "a workflow's", workflow: true },
] as const)(
  "after Stop interrupts $start before the provider starts, $by message waits for a slot and then for the launch's memory",
  ({ start, workflow }) => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const name = `stopped-${start}-${workflow ? "workflow" : "server"}`;
      const { childThreadId, held } = yield* delegateHeld(name, { memory: true });
      yield* orchestrator.dispatch({
        type: start === "Send now" ? "queued-run.start" : "run.repo-cap-admit",
        commandId: CommandId.make(`command:start:${name}`),
        threadId: childThreadId,
        runId: held.id,
      });
      const initial = (yield* startedRuns(childThreadId))[0]!;
      assert.equal(orchestrationV2RunAwaitsMemory(initial), start === "admission");
      yield* stopThread(childThreadId, name);
      const stopped = (yield* runsOf(childThreadId)).find((run) => run.id === held.id);
      const messageId = MessageId.make(`message:${name}:next`);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:msg:${name}:next`),
        threadId: childThreadId,
        messageId,
        text: "Next round",
        attachments: [],
        ...(workflow
          ? {
              dispatchMode: { type: "queue_after_active" as const },
              explicitQueue: true as const,
              createdBy: "system" as const,
            }
          : { dispatchMode: { type: "start_immediately" as const }, createdBy: "agent" as const }),
        creationSource: "server",
        modelSelection,
      });
      const sentRun = runsOf(childThreadId).pipe(
        Effect.map((runs) => runs.find((run) => run.userMessageId === messageId)),
      );
      const sent = yield* sentRun;
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      const whileFull = yield* sentRun;
      slots.free = 1;
      yield* queue.queueChanged;
      const started = yield* sentRun;

      assert.deepEqual(
        { status: stopped?.status, startedAt: stopped?.startedAt },
        { status: "interrupted", startedAt: null },
      );
      assert.deepEqual(
        {
          status: sent?.status,
          heldByRepoCap: sent?.queueHeldByRepoCap,
          whileFull: whileFull?.status,
        },
        { status: "queued", heldByRepoCap: true, whileFull: "queued" },
      );
      assert.notEqual(started?.status, "queued");
      assert.isTrue(orchestrationV2RunAwaitsMemory(started!));
      assert.deepEqual(started?.memoryAdmission?.waitingSince, held.requestedAt);
    }).pipe(Effect.provide(Layer.merge(layerTest, layerAdmission(slots, attempts))));
  },
);

it.effect(
  "a follow-up queued before the provider started skips the launch's memory wait after it ran",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { childThreadId, held } = yield* delegateHeld("memory-once", { memory: true });
      const [next] = yield* agentSend(childThreadId, "memory-once-next", false);
      const admit = (runId: RunId) =>
        orchestrator.dispatch({
          type: "run.repo-cap-admit",
          commandId: CommandId.make(`command:admit:${runId}`),
          threadId: childThreadId,
          runId,
        });
      yield* admit(held.id);
      yield* orchestrator.dispatch({
        type: "run.memory-admit",
        commandId: CommandId.make("command:memory-admit:once"),
        threadId: childThreadId,
        runId: held.id,
      });
      const first = (yield* startedRuns(childThreadId))[0]!;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make(`event:complete:${held.id}`),
        type: "run.updated",
        threadId: childThreadId,
        runId: held.id,
        occurredAt: now,
        payload: { ...first, status: "completed", startedAt: now, completedAt: now },
      });

      yield* admit(next!.id);
      const followUp = (yield* runsOf(childThreadId)).find((run) => run.id === next!.id);
      assert.equal(followUp?.status, "starting");
      assert.isUndefined(followUp?.memoryAdmission);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "after Stop ends a held worktree launch's setup, an agent's send waits for its worktree, not for a repository slot",
  () => {
    const slots = { free: 1 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const name = "stopped-worktree-setup";
      const { childThreadId, held } = yield* delegateHeld(name, {
        memory: false,
        workspace: worktreeSetup,
      });
      const [second] = yield* agentSend(childThreadId, `${name}-next`, false);
      yield* orchestrator.dispatch({
        type: "run.repo-cap-admit",
        commandId: CommandId.make(`command:repo-cap-admit:${name}`),
        threadId: childThreadId,
        runId: held.id,
      });
      yield* stopThread(childThreadId, name);
      const [fresh] = yield* agentSend(childThreadId, `${name}-fresh`, false);
      const queue = yield* RepoCapWakeQueue.make;

      yield* queue.queueChanged;
      const freshRun = (yield* runsOf(childThreadId)).find((run) => run.id === fresh!.id);

      assert.deepEqual(
        {
          status: freshRun?.status,
          held: freshRun?.queueHeld,
          heldByRepoCap: freshRun?.queueHeldByRepoCap,
        },
        { status: "queued", held: true, heldByRepoCap: undefined },
      );
      assert.deepEqual(
        {
          started: (yield* startedRuns(childThreadId)).map((run) => run.id),
          prepares: yield* Effect.forEach([held.id, second!.id, fresh!.id], workspacePreparesOf),
        },
        { started: [held.id], prepares: [1, 0, 0] },
      );
    }).pipe(Effect.provide(Layer.merge(layerTest, layerAdmission(slots, attempts))));
  },
);

it.effect.each([
  { change: "moved ahead of it", reorder: true },
  { change: "left after it was cancelled", reorder: false },
] as const)(
  "a follow-up $change starts a held worktree delegation in a new worktree, reserved as one",
  ({ reorder }) => {
    const reservedWorktrees: Array<boolean> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const name = `worktree-follow-up-${reorder ? "moved" : "cancelled"}`;
      const { childThreadId, held } = yield* delegateHeld(name, {
        memory: false,
        workspace: worktreeSetup,
      });
      const [followUp] = yield* agentSend(childThreadId, `${name}-next`, false);
      yield* orchestrator.dispatch(
        reorder
          ? {
              type: "queued-run.reorder",
              commandId: CommandId.make(`command:reorder:${name}`),
              threadId: childThreadId,
              runId: followUp!.id,
              beforeRunId: held.id,
            }
          : {
              type: "queued-run.cancel",
              commandId: CommandId.make(`command:cancel:${name}`),
              threadId: childThreadId,
              runId: held.id,
            },
      );
      const queue = yield* RepoCapWakeQueue.make;

      yield* queue.queueChanged;
      const started = (yield* runsOf(childThreadId)).find((run) => run.id === followUp!.id);
      const prepares = yield* workspacePreparesOf(followUp!.id);

      assert.equal(held.workspacePreparation?.type, "worktree");
      assert.notEqual(started?.status, "queued");
      assert.deepEqual(
        { workspacePreparation: started?.workspacePreparation, prepares, reservedWorktrees },
        { workspacePreparation: held.workspacePreparation, prepares: 1, reservedWorktrees: [true] },
      );
    }).pipe(
      Effect.provide(
        Layer.merge(layerTest, layerWorktreeVolume({ full: false }, reservedWorktrees)),
      ),
    );
  },
);

const SHARED_CHECKOUT = "/worktrees/shared-checkout";
const sharedRepository: RepositoryIdentity = {
  canonicalKey: "github.com/gigazoro/codeship",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/gigazoro/codeship.git",
  },
};
const sharedProject = (id: ProjectId): Project => ({
  id,
  title: id,
  workspaceRoot: `/workspace/${id}`,
  repositoryIdentity: sharedRepository,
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
});

/**
 * The real admission and slot count over this file's store, at a cap of one, where the shared
 * checkout holds another thread's unmerged commits for every thread that works in it.
 */
const layerCountedAdmission = RepoConcurrencyAdmission.layerLive({ limit: 1 }).pipe(
  Layer.provide(
    Layer.mergeAll(
      // The per-repository limit applies in shadow mode. Enforce mode counts machine seats.
      ConfigProvider.layer(
        ConfigProvider.fromEnv({ env: { T3CODE_IMPLEMENTATION_ADMISSION: "shadow" } }),
      ),
      Layer.succeed(HostProcess.Platform, "linux" as NodeJS.Platform),
      MemoryAdmission.layerTest(),
      Layer.succeed(HostResources.WorkspaceStatFs, async () => ({
        blocks: 2 ** 31,
        bsize: 1,
        bavail: 2 ** 30,
      })),
      Layer.mock(ProjectService.ProjectService)({
        getWithRepositoryIdentity: (id) => Effect.succeedSome(sharedProject(id)),
      }),
      Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
        readRepositoryIdentity: () => Effect.succeed(sharedRepository),
      }),
      Layer.succeed(RepoWorktreeCapacity.RepoWorktreeCapacity, {
        read: ({ cwd }) =>
          Effect.succeed(cwd === SHARED_CHECKOUT ? RepoWorktreeCapacity.UNMERGED : null),
      }),
    ),
  ),
  Layer.provideMerge(layerTest),
);

it.effect.each([
  { entry: "an agent's send to a thread made in it, as create_threads or a launch", memory: false },
  { entry: "a task delegated into it that waits for memory", memory: true },
] as const)(
  "in a checkout another thread's changes fill, $entry waits held at the cap and starts alone once a slot frees",
  ({ memory }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const name = memory ? "shared-delegated" : "shared-launched";
      // Idle, it holds the only slot with the changes it left in the shared checkout.
      const holder = yield* createIdleThread(`${name}-holder`, SHARED_CHECKOUT);
      const holdWork = Effect.fn("test.repoCapWakeQueue.holdWork")(function* (which: string) {
        if (memory) {
          const { childThreadId, held } = yield* delegateHeld(`${name}-${which}`, {
            memory,
            reviewerCheckout: SHARED_CHECKOUT,
          });
          return { threadId: childThreadId, runId: held.id };
        }
        const threadId = yield* createIdleThread(`${name}-${which}`, SHARED_CHECKOUT);
        const [held] = yield* agentSend(threadId, `${name}-${which}`, true);
        return { threadId, runId: held!.id };
      });
      const first = yield* holdWork("first");
      yield* TestClock.adjust("1 millis");
      const second = yield* holdWork("second");
      const runOf = (work: typeof first) =>
        runsOf(work.threadId).pipe(Effect.map((runs) => runs.find((run) => run.id === work.runId)));
      const stillHeld = Effect.forEach([first, second], (work) =>
        runOf(work).pipe(Effect.map((run) => run?.queueHeldByRepoCap === true)),
      );
      const queue = yield* RepoCapWakeQueue.make;
      const recheck = Effect.gen(function* () {
        yield* TestClock.adjust("30 seconds");
        yield* queue.sweep;
        return yield* stillHeld;
      });

      yield* queue.queueChanged;
      const atCap = [yield* stillHeld, yield* recheck, yield* recheck, yield* recheck];
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make(`command:archive:${name}`),
        threadId: holder,
      });
      yield* queue.queueChanged;
      const freed = [yield* stillHeld, yield* recheck, yield* recheck];
      const started = yield* runOf(first);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:person:${name}`),
        threadId: second.threadId,
        messageId: MessageId.make(`message:person:${name}`),
        text: "Go ahead",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
        modelSelection,
      });
      const startedByPerson = yield* runOf(second);

      assert.deepEqual(
        atCap,
        Array.from({ length: 4 }, () => [true, true]),
      );
      assert.deepEqual(
        freed,
        Array.from({ length: 3 }, () => [false, true]),
      );
      assert.notEqual(started?.status, "queued");
      // A delegation the queue admitted waits for the memory queue, and keeps its slot meanwhile.
      assert.equal(orchestrationV2RunAwaitsMemory(started!), memory);
      assert.notEqual(startedByPerson?.status, "queued");
      assert.isUndefined(startedByPerson?.queueHeldByRepoCap);
    }).pipe(Effect.provide(layerCountedAdmission), withIsolatedMachineChecks),
);

/** `layerFreeSlots`, noting which thread each reservation woke. */
const layerAdmission = (slots: { free: number }, attempts: Array<ThreadId | undefined>) =>
  RepoConcurrencyAdmissionTestkit.layerFreeSlots(slots, (input) => {
    attempts.push(input.wakeThreadId);
  });

it.effect(
  "the queue starts held sends oldest first, one per free slot, and none while full",
  () => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const threadA = yield* createIdleThread("line-a");
      const threadB = yield* createIdleThread("line-b");
      const [runA] = yield* agentSend(threadA, "line-a", true);
      const [runB] = yield* agentSend(threadB, "line-b", true);
      const queue = yield* RepoCapWakeQueue.make;

      // Full: the oldest is refused, and so is the newer one, which needs a slot too.
      yield* queue.queueChanged;
      assert.deepEqual(attempts, [threadA, threadB]);
      assert.equal((yield* runsOf(threadA))[0]?.status, "queued");
      assert.equal((yield* runsOf(threadB))[0]?.status, "queued");
      assert.isTrue(yield* queue.isWaiting);

      // One slot frees: only the oldest starts; the cap is never exceeded.
      slots.free = 1;
      yield* queue.queueChanged;
      assert.notEqual(
        (yield* runsOf(threadA)).find((run) => run.id === runA?.id)?.status,
        "queued",
      );
      assert.equal((yield* runsOf(threadB)).find((run) => run.id === runB?.id)?.status, "queued");
      assert.equal(slots.free, 0);

      // The next slot starts the next one, and the line is empty.
      slots.free = 1;
      yield* queue.queueChanged;
      assert.notEqual(
        (yield* runsOf(threadB)).find((run) => run.id === runB?.id)?.status,
        "queued",
      );
      assert.isFalse(yield* queue.isWaiting);
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      assert.deepEqual(yield* projections.getRepoCapHeldRuns(), []);
    }).pipe(Effect.provide(Layer.merge(layerTest, layerAdmission(slots, attempts))));
  },
);

const autoDecisionFor = (selection: ModelSelection): AutoRouteDecision => ({
  version: 1,
  selection,
  driver,
  entitlement: "codex-plan",
  decidedAt: "2026-12-28T12:00:00Z",
  workClass: "delegated",
  reason: "only_available",
  alternative: null,
  observedAt: null,
  resetsAt: null,
  inventory: "measured",
});

it.effect.each([
  {
    name: "its parent's own model, named",
    selection: modelSelection,
    autoRoute: undefined,
  },
  {
    name: "another named model",
    selection: { ...modelSelection, model: "gpt-5.5" },
    autoRoute: undefined,
  },
  {
    name: "an Auto decision of its own",
    selection: { ...modelSelection, model: "gpt-5.5" },
    autoRoute: autoDecisionFor({ ...modelSelection, model: "gpt-5.5" }),
  },
])(
  "a free slot starts a task an Auto chat delegated on $name, and leaves the parent's route behind",
  ({ name, selection, autoRoute }) => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { childThreadId, held } = yield* delegateHeld(`auto-parent: ${name}`, {
        memory: false,
        parentAutoRoute: autoDecisionFor(modelSelection),
        childSelection: selection,
        ...(autoRoute === undefined ? {} : { childAutoRoute: autoRoute }),
      });
      assert.equal(held.queueHeldByRepoCap, true);
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      assert.deepEqual(yield* startedRuns(childThreadId), []);

      slots.free = 1;
      yield* queue.queueChanged;
      yield* queue.queueChanged;

      const { thread, runs } = yield* orchestrator.getThreadProjection(childThreadId);
      assert.equal(runs.length, 1);
      const [run] = runs;
      assert.notEqual(run?.status, "queued");
      assert.isUndefined(run?.queueNeedsAutoRoute);
      assert.deepEqual(run?.modelSelection, selection);
      assert.deepEqual(run?.autoRoute, autoRoute);
      assert.equal(thread.autoRouteOwnerRunId, autoRoute === undefined ? undefined : held.id);
      assert.equal(slots.free, 0);
    }).pipe(Effect.provide(Layer.merge(layerTest, layerAdmission(slots, attempts))));
  },
);

const reroutedSelection = { ...modelSelection, model: "gpt-5.5" };
const otherDriver = ProviderDriverKind.make("claudeAgent");
const otherInstanceId = ProviderInstanceId.make("claudeAgent");
const otherAdapter = { ...adapter, instanceId: otherInstanceId, driver: otherDriver };

/**
 * `layerTest` where the first account ran out after the task was queued, so its start moves it, and
 * with Auto's account check, which finds room while `accounts.haveRoom`.
 */
const layerAutoRoutes = (
  accounts: {
    haveRoom: boolean;
    checks: number;
    /** Whether the account a message would start on has no room, and there is no other to move to. */
    full?: boolean;
    finds?: ModelSelection;
    /** The provider of the account found. */
    driver?: ProviderDriverKind;
    /** What the latest check asked for. */
    asked?: AutoQuotaRouting.QuotaDestinationRequest;
  },
  slots: { free: number },
  whileChecking: Effect.Effect<void> = Effect.void,
) =>
  Layer.merge(
    ThreadManagementService.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          layerTestOn(
            ProviderReplayHarness.layerWithRegistry(
              { name: "repo-cap-auto-route" },
              ProviderAdapterRegistry.layerFromAdapters([adapter, otherAdapter]),
              {
                databaseLayer: layerDatabase,
                runEffectWorker: false,
                queueAccounts: Layer.mock(AccountRouting.AccountRouting)({
                  proveQueuedFunding: () => Effect.succeed(false),
                  failoverLaunch: ({ selection }) =>
                    Effect.sync(() =>
                      accounts.full
                        ? { selection, failover: null, queueBlocked: true }
                        : modelSelectionsEqual(selection, modelSelection)
                          ? { selection: reroutedSelection, failover: { reason: "usageLimit" } }
                          : { selection, failover: null },
                    ),
                }),
              },
            ),
          ),
          CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase)),
          ServerSettings.layerTest({
            providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
          }),
          Layer.mock(AccountRouting.AccountRouting)({
            route: (input) => Effect.succeed(input.selection),
            getAutoRoutingConstraints: () => Effect.undefined,
          }),
          Layer.unwrap(
            Effect.map(SqlClient.SqlClient, (sql) =>
              Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
                withAdmission: (effect) => effect,
                workflowFingerprint: (project, declarationId) =>
                  workflowRetryFingerprint(project, declarationId).pipe(
                    Effect.provideService(SqlClient.SqlClient, sql),
                  ),
                select: (request) =>
                  Effect.gen(function* () {
                    accounts.checks++;
                    accounts.asked = request;
                    yield* whileChecking;
                    if (accounts.haveRoom)
                      return {
                        ...autoDecisionFor(accounts.finds ?? reroutedSelection),
                        driver: accounts.driver ?? driver,
                      };
                    return yield* new AutoQuotaRouting.QuotaRouteUnavailable({
                      message: "No account has verified room.",
                    });
                  }),
              }),
            ),
          ).pipe(Layer.provide(layerDatabase)),
        ),
      ),
    ),
    layerAdmission(slots, []),
  );

/** The worker with its two sweeps run one after the other. The server runs them side by side. */
const makeRoutes = Effect.map(QueuedAutoRouteWorker.make, ({ notices, checks, affectedBy }) => ({
  affectedBy,
  sweep: Effect.andThen(notices.sweep, checks.sweep),
  queueChanged: Effect.andThen(notices.queueChanged, checks.queueChanged),
}));

/** A delegated Auto task in line for a slot, whose decision lapses when its account runs out. */
const delegateWithLapsedRoute = (name: string) =>
  delegateHeld(name, { memory: false, childAutoRoute: autoDecisionFor(modelSelection) });

const blockedNoticesIn = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { messages, runs } = yield* orchestrator.getThreadProjection(threadId);
    return messages
      .filter((message) => message.id.startsWith("message:queued-auto-blocked:"))
      .map((message) => ({
        text: message.text,
        status: runs.find((run) => run.userMessageId === message.id)?.status,
      }));
  });

// regression: AB#14894 a delegated Auto task was paused when its slot came, and nobody was told
it.effect(
  "a delegated Auto task whose route lapsed gets a verified one by itself, and its parent is told once while no account has room",
  () => {
    const accounts = { haveRoom: false, checks: 0 };
    const slots = { free: 5 };
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const name = "lapsed-route";
      const parentThreadId = ThreadId.make(`thread:${name}`);
      const { childThreadId, held } = yield* delegateWithLapsedRoute(name);
      const { childThreadId: otherThreadId } = yield* delegateHeld("other-task", { memory: false });
      const queue = yield* RepoCapWakeQueue.make;
      const routes = yield* makeRoutes;

      yield* queue.queueChanged;
      const [parked] = yield* runsOf(childThreadId);
      assert.deepEqual(
        [parked?.status, parked?.queueHeldByRepoCap, parked?.queueNeedsAutoRoute],
        ["queued", true, true],
      );
      assert.equal((yield* startedRuns(otherThreadId)).length, 1);

      // The wait takes no slot, starts nothing unfunded, and is told once.
      yield* routes.queueChanged;
      const freeSlots = slots.free;
      yield* Effect.repeat(
        Effect.gen(function* () {
          yield* TestClock.adjust("5 minutes");
          yield* routes.queueChanged;
          yield* queue.queueChanged;
        }),
        { times: 2 },
      );
      // A restarted server repeats no notice.
      yield* (yield* makeRoutes).queueChanged;
      assert.equal(slots.free, freeSlots);
      assert.deepEqual(yield* startedRuns(childThreadId), []);
      const blockedAt = (yield* runsOf(childThreadId))[0]?.queueAutoBlockedAt;
      assert.isDefined(blockedAt);
      const told = yield* blockedNoticesIn(parentThreadId);
      assert.equal(told.length, 1);
      assert.include(told[0]!.text, "is waiting for an account");
      assert.equal(told[0]!.status, "queued");

      accounts.haveRoom = true;
      yield* TestClock.adjust("5 minutes");
      yield* routes.sweep;
      yield* queue.queueChanged;
      yield* routes.queueChanged;
      yield* queue.queueChanged;

      const { thread, runs } = yield* orchestrator.getThreadProjection(childThreadId);
      assert.deepEqual(
        runs.map((run) => [run.id, run.status, run.autoRoute]),
        [[held.id, "starting", autoDecisionFor(reroutedSelection)]],
      );
      assert.equal(thread.autoRouteOwnerRunId, held.id);
      assert.isUndefined(runs[0]?.queueAutoBlockedAt);
      assert.equal(slots.free, freeSlots - 1);
      assert.deepEqual(
        (yield* blockedNoticesIn(parentThreadId)).map(({ status }) => status),
        ["cancelled"],
      );
    }).pipe(Effect.provide(layerAutoRoutes(accounts, slots)));
  },
);

it.effect("a run without a route is checked again no sooner than its delay", () => {
  const accounts = { haveRoom: false, checks: 0 };
  return Effect.gen(function* () {
    yield* delegateWithLapsedRoute("route-delay");
    yield* (yield* RepoCapWakeQueue.make).queueChanged;
    const routes = yield* makeRoutes;
    const checksAfter = (seconds: number) =>
      TestClock.adjust(`${seconds} seconds`).pipe(
        Effect.andThen(routes.queueChanged),
        Effect.andThen(Effect.sync(() => accounts.checks)),
      );
    assert.deepEqual(yield* Effect.forEach([0, 29, 1, 59, 1], checksAfter), [1, 1, 2, 2, 3]);
  }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
});

it.effect("a draining server checks no account, and routes and starts the task after it", () => {
  const accounts = { haveRoom: true, checks: 0 };
  const slots = { free: 5 };
  return Effect.gen(function* () {
    const { childThreadId, held } = yield* delegateWithLapsedRoute("route-after-drain");
    yield* (yield* RepoCapWakeQueue.make).queueChanged;
    const drains = yield* takeDrains(["everything"]);
    yield* (yield* makeRoutes).queueChanged;
    assert.equal(accounts.checks, 0);

    yield* endInnermostDrain(drains);
    // The restarted server builds both workers again.
    yield* TestClock.adjust("1 second");
    const queue = yield* RepoCapWakeQueue.make;
    const routes = yield* makeRoutes;
    yield* queue.queueChanged;
    yield* routes.queueChanged;
    yield* queue.queueChanged;
    assert.deepEqual(
      (yield* startedRuns(childThreadId)).map((run) => [run.id, run.autoRoute]),
      [[held.id, autoDecisionFor(reroutedSelection)]],
    );
  }).pipe(Effect.provide(layerAutoRoutes(accounts, slots)));
});

it.effect.each(["cancelled", "edited", "stopped"] as const)(
  "a route found for a task that was %s meanwhile is dropped",
  (change) => {
    const accounts = { haveRoom: true, checks: 0 };
    let whileChecking: Effect.Effect<void> = Effect.void;
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const name = `route-${change}`;
      const { childThreadId, held } = yield* delegateWithLapsedRoute(name);
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      const target = {
        commandId: CommandId.make(`command:${change}:${name}`),
        threadId: childThreadId,
        runId: held.id,
      };
      const pinned = { ...modelSelection, model: "gpt-5.6" };
      whileChecking = (
        change === "stopped"
          ? stopThread(childThreadId, name)
          : orchestrator.dispatch(
              change === "cancelled"
                ? { type: "queued-run.cancel", ...target }
                : {
                    type: "queued-run.edit",
                    ...target,
                    text: "On this model",
                    modelSelection: pinned,
                  },
            )
      ).pipe(Effect.provideService(Orchestrator.OrchestratorV2, orchestrator), Effect.orDie);

      yield* (yield* makeRoutes).queueChanged;
      yield* queue.queueChanged;

      assert.equal(accounts.checks, 1);
      const [run] = yield* runsOf(childThreadId);
      assert.isUndefined(run?.autoRoute);
      assert.deepEqual(
        [run?.status, run?.modelSelection.model],
        change === "edited"
          ? ["starting", pinned.model]
          : [change === "cancelled" ? "cancelled" : "queued", reroutedSelection.model],
      );
      if (change === "stopped") assert.equal(run?.queueHeld, true);
    }).pipe(
      Effect.provide(
        layerAutoRoutes(
          accounts,
          { free: 5 },
          Effect.suspend(() => whileChecking),
        ),
      ),
    );
  },
);

const lapsedParent = Effect.fn("test.repoCapWakeQueue.lapsedParent")(function* (name: string) {
  const { childThreadId } = yield* delegateWithLapsedRoute(name);
  yield* (yield* RepoCapWakeQueue.make).queueChanged;
  const parentThreadId = ThreadId.make(`thread:${name}`);
  yield* endTurn((yield* runsOf(parentThreadId))[0]!);
  return { parentThreadId, childThreadId };
});

// regression: AB#14894 the notice of a wait reopened a chat its person had settled
it.effect.each([{ type: "thread.unsettle", reason: "user" }, { type: "thread.pin" }] as const)(
  "a settled chat stays settled while its task waits for an account, and is told once $type opens it",
  (open) => {
    const accounts = { haveRoom: false, checks: 0 };
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const name = `parent ${open.type}`;
      const { parentThreadId: threadId, childThreadId } = yield* lapsedParent(name);
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`command:settle:${name}`),
        threadId,
      });
      const routes = yield* makeRoutes;
      const wakes = (change: OrchestrationV2ServerCommand) =>
        Effect.map(orchestrator.dispatch(change), ({ storedEvents }) =>
          storedEvents.some(({ event }) => routes.affectedBy(event)),
        );

      yield* Effect.repeat(routes.queueChanged, { times: 2 });
      assert.isDefined((yield* runsOf(childThreadId))[0]?.queueAutoBlockedAt);
      assert.deepEqual(yield* blockedNoticesIn(threadId), []);
      assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.settledAt);
      assert.isFalse(
        yield* wakes({
          type: "thread.metadata.update",
          commandId: CommandId.make(`command:rename:${name}`),
          threadId,
          title: "Renamed while settled",
        }),
      );

      assert.isTrue(
        yield* wakes({ ...open, commandId: CommandId.make(`command:open:${name}`), threadId }),
      );
      yield* Effect.repeat(routes.queueChanged, { times: 2 });
      assert.equal((yield* blockedNoticesIn(threadId)).length, 1);
    }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
  },
);

it.effect("a chat that opens while its notice is held back still wakes the notice", () => {
  const accounts = { haveRoom: false, checks: 0 };
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { parentThreadId: threadId } = yield* lapsedParent("parent-opening");
    const change = (type: "thread.settle" | "thread.pin") =>
      orchestrator.dispatch({
        type,
        commandId: CommandId.make(`command:${type}:${threadId}`),
        threadId,
      });
    yield* change("thread.settle");
    let woke: boolean | undefined;
    const openedAfterRead: ProjectionStore.ProjectionStoreV2["Service"] = {
      ...projections,
      getThreadRecords: (id, ...rest) =>
        projections.getThreadRecords(id, ...rest).pipe(
          Effect.tap(() =>
            id !== threadId || woke !== undefined
              ? Effect.void
              : change("thread.pin").pipe(
                  Effect.tap(({ storedEvents }) =>
                    Effect.sync(() => {
                      woke = storedEvents.some(({ event }) => routes.affectedBy(event));
                    }),
                  ),
                  Effect.orDie,
                ),
          ),
        ),
    };
    const routes: Effect.Success<typeof makeRoutes> = yield* makeRoutes.pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, openedAfterRead),
    );
    yield* Effect.repeat(routes.queueChanged, { times: 2 });
    assert.isTrue(woke);
    yield* routes.queueChanged;
    assert.equal((yield* blockedNoticesIn(threadId)).length, 1);
  }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
});

it.effect("a chat settled while its notice is on the way stays settled", () => {
  const accounts = { haveRoom: false, checks: 0 };
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { parentThreadId: threadId } = yield* lapsedParent("parent-settling");
    let sent = 0;
    const settledFirst: Orchestrator.OrchestratorV2["Service"] = {
      ...orchestrator,
      dispatch: (command) =>
        command.type !== "message.dispatch"
          ? orchestrator.dispatch(command)
          : Effect.gen(function* () {
              sent++;
              yield* orchestrator.dispatch({
                type: "thread.settle",
                commandId: CommandId.make(`command:settle:${threadId}`),
                threadId,
              });
              return yield* orchestrator.dispatch(command);
            }),
    };
    const routes = yield* makeRoutes.pipe(
      Effect.provideService(Orchestrator.OrchestratorV2, settledFirst),
    );
    yield* Effect.repeat(routes.queueChanged, { times: 3 });
    assert.equal(sent, 1);
    assert.deepEqual(yield* blockedNoticesIn(threadId), []);
    assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.settledAt);
  }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
});

// regression: AB#14894 a chat that opened again while it turned the notice down was told minutes late
it.effect(
  "a chat that opens again while its notice is refused is told without another wake",
  () => {
    const accounts = { haveRoom: false, checks: 0 };
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { parentThreadId: threadId } = yield* lapsedParent("parent-reopening");
      let changes = 0;
      const change = (type: "thread.settle" | "thread.pin") =>
        orchestrator.dispatch({
          type,
          commandId: CommandId.make(`command:${type}:${threadId}:${changes++}`),
          threadId,
        });
      let sent = 0;
      const woke: Array<boolean> = [];
      const reopening: Orchestrator.OrchestratorV2["Service"] = {
        ...orchestrator,
        dispatch: (command) =>
          command.type !== "message.dispatch" || sent++ > 0
            ? orchestrator.dispatch(command)
            : Effect.gen(function* () {
                yield* change("thread.settle");
                const refused = yield* orchestrator.dispatch(command);
                const { storedEvents } = yield* change("thread.pin");
                woke.push(storedEvents.some(({ event }) => routes.affectedBy(event)));
                return refused;
              }),
      };
      const routes: Effect.Success<typeof makeRoutes> = yield* makeRoutes.pipe(
        Effect.provideService(Orchestrator.OrchestratorV2, reopening),
      );
      // While the chat is settled, the account checks spread out to minutes.
      yield* change("thread.settle");
      for (const seconds of [0, 30, 60, 120]) {
        yield* TestClock.adjust(`${seconds} seconds`);
        yield* routes.sweep;
      }
      yield* change("thread.pin");
      yield* routes.queueChanged;
      assert.deepEqual([sent, woke, yield* blockedNoticesIn(threadId)], [1, [true], []]);

      // Its event may also reach this worker only now. The refused notice comes back by itself.
      yield* TestClock.adjust("30 seconds");
      yield* routes.sweep;
      assert.equal((yield* blockedNoticesIn(threadId)).length, 1);
      yield* TestClock.adjust("5 minutes");
      yield* routes.sweep;
      assert.equal(sent, 2);
    }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
  },
);

// regression: AB#14894 a chat that needed a new Auto route of its own was never told of a wait
it.effect(
  "a chat put on Auto since is told of a wait on a new route, once an account has room",
  () => {
    const parentThreadId = ThreadId.make("thread:parent-on-auto");
    let parentHasRoom = false;
    const askedBy: Array<ThreadId> = [];
    const accounts: Parameters<typeof layerAutoRoutes>[0] = {
      checks: 0,
      // The account of the waiting task never has room.
      get haveRoom() {
        const requester = this.asked!.requesterThreadId!;
        askedBy.push(requester);
        return parentHasRoom && requester === parentThreadId;
      },
    };
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* lapsedParent("parent-on-auto");
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("command:auto:parent-on-auto"),
        threadId: parentThreadId,
        modelSelection: { ...modelSelection, model: "gpt-5.6", quotaAwareAuto: true },
      });
      const routes = yield* makeRoutes;
      const parentChecksAfter = (seconds: number) =>
        TestClock.adjust(`${seconds} seconds`).pipe(
          Effect.andThen(routes.queueChanged),
          Effect.andThen(
            Effect.sync(() => askedBy.filter((requester) => requester === parentThreadId).length),
          ),
        );
      // The first sweep finds that the task waits. Checks for its chat then spread out like any other.
      assert.deepEqual(
        yield* Effect.forEach([0, 0, 0, 29, 1, 59, 1], parentChecksAfter),
        [0, 1, 1, 1, 2, 2, 3],
      );
      assert.deepEqual(yield* blockedNoticesIn(parentThreadId), []);

      parentHasRoom = true;
      assert.deepEqual(yield* Effect.forEach([119, 1, 300], parentChecksAfter), [3, 4, 4]);
      assert.equal((yield* blockedNoticesIn(parentThreadId)).length, 1);
      const run = (yield* runsOf(parentThreadId)).at(-1);
      assert.deepEqual(
        [run?.status, run?.modelSelection, run?.autoRoute],
        ["starting", reroutedSelection, autoDecisionFor(reroutedSelection)],
      );
    }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
  },
);

// regression: AB#14894 a chat that turned down a paid-for notice waited as if no account had room
it.effect(
  "a chat that closes and opens as its notice comes on a new route is told within 30 seconds",
  () => {
    const parentThreadId = ThreadId.make("thread:parent-reopens-on-auto");
    let parentHasRoom = false;
    let parentChecks = 0;
    const accounts: Parameters<typeof layerAutoRoutes>[0] = {
      checks: 0,
      get haveRoom() {
        if (this.asked!.requesterThreadId !== parentThreadId) return false;
        parentChecks++;
        return parentHasRoom;
      },
    };
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* lapsedParent("parent-reopens-on-auto");
      const change = (type: "thread.settle" | "thread.pin") =>
        orchestrator.dispatch({
          type,
          commandId: CommandId.make(`command:${type}:${parentThreadId}`),
          threadId: parentThreadId,
        });
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(`command:auto:${parentThreadId}`),
        threadId: parentThreadId,
        modelSelection: { ...newPick, quotaAwareAuto: true },
      });
      let refusals = 0;
      const routes = yield* makeRoutes.pipe(
        Effect.provideService(ThreadManagementService.ThreadManagementService, {
          ...threads,
          dispatch: (command) =>
            !parentHasRoom || refusals++ > 0
              ? threads.dispatch(command)
              : change("thread.settle").pipe(
                  Effect.andThen(threads.dispatch(command)),
                  Effect.tap(() => change("thread.pin")),
                  Effect.orDie,
                ),
        }),
      );
      const parentChecksAfter = (seconds: number) =>
        TestClock.adjust(`${seconds} seconds`).pipe(
          Effect.andThen(routes.queueChanged),
          Effect.andThen(Effect.sync(() => parentChecks)),
        );
      assert.deepEqual(yield* Effect.forEach([0, 0, 30, 59], parentChecksAfter), [0, 1, 2, 2]);
      parentHasRoom = true;
      assert.equal(yield* parentChecksAfter(1), 3);
      assert.deepEqual(yield* blockedNoticesIn(parentThreadId), []);

      assert.deepEqual(yield* Effect.forEach([29, 1], parentChecksAfter), [3, 4]);
      assert.equal((yield* blockedNoticesIn(parentThreadId)).length, 1);
    }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
  },
);

it.effect(
  "a wait that ends just as its chat is told on a new route leaves no notice behind",
  () => {
    const parentThreadId = ThreadId.make("thread:parent-too-late");
    const accounts: Parameters<typeof layerAutoRoutes>[0] = {
      checks: 0,
      get haveRoom() {
        return this.asked!.requesterThreadId === parentThreadId;
      },
    };
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { childThreadId } = yield* lapsedParent("parent-too-late");
      // A turn is underway in it, so the notice waits behind that.
      yield* agentSend(parentThreadId, "busy-parent", false);
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("command:auto:parent-too-late"),
        threadId: parentThreadId,
        modelSelection: { ...modelSelection, model: "gpt-5.6", quotaAwareAuto: true },
      });
      const threads = yield* ThreadManagementService.ThreadManagementService;
      let afterNotice: Effect.Effect<unknown> = Effect.void;
      const worker = yield* QueuedAutoRouteWorker.make.pipe(
        Effect.provideService(ThreadManagementService.ThreadManagementService, {
          ...threads,
          dispatch: (command) => Effect.tap(threads.dispatch(command), () => afterNotice),
        }),
      );
      yield* worker.checks.queueChanged;
      yield* worker.notices.queueChanged;
      const [waiting] = yield* runsOf(childThreadId);
      afterNotice = orchestrator
        .dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("command:edit:parent-too-late"),
          threadId: childThreadId,
          runId: waiting!.id,
          text: "On this model",
          modelSelection: { ...modelSelection, model: "gpt-5.6" },
        })
        .pipe(Effect.andThen(worker.notices.queueChanged), Effect.orDie);
      yield* worker.checks.sweep;
      assert.deepEqual(
        (yield* blockedNoticesIn(parentThreadId)).map(({ status }) => status),
        ["queued"],
      );
      yield* worker.notices.sweep;
      assert.deepEqual(
        (yield* blockedNoticesIn(parentThreadId)).map(({ status }) => status),
        ["cancelled"],
      );
    }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
  },
);

// regression: AB#14894 the 30 seconds to the next try counted from the end of other chats' checks
it.effect(
  "a refused notice is sent again after 30 seconds, whatever account check still runs",
  () => {
    const accounts = { haveRoom: false, checks: 0 };
    let whileChecking: Effect.Effect<void> = Effect.void;
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { parentThreadId: threadId } = yield* lapsedParent("parent-refusing");
      const sentAt: Array<number> = [];
      const startedAt = yield* Clock.currentTimeMillis;
      const refusingOnce: Orchestrator.OrchestratorV2["Service"] = {
        ...orchestrator,
        dispatch: (command) =>
          command.type !== "message.dispatch"
            ? orchestrator.dispatch(command)
            : Effect.gen(function* () {
                sentAt.push((yield* Clock.currentTimeMillis) - startedAt);
                if (sentAt.length > 1) return yield* orchestrator.dispatch(command);
                // It closes just before the notice, and opens again just after it.
                const change = (type: "thread.settle" | "thread.pin") =>
                  orchestrator.dispatch({
                    type,
                    commandId: CommandId.make(`command:${type}:${threadId}`),
                    threadId,
                  });
                yield* change("thread.settle");
                const refused = yield* orchestrator.dispatch(command);
                yield* change("thread.pin");
                return refused;
              }),
      };
      const worker = yield* QueuedAutoRouteWorker.make.pipe(
        Effect.provideService(Orchestrator.OrchestratorV2, refusingOnce),
      );
      yield* worker.checks.queueChanged;
      yield* worker.notices.queueChanged;
      assert.deepEqual(sentAt, [0]);

      whileChecking = Effect.sleep("10 seconds");
      yield* delegateWithLapsedRoute("unrelated-check");
      yield* (yield* RepoCapWakeQueue.make).queueChanged;
      yield* TestClock.adjust("25 seconds");
      const checked = accounts.checks;
      const check = yield* Effect.forkChild(worker.checks.queueChanged);
      yield* TestClock.adjust("5 seconds");
      assert.isAbove(accounts.checks, checked);
      yield* worker.notices.sweep;
      assert.deepEqual(sentAt, [0, 30_000]);
      assert.equal((yield* blockedNoticesIn(threadId)).length, 1);
      yield* TestClock.adjust("30 seconds");
      yield* Fiber.join(check);
    }).pipe(
      Effect.provide(
        layerAutoRoutes(
          accounts,
          { free: 5 },
          Effect.suspend(() => whileChecking),
        ),
      ),
    );
  },
);

// regression: AB#14894 one damaged row stopped the queue of every chat
it.effect.each([
  {
    reader: "getQueuedAutoRuns",
    waits: { queueNeedsAutoRoute: true },
  },
  {
    reader: "getRepoCapHeldRuns",
    waits: { queueHeld: true, queueHeldByRepoCap: true },
  },
] as const)(
  "$reader passes over the damaged rows of other chats, on every page",
  ({ reader, waits }) => {
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(message);
    });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const names = ["a-broken", "b", "c-broken", "d-unknown", "e", "f-broken", "g"];
      for (const name of names) {
        const threadId = yield* createIdleThread(`${reader}-${name}`);
        const [run] = yield* agentSend(threadId, `${reader}-${name}`, false);
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`event:waits:${run!.id}`),
              type: "run.updated",
              threadId,
              runId: run!.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: { ...run!, status: "queued", startedAt: null, ...waits },
            },
          ],
        });
        yield* TestClock.adjust("1 second");
      }
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{'
      WHERE thread_id LIKE '%-broken'`;
      yield* sql`UPDATE orchestration_v2_projection_runs
      SET payload_json = json_set(payload_json, '$.requestedAt', 'never')
      WHERE thread_id LIKE '%-unknown'`;

      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const read = Effect.gen(function* () {
        const pages: Array<ReadonlyArray<string>> = [];
        let last: OrchestrationV2Run | undefined;
        do {
          const page: ReadonlyArray<OrchestrationV2Run> = yield* projections[reader]({
            limit: 2,
            ...(last && {
              after: { requestedAt: last.requestedAt, ordinal: last.ordinal, runId: last.id },
            }),
          });
          pages.push(page.map((run) => run.threadId));
          last = page.at(-1);
        } while (last !== undefined);
        return pages;
      });
      const inThread = (name: string) => `thread:${reader}-${name}`;
      const pages = [[inThread("b"), inThread("e")], [inThread("g")], []];
      assert.deepEqual(yield* read, pages);
      assert.deepEqual(yield* read, pages);
      assert.sameMembers(
        warnings.flatMap((warning) =>
          Array.isArray(warning) && warning[0] === "orchestration-v2.projection.run-unreadable"
            ? [warning[1].threadId]
            : [],
        ),
        names.filter((name) => name.length > 1).map(inThread),
      );
    }).pipe(
      Effect.provide(Layer.merge(layerTest, Logger.layer([logger], { mergeWithExisting: false }))),
    );
  },
);

it.effect("a task gets its route beside a chat whose waiting message is damaged", () => {
  const accounts = { haveRoom: true, checks: 0 };
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { childThreadId: damaged } = yield* delegateWithLapsedRoute("damaged-wait");
    const { childThreadId, held } = yield* delegateWithLapsedRoute("beside-damaged-wait");
    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{'
      WHERE thread_id = ${damaged}`;
    yield* (yield* makeRoutes).queueChanged;
    yield* queue.queueChanged;
    assert.deepEqual(
      (yield* startedRuns(childThreadId)).map((run) => run.id),
      [held.id],
    );
  }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
});

// regression: AB#14894 only the oldest 500 waiting messages ever got a route
it.effect("a wait behind 500 older ones keeps its notice, and gets its route", () => {
  const accounts = { haveRoom: false, checks: 0 };
  return Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const waitingSince = yield* DateTime.now;
    // A turn runs in the older chat, so none of its messages is checked for a route.
    const olderThreadId = yield* createIdleThread("older-waits");
    const [template] = yield* agentSend(olderThreadId, "older-turn", false);
    yield* TestClock.adjust("1 minute");
    const { childThreadId, held } = yield* delegateWithLapsedRoute("behind-a-page");
    yield* (yield* RepoCapWakeQueue.make).queueChanged;
    const routes = yield* makeRoutes;
    yield* Effect.repeat(routes.queueChanged, { times: 2 });
    const statuses = Effect.map(blockedNoticesIn(ThreadId.make("thread:behind-a-page")), (told) =>
      told.map(({ status }) => status),
    );
    assert.deepEqual(yield* statuses, ["queued"]);

    yield* eventSink.write({
      events: Array.from({ length: 500 }, (_, index) => {
        const runId = RunId.make(`run:older:${index}`);
        return {
          id: EventId.make(`${runId}:queued`),
          type: "run.created" as const,
          threadId: olderThreadId,
          runId,
          providerInstanceId: instanceId,
          occurredAt: waitingSince,
          payload: {
            ...template!,
            id: runId,
            ordinal: index + 2,
            userMessageId: MessageId.make(`${runId}:message`),
            rootNodeId: null,
            activeAttemptId: null,
            status: "queued" as const,
            queuePosition: index + 1,
            queueNeedsAutoRoute: true as const,
            requestedAt: waitingSince,
            startedAt: null,
          },
        };
      }),
    });
    yield* routes.queueChanged;
    assert.deepEqual(yield* statuses, ["queued"]);

    accounts.haveRoom = true;
    yield* TestClock.adjust("5 minutes");
    yield* routes.sweep;
    assert.deepEqual(
      (yield* runsOf(childThreadId)).map((run) => [run.id, run.autoRoute]),
      [[held.id, autoDecisionFor(reroutedSelection)]],
    );
  }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
});

// regression: AB#14894 a slow or failed check was repeated at once, for as long as it kept failing
it.effect.each([
  { check: "slow", whileChecking: TestClock.adjust("40 seconds") },
  { check: "failed", whileChecking: Effect.die(new Error("The account check broke.")) },
])("a $check account check waits its whole delay before the next one", ({ whileChecking }) => {
  const accounts = { haveRoom: false, checks: 0 };
  return Effect.gen(function* () {
    yield* delegateWithLapsedRoute("delay-after-check");
    yield* (yield* RepoCapWakeQueue.make).queueChanged;
    const routes = yield* makeRoutes;
    const checksAfter = (seconds: number) =>
      TestClock.adjust(`${seconds} seconds`).pipe(
        Effect.andThen(routes.queueChanged),
        Effect.andThen(Effect.sync(() => accounts.checks)),
      );
    assert.deepEqual(yield* Effect.forEach([0, 0, 29, 1, 59, 1], checksAfter), [1, 1, 1, 2, 2, 3]);
  }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 }, whileChecking)));
});

// regression: AB#14894 a route found too late for its chat counted as one more account without room
it.effect("a route its chat turns down is looked for again within 30 seconds", () => {
  const accounts = { haveRoom: false, checks: 0 };
  let whileChecking: Effect.Effect<void> = Effect.void;
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { childThreadId: threadId } = yield* delegateWithLapsedRoute("turned-down-route");
    yield* (yield* RepoCapWakeQueue.make).queueChanged;
    const setMode = (runtimeMode: "full-access" | "approval-required") =>
      orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make(`command:${runtimeMode}:${threadId}`),
        threadId,
        runtimeMode,
      });
    const routes = yield* makeRoutes;
    const checksAfter = (seconds: number) =>
      TestClock.adjust(`${seconds} seconds`).pipe(
        Effect.andThen(routes.queueChanged),
        Effect.andThen(Effect.sync(() => accounts.checks)),
      );
    assert.deepEqual(yield* Effect.forEach([0, 30, 59], checksAfter), [1, 2, 2]);
    accounts.haveRoom = true;
    // The chat's mode changes during the check, and back after it, so it asks for the same again.
    whileChecking = setMode("approval-required").pipe(Effect.asVoid, Effect.orDie);
    assert.equal(yield* checksAfter(1), 3);
    assert.isTrue((yield* runsOf(threadId))[0]?.queueNeedsAutoRoute);
    whileChecking = Effect.void;
    yield* setMode("full-access");
    assert.deepEqual(yield* Effect.forEach([29, 1], checksAfter), [3, 4]);
    assert.deepEqual((yield* runsOf(threadId))[0]?.autoRoute, autoDecisionFor(reroutedSelection));
  }).pipe(
    Effect.provide(
      layerAutoRoutes(
        accounts,
        { free: 5 },
        Effect.suspend(() => whileChecking),
      ),
    ),
  );
});

// regression: AB#14894 a chat that could not be read was read again on every change of the queue
it.effect("a chat that cannot be read waits its whole delay before the next try", () => {
  const accounts = { haveRoom: false, checks: 0 };
  return Effect.gen(function* () {
    yield* delegateWithLapsedRoute("unreadable-wait");
    yield* (yield* RepoCapWakeQueue.make).queueChanged;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    let readable = true;
    let reads = 0;
    const routes = yield* makeRoutes.pipe(
      Effect.provideService(ThreadManagementService.ThreadManagementService, {
        ...threads,
        routeQueuedRun: (threadId, isDue) =>
          Effect.suspend(() => {
            reads++;
            return readable
              ? threads.routeQueuedRun(threadId, isDue)
              : Effect.die(new Error("The chat cannot be read."));
          }),
      }),
    );
    const readsAfter = (seconds: number) =>
      TestClock.adjust(`${seconds} seconds`).pipe(
        Effect.andThen(routes.queueChanged),
        Effect.andThen(Effect.sync(() => reads)),
      );
    // The first try tells what the chat asks for, and the reads after it fail.
    assert.equal(yield* readsAfter(0), 1);
    readable = false;
    assert.deepEqual(yield* Effect.forEach([30, 0, 0, 59, 1, 0], readsAfter), [2, 2, 2, 2, 3, 3]);
    readable = true;
    assert.deepEqual(yield* Effect.forEach([119, 1], readsAfter), [3, 4]);
    assert.equal(accounts.checks, 2);
  }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
});

it.effect("an edited message is checked at once, whatever the delay of the one before", () => {
  const accounts = { haveRoom: false, checks: 0 };
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { childThreadId, held } = yield* delegateWithLapsedRoute("edited-wait");
    yield* (yield* RepoCapWakeQueue.make).queueChanged;
    const routes = yield* makeRoutes;
    yield* Effect.repeat(routes.queueChanged, { times: 2 });
    assert.equal(accounts.checks, 1);
    yield* TestClock.adjust("1 second");
    const { storedEvents } = yield* orchestrator.dispatch({
      type: "queued-run.edit",
      commandId: CommandId.make("command:edit:edited-wait"),
      threadId: childThreadId,
      runId: held.id,
      text: "On any other account",
      modelSelection: { ...reroutedSelection, quotaAwareAuto: true },
    });
    assert.isTrue(storedEvents.some(({ event }) => routes.affectedBy(event)));
    yield* Effect.repeat(routes.queueChanged, { times: 2 });
    assert.equal(accounts.checks, 2);
  }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
});

const byAgent = { createdBy: "agent", creationSource: "mcp" } as const;
const byPerson = { createdBy: "user", creationSource: "web" } as const;

/** An Auto chat after its turn on this model, with a queued message that names none. */
const followerOfTurn = Effect.fn("test.repoCapWakeQueue.followerOfTurn")(function* (
  name: string,
  selection: ModelSelection,
  author: typeof byPerson | typeof byAgent,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = yield* createIdleThread(name);
  const sent = { type: "message.dispatch", threadId, attachments: [] } as const;
  yield* orchestrator.dispatch({
    ...sent,
    ...byPerson,
    commandId: CommandId.make(`command:turn:${name}`),
    messageId: MessageId.make(`message:turn:${name}`),
    text: "Work",
    dispatchMode: { type: "start_immediately" },
    modelSelection: selection,
    requestedModelSelection: { ...selection, quotaAwareAuto: true },
    autoRoute: autoDecisionFor(selection),
  });
  yield* orchestrator.dispatch({
    ...sent,
    ...author,
    commandId: CommandId.make(`command:follow:${name}`),
    messageId: MessageId.make(`message:follow:${name}`),
    text: "And then this",
    dispatchMode: { type: "queue_after_active" },
  });
  yield* endTurn((yield* runsOf(threadId))[0]!);
  yield* orchestrator.resumeQueuedRuns;
  const pick = (picked: ModelSelection) =>
    orchestrator.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make(`command:pick:${name}:${picked.model}`),
      threadId,
      modelSelection: picked,
    });
  return { threadId, follower: Effect.map(runsOf(threadId), (runs) => runs[1]!), pick };
});

/** An Auto chat whose account ran out behind a queued message that names no model. */
const followerWithLapsedRoute = Effect.fn("test.repoCapWakeQueue.followerWithLapsedRoute")(
  function* (name: string) {
    const chat = yield* followerOfTurn(name, modelSelection, byPerson);
    const waiting = yield* chat.follower;
    assert.deepEqual([waiting.status, waiting.queueNeedsAutoRoute], ["queued", true]);
    return chat;
  },
);

const newPick = { ...modelSelection, model: "gpt-5.6" };

// regression: AB#14894 a route found for the chat's former pick started the message on it
it.effect.each(["while its route is looked for", "before its routed message starts"] as const)(
  "a new Auto pick in the chat %s gets its own route for the message that follows it",
  (when) => {
    const accounts: Parameters<typeof layerAutoRoutes>[0] = { haveRoom: true, checks: 0 };
    let whileChecking: Effect.Effect<void> = Effect.void;
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { follower, pick } = yield* followerWithLapsedRoute(`new-pick ${when}`);
      const routes = yield* makeRoutes;
      const repick = Effect.suspend(() => {
        accounts.finds = newPick;
        whileChecking = Effect.void;
        return pick({ ...newPick, quotaAwareAuto: true });
      }).pipe(Effect.asVoid, Effect.orDie);
      if (when === "while its route is looked for") {
        whileChecking = repick;
        yield* routes.queueChanged;
      } else {
        const context = yield* Effect.context<
          Effect.Services<ReturnType<typeof takeDrains>> | Scope.Scope
        >();
        const drains: Array<Scope.Closeable> = [];
        whileChecking = takeDrains(["everything"]).pipe(
          Effect.tap((taken) => Effect.sync(() => drains.push(...taken))),
          Effect.asVoid,
          Effect.provide(context),
          Effect.orDie,
        );
        yield* routes.queueChanged;
        assert.deepEqual(
          [(yield* follower).status, (yield* follower).autoRoute],
          ["queued", autoDecisionFor(reroutedSelection)],
        );
        yield* repick;
        while (drains.length > 0) yield* endInnermostDrain(drains);
        yield* orchestrator.resumeQueuedRuns;
      }
      const waiting = yield* follower;
      assert.deepEqual(
        [waiting.status, waiting.queueNeedsAutoRoute, waiting.autoRoute],
        ["queued", true, undefined],
      );

      yield* routes.queueChanged;
      assert.equal(accounts.checks, 2);
      const started = yield* follower;
      assert.deepEqual(
        [started.status, started.modelSelection, started.autoRoute],
        ["starting", newPick, autoDecisionFor(newPick)],
      );
    }).pipe(
      Effect.provide(
        layerAutoRoutes(
          accounts,
          { free: 5 },
          Effect.suspend(() => whileChecking),
        ),
      ),
    );
  },
);

// regression: AB#14894 a route of the former release started its message on the chat's former pick
it.effect.each([
  { picked: "another model", pick: { ...modelSelection, model: "gpt-5.6" } },
  {
    picked: "another effort",
    pick: { ...modelSelection, options: [{ id: "reasoningEffort", value: "low" }] },
  },
])(
  "a message with a route that does not say which pick it was found for gets a new one: $picked",
  ({ picked, pick: selection }) => {
    const accounts = { haveRoom: true, checks: 0, finds: selection };
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { follower, pick } = yield* followerWithLapsedRoute(`former-release ${picked}`);
      const { queueNeedsAutoRoute: _waits, ...waiting } = yield* follower;
      const former = { ...modelSelection, model: "gpt-5.5" };
      yield* writeRun("former-route", {
        ...waiting,
        modelSelection: former,
        autoRoute: autoDecisionFor(former),
      });
      yield* pick({ ...selection, quotaAwareAuto: true });
      yield* orchestrator.resumeQueuedRuns;
      const unrouted = yield* follower;
      assert.deepEqual(
        [unrouted.status, unrouted.queueNeedsAutoRoute, unrouted.autoRoute],
        ["queued", true, undefined],
      );

      yield* (yield* makeRoutes).queueChanged;
      const started = yield* follower;
      assert.deepEqual(
        [started.status, started.modelSelection, started.autoRoute],
        ["starting", selection, autoDecisionFor(selection)],
      );
    }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
  },
);

it.effect.each(["by itself", "by Resume", "by Send now"] as const)(
  "a message that follows its chat starts %s on the model picked there, once the chat leaves Auto",
  (how) => {
    const accounts = { haveRoom: false, checks: 0 };
    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const { threadId, follower, pick } = yield* followerWithLapsedRoute(`left-auto ${how}`);
      const routes = yield* makeRoutes;
      yield* routes.queueChanged;
      assert.isDefined((yield* follower).queueAutoBlockedAt);

      const { storedEvents } = yield* pick(newPick);
      assert.isTrue(storedEvents.some(({ event }) => routes.affectedBy(event)));
      const commandId = CommandId.make(`command:start:${threadId}`);
      if (how === "by itself") yield* routes.queueChanged;
      else if (how === "by Resume")
        yield* threads.dispatch({ type: "queue.resume", commandId, threadId });
      else {
        const { id: runId } = yield* follower;
        yield* threads.dispatch({ type: "queued-run.start", commandId, threadId, runId });
      }

      const started = yield* follower;
      assert.deepEqual(
        [started.status, started.modelSelection, started.autoRoute, started.queueAutoBlockedAt],
        ["starting", newPick, undefined, undefined],
      );
      assert.equal(accounts.checks, 1);
    }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
  },
);

// regression: AB#14894 a person's Auto message waited for a day while later ones of its chat ran
it.effect.each(["by itself", "by Send now during its account check"] as const)(
  "a message that waits for a route keeps its place, also behind a later one sent now, and starts once %s",
  (how) => {
    const accounts = { haveRoom: false, checks: 0 };
    let whileChecking: Effect.Effect<void> = Effect.void;
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const { threadId, follower } = yield* followerWithLapsedRoute(`keeps-place ${how}`);
      const runs = Effect.map(runsOf(threadId), (all) =>
        Object.fromEntries(all.map((run) => [run.userMessageId.split(":")[1]!, run])),
      );
      const statuses = Effect.map(runs, ({ follow, second, third }) =>
        [follow, second, third].map((run) => run?.status),
      );
      const send = Effect.fnUntraced(function* (step: string) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          threadId,
          attachments: [],
          ...byPerson,
          commandId: CommandId.make(`command:${step}:${threadId}`),
          messageId: MessageId.make(`message:${step}:${threadId}`),
          text: step,
          dispatchMode: { type: "queue_after_active" },
          modelSelection: reroutedSelection,
          requestedModelSelection: { ...modelSelection, quotaAwareAuto: true },
          autoRoute: autoDecisionFor(reroutedSelection),
          autoRoutePreviousRunId: (yield* runsOf(threadId)).at(-1)!.id,
        });
      });
      const sendNow = (step: string, runId: RunId) =>
        threads.dispatch({
          type: "queued-run.start",
          commandId: CommandId.make(`command:now-${step}:${threadId}`),
          threadId,
          runId,
        });

      yield* (yield* makeRoutes).queueChanged;
      yield* send("second");
      yield* send("third");
      yield* orchestrator.resumeQueuedRuns;
      // The wait has a reason to show, and nothing behind it starts by itself.
      assert.isDefined((yield* follower).queueAutoBlockedAt);
      assert.deepEqual(yield* statuses, ["queued", "queued", "queued"]);
      yield* sendNow("second", (yield* runs).second!.id);
      assert.deepEqual(yield* statuses, ["queued", "starting", "queued"]);

      // A server that starts anew finds the wait. It looks for a route once the chat is free, so the
      // route is new when the message starts, and what came later stays behind it.
      accounts.haveRoom = true;
      const routes = yield* makeRoutes;
      yield* routes.queueChanged;
      assert.equal(accounts.checks, 1);
      const working = (yield* runs).second!;
      yield* endTurn(working);
      yield* orchestrator.resumeQueuedRuns;
      assert.deepEqual(yield* statuses, ["queued", "completed", "queued"]);
      const waiting = (yield* runs).follow!;
      if (how !== "by itself")
        whileChecking = Effect.suspend(() => {
          whileChecking = Effect.void;
          return sendNow("follow", waiting.id).pipe(Effect.asVoid, Effect.orDie);
        });
      yield* Effect.repeat(routes.queueChanged, { times: 2 });
      const started = (yield* runs).follow!;
      assert.deepEqual(
        [started.id, started.queueAutoBlockedAt, started.autoRoute],
        [waiting.id, undefined, autoDecisionFor(reroutedSelection)],
      );
      assert.deepEqual(yield* statuses, ["starting", "completed", "queued"]);
      yield* endTurn(started);
      yield* orchestrator.resumeQueuedRuns;
      yield* routes.queueChanged;
      assert.deepEqual(yield* statuses, ["completed", "completed", "starting"]);
    }).pipe(
      Effect.provide(
        layerAutoRoutes(
          accounts,
          { free: 5 },
          Effect.suspend(() => whileChecking),
        ),
      ),
    );
  },
);

const deepEffort = [{ id: "reasoningEffort", value: "high" }];

/** Rewrites one queued message, as the author named and with a new pick only when one is given. */
const rewriterOf =
  (threadId: ThreadId, runId: RunId) =>
  (step: string, editedBy: typeof byPerson | typeof byAgent, modelSelection?: ModelSelection) =>
    Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
      orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make(`command:${step}:${threadId}`),
        threadId,
        runId,
        text: step,
        editedBy,
        ...(modelSelection === undefined ? {} : { modelSelection }),
      }),
    );

/** An Auto pick that names how much effort its message gets. */
const deepAutoPick = { ...modelSelection, options: deepEffort, quotaAwareAuto: true };

// regression: AB#14894 a route found for a person's words started an agent's rewrite on less effort
it.effect.each([
  {
    from: "a person",
    first: byPerson,
    to: "an agent",
    then: byAgent,
    asks: [undefined, deepEffort],
  },
  {
    from: "an agent",
    first: byAgent,
    to: "a person",
    then: byPerson,
    asks: [deepEffort, undefined],
  },
])(
  "a route found for the words of $from is not used once $to rewrites them",
  ({ from, first, then, asks }) => {
    const accounts: Parameters<typeof layerAutoRoutes>[0] = { haveRoom: true, checks: 0 };
    let whileChecking: Effect.Effect<void> = Effect.void;
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { childThreadId, held } = yield* delegateWithLapsedRoute(`rewritten ${from}`);
      yield* (yield* RepoCapWakeQueue.make).queueChanged;
      const rewrite = rewriterOf(childThreadId, held.id);
      yield* rewrite("first", first, deepAutoPick);
      const rewriteAgain = rewrite("second", then).pipe(
        Effect.provideService(Orchestrator.OrchestratorV2, orchestrator),
        Effect.asVoid,
        Effect.orDie,
      );
      const asked: Array<unknown> = [];
      whileChecking = Effect.suspend(() => {
        asked.push(accounts.asked?.requiredOptions);
        return asked.length === 1 ? rewriteAgain : Effect.void;
      });
      const routes = yield* makeRoutes;
      yield* routes.queueChanged;
      const [waiting] = yield* runsOf(childThreadId);
      assert.deepEqual(
        [waiting?.status, waiting?.queueNeedsAutoRoute, waiting?.autoRoute],
        ["queued", true, undefined],
      );

      yield* routes.queueChanged;
      assert.deepEqual(asked, asks);
      const [routed] = yield* runsOf(childThreadId);
      assert.deepEqual(routed?.autoRoute, autoDecisionFor(reroutedSelection));
    }).pipe(
      Effect.provide(
        layerAutoRoutes(
          accounts,
          { free: 5 },
          Effect.suspend(() => whileChecking),
        ),
      ),
    );
  },
);

// regression: AB#14894 a person's words were refused an account, and an agent's rewrite then waited
it.effect("a refusal for one author's words is not kept for another's rewrite", () => {
  const accounts: Parameters<typeof layerAutoRoutes>[0] = { haveRoom: false, checks: 0 };
  let whileChecking: Effect.Effect<void> = Effect.void;
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { childThreadId, held } = yield* delegateWithLapsedRoute("refused-then-rewritten");
    yield* (yield* RepoCapWakeQueue.make).queueChanged;
    const rewrite = rewriterOf(childThreadId, held.id);
    yield* rewrite("first", byPerson, deepAutoPick);
    const rewriteAgain = rewrite("second", byAgent).pipe(
      Effect.provideService(Orchestrator.OrchestratorV2, orchestrator),
      Effect.asVoid,
      Effect.orDie,
    );
    let checks = 0;
    whileChecking = Effect.suspend(() => (checks++ === 0 ? rewriteAgain : Effect.void));
    const routes = yield* makeRoutes;
    yield* routes.queueChanged;
    const [asked] = yield* runsOf(childThreadId);
    assert.deepEqual([checks, asked?.queueAutoBlockedAt], [1, undefined]);

    yield* routes.queueChanged;
    const [refused] = yield* runsOf(childThreadId);
    assert.equal(checks, 2);
    assert.isDefined(refused?.queueAutoBlockedAt);
  }).pipe(
    Effect.provide(
      layerAutoRoutes(
        accounts,
        { free: 5 },
        Effect.suspend(() => whileChecking),
      ),
    ),
  );
});

const reroutedAutoPick = { ...reroutedSelection, quotaAwareAuto: true };

// regression: AB#14894 a route saved for one author's words started another's rewrite
it.effect.each([
  { rewritten: "a person's words by an agent", first: byPerson, then: byAgent },
  { rewritten: "an agent's words by a person", first: byAgent, then: byPerson },
  {
    rewritten: "an agent's words by a person who keeps the model shown",
    first: byAgent,
    then: byPerson,
    pick: reroutedAutoPick,
  },
  // The model is the one shown, so this is no other choice than the one that asked for more effort.
  {
    rewritten: "a person's words by an agent, after the person saved the same pick again",
    first: byPerson,
    then: byAgent,
    savedAgain: true,
  },
  {
    rewritten: "an agent's words by a person, after the agent saved the same pick again",
    first: byAgent,
    then: byPerson,
    savedAgain: true,
  },
])("a saved route is not used for a rewrite of $rewritten", (row) => {
  const { rewritten, first, then, pick, savedAgain } = row;
  const accounts: Parameters<typeof layerAutoRoutes>[0] = { haveRoom: true, checks: 0 };
  let whileChecking: Effect.Effect<void> = Effect.void;
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { childThreadId, held } = yield* delegateWithLapsedRoute(`saved-route ${rewritten}`);
    yield* (yield* RepoCapWakeQueue.make).queueChanged;
    const rewrite = rewriterOf(childThreadId, held.id);
    yield* rewrite("first", first, deepAutoPick);
    const context = yield* Effect.context<
      Effect.Services<ReturnType<typeof takeDrains>> | Scope.Scope
    >();
    const drains: Array<Scope.Closeable> = [];
    whileChecking = takeDrains(["everything"]).pipe(
      Effect.tap((taken) => Effect.sync(() => drains.push(...taken))),
      Effect.asVoid,
      Effect.provide(context),
      Effect.orDie,
    );
    const routes = yield* makeRoutes;
    yield* routes.queueChanged;
    whileChecking = Effect.void;
    const child = Effect.map(runsOf(childThreadId), (runs) => runs[0]!);
    const saved = yield* child;
    assert.equal(saved.status, "queued");
    assert.deepEqual(saved.autoRoute?.selection, reroutedSelection);
    if (savedAgain) {
      yield* rewrite("again", first, reroutedAutoPick);
      assert.deepEqual((yield* child).autoRoute, saved.autoRoute);
    }

    const { storedEvents } = yield* rewrite("second", then, pick);
    assert.isTrue(storedEvents.some(({ event }) => routes.affectedBy(event)));
    while (drains.length > 0) yield* endInnermostDrain(drains);
    yield* orchestrator.resumeQueuedRuns;
    const waiting = yield* child;
    assert.deepEqual(
      [waiting.status, waiting.queueNeedsAutoRoute, waiting.autoRoute],
      ["queued", true, undefined],
    );

    yield* routes.queueChanged;
    assert.equal(accounts.checks, 2);
    assert.deepEqual(accounts.asked?.requiredOptions, then === byAgent ? deepEffort : undefined);
    assert.deepEqual((yield* child).autoRoute, autoDecisionFor(reroutedSelection));
  }).pipe(
    Effect.provide(
      layerAutoRoutes(
        accounts,
        { free: 5 },
        Effect.suspend(() => whileChecking),
      ),
    ),
  );
});

// regression: AB#14894 a rewrite waited out the delay of the refusal its former words got
it.effect.each([
  { rewritten: "a person's words by an agent", first: byPerson, then: byAgent },
  { rewritten: "an agent's words by a person", first: byAgent, then: byPerson },
])("a rewrite of $rewritten is checked at once after a refusal", ({ rewritten, first, then }) => {
  const accounts = { haveRoom: false, checks: 0 };
  return Effect.gen(function* () {
    const { childThreadId, held } = yield* delegateWithLapsedRoute(`saved-refusal ${rewritten}`);
    yield* (yield* RepoCapWakeQueue.make).queueChanged;
    const rewrite = rewriterOf(childThreadId, held.id);
    yield* rewrite("first", first, deepAutoPick);
    const routes = yield* makeRoutes;
    yield* Effect.repeat(routes.queueChanged, { times: 2 });
    const [refused] = yield* runsOf(childThreadId);
    assert.equal(accounts.checks, 1);
    assert.isDefined(refused?.queueAutoBlockedAt);

    const { storedEvents } = yield* rewrite("second", then);
    assert.isTrue(storedEvents.some(({ event }) => routes.affectedBy(event)));
    const [waiting] = yield* runsOf(childThreadId);
    assert.deepEqual(
      [waiting?.queueNeedsAutoRoute, waiting?.queueAutoBlockedAt],
      [true, undefined],
    );
    yield* routes.queueChanged;
    assert.equal(accounts.checks, 2);
  }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
});

// regression: AB#14894 a rewrite kept the refusal its former words got on the route of its chat
it.effect.each(
  (["by itself", "by Resume"] as const).flatMap((how) => [
    { how, rewritten: "a person's words by an agent", first: byPerson, then: byAgent },
    { how, rewritten: "an agent's words by a person", first: byAgent, then: byPerson },
  ]),
)(
  "a rewrite of $rewritten, refused on the route of its chat, starts $how on one of its own",
  ({ how, rewritten, first, then }) => {
    const accounts: Parameters<typeof layerAutoRoutes>[0] = {
      haveRoom: true,
      checks: 0,
      finds: newPick,
      full: true,
    };
    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const name = `refused-on-shared-route ${rewritten}`;
      const { threadId, follower } = yield* followerOfTurn(name, reroutedSelection, first);
      const refused = yield* follower;
      assert.isDefined(refused.queueAutoBlockedAt);
      assert.deepEqual(
        [refused.status, refused.autoRoute, refused.queueNeedsAutoRoute],
        ["queued", undefined, undefined],
      );

      const routes = yield* makeRoutes;
      const { storedEvents } = yield* rewriterOf(threadId, refused.id)("rewrite", then);
      assert.isTrue(storedEvents.some(({ event }) => routes.affectedBy(event)));
      const waiting = yield* follower;
      assert.deepEqual(
        [waiting.queueNeedsAutoRoute, waiting.queueAutoBlockedAt],
        [true, undefined],
      );

      accounts.full = false;
      if (how === "by itself") yield* routes.queueChanged;
      else
        yield* threads.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`command:resume:${threadId}`),
          threadId,
        });
      const started = yield* follower;
      assert.deepEqual(
        [started.status, started.modelSelection, started.autoRoute, accounts.checks],
        ["starting", newPick, autoDecisionFor(newPick), 1],
      );
    }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
  },
);

// regression: AB#14894 a chat that came to use a message's own model through Auto took it along
it.effect("a message that names a model stays on it when its chat picks that model on Auto", () => {
  const accounts = { haveRoom: true, checks: 0 };
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = yield* createIdleThread("named-before-auto");
    for (const [step, type] of [
      ["turn", "start_immediately"],
      ["next", "queue_after_active"],
    ] as const)
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        threadId,
        attachments: [],
        ...byPerson,
        commandId: CommandId.make(`command:${step}:${threadId}`),
        messageId: MessageId.make(`message:${step}:${threadId}`),
        text: step,
        dispatchMode: { type },
        modelSelection: reroutedSelection,
      });
    yield* orchestrator.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make(`command:pick:${threadId}`),
      threadId,
      modelSelection: reroutedAutoPick,
    });
    yield* endTurn((yield* runsOf(threadId))[0]!);
    yield* orchestrator.resumeQueuedRuns;
    yield* (yield* makeRoutes).queueChanged;
    const next = (yield* runsOf(threadId))[1];
    assert.deepEqual(
      [next?.status, next?.modelSelection, next?.autoRoute, accounts.checks],
      ["starting", reroutedSelection, undefined, 0],
    );
  }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
});

/** Sends this to the chat on the model, and gives back its run. */
const sendOn = Effect.fn("test.repoCapWakeQueue.sendOn")(function* (
  threadId: ThreadId,
  step: string,
  selection: ModelSelection,
  options: Partial<Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>>,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const messageId = MessageId.make(`message:${step}:${threadId}`);
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    threadId,
    messageId,
    commandId: CommandId.make(`command:${step}:${threadId}`),
    text: step,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    ...byPerson,
    modelSelection: selection,
    ...options,
  });
  return (yield* runsOf(threadId)).find((run) => run.userMessageId === messageId)!;
});

/** What an Auto message sends that got a route of its own, or that stays on the one of its chat. */
const onAuto = (selection: ModelSelection) => ({
  requestedModelSelection: { ...selection, quotaAwareAuto: true as const },
});
const onOwnRoute = (selection: ModelSelection) => ({
  ...onAuto(selection),
  autoRoute: autoDecisionFor(selection),
});

// regression: AB#14894 a message whose route lost a race left Auto together with its chat
it.effect("an Auto message whose route lost a race stays on Auto when its chat leaves it", () => {
  const accounts = { haveRoom: true, checks: 0 };
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = yield* createIdleThread("lost-race");
    const turn = yield* sendOn(threadId, "turn", modelSelection, onOwnRoute(modelSelection));
    // Its route was found before the turn above came, which it does not name as the one before it.
    const raced = yield* sendOn(threadId, "raced", newPick, {
      ...onOwnRoute(newPick),
      dispatchMode: { type: "queue_after_active" },
    });
    assert.deepEqual(
      [raced.status, raced.modelSelection, raced.autoRoute],
      ["queued", modelSelection, autoDecisionFor(modelSelection)],
    );
    yield* orchestrator.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make(`command:pick:${threadId}`),
      threadId,
      modelSelection: newPick,
    });
    yield* endTurn(turn);
    yield* orchestrator.resumeQueuedRuns;
    yield* (yield* makeRoutes).queueChanged;
    const started = (yield* runsOf(threadId)).find((run) => run.id === raced.id);
    assert.deepEqual(
      [started?.status, started?.modelSelection, started?.autoRoute, accounts.checks],
      ["starting", reroutedSelection, autoDecisionFor(reroutedSelection), 1],
    );
  }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
});

// regression: AB#14894 a queued message counted as Auto by its model alone, whoever had named it
it.effect.each([
  { field: "restartContinuationOfRunId", rewrite: "nobody rewrote", auto: true },
  { field: "usageLimitContinuationOfRunId", rewrite: "nobody rewrote", auto: true },
  { field: "automaticContinuationOfRunId", rewrite: "nobody rewrote", auto: true },
  { field: "restartContinuationOfRunId", rewrite: "an agent reworded", auto: true },
  { field: "restartContinuationOfRunId", rewrite: "a person reworded", auto: true },
  { field: "restartContinuationOfRunId", rewrite: "an agent put on its model", auto: false },
] as const)("a queued $field of an Auto chat that $rewrite is on Auto: $auto", (row) => {
  const { field, rewrite, auto } = row;
  const accounts = { haveRoom: true, checks: 0 };
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = yield* createIdleThread("goes-on");
    const turn = yield* sendOn(threadId, "turn", modelSelection, onOwnRoute(modelSelection));
    const next = yield* sendOn(threadId, "next", modelSelection, {
      createdBy: "agent",
      creationSource: "server",
      dispatchMode: { type: "queue_after_active" },
    });
    yield* writeRun("goes-on", { ...next, [field]: turn.id });
    if (rewrite !== "nobody rewrote") {
      yield* rewriterOf(threadId, next.id)(
        "rewrite",
        rewrite === "a person reworded" ? byPerson : byAgent,
        auto ? undefined : modelSelection,
      );
    }
    yield* endTurn(turn);
    // The turn's account ran out, so the next one moves either way. Only one on Auto looks for a route.
    yield* orchestrator.resumeQueuedRuns;
    yield* (yield* makeRoutes).queueChanged;
    const started = (yield* runsOf(threadId)).find((run) => run.id === next.id);
    assert.deepEqual(
      [started?.status, started?.modelSelection, started?.autoRoute, accounts.checks],
      [
        "starting",
        reroutedSelection,
        auto ? autoDecisionFor(reroutedSelection) : undefined,
        auto ? 1 : 0,
      ],
    );
  }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
});

// regression: AB#14894 a steer sent again after its turn named that turn's model, and ended Auto
it.effect.each([
  { names: "the model of its turn", selection: modelSelection, auto: true },
  { names: "another model", selection: reroutedSelection, auto: false },
])("a steer sent again after its turn on $names keeps its chat on Auto: $auto", (row) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = yield* createIdleThread(`steer on ${row.selection.model}`);
    const turn = yield* sendOn(threadId, "turn", modelSelection, onOwnRoute(modelSelection));
    const { messages } = yield* orchestrator.getThreadProjection(threadId);
    const steer = { ...messages[0]!, id: MessageId.make(`message:steer:${threadId}`) };
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make(`${steer.id}:sent`),
          type: "message.updated",
          threadId,
          runId: turn.id,
          occurredAt: yield* DateTime.now,
          payload: { ...steer, runId: turn.id },
        },
      ],
    });
    yield* endTurn(turn);
    yield* orchestrator.dispatch({
      ...byPerson,
      type: "message.dispatch",
      commandId: CommandId.make(`command:steer-again:${threadId}`),
      threadId,
      messageId: steer.id,
      text: steer.text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      steerFollowUpOfRunId: turn.id,
      modelSelection: row.selection,
    });
    yield* orchestrator.resumeQueuedRuns;
    const { thread, runs } = yield* orchestrator.getThreadProjection(threadId);
    const again = runs.find((run) => run.userMessageId === steer.id);
    assert.deepEqual(
      [again?.status, again?.modelSelection, again?.autoRoute],
      ["starting", row.selection, row.auto ? autoDecisionFor(modelSelection) : undefined],
    );
    assert.equal(thread.autoRouteOwnerRunId, row.auto ? again?.id : undefined);
  }).pipe(Effect.provide(layerTest)),
);

const parkedNamed = { ...modelSelection, model: "gpt-5.6", options: deepEffort };

// regression: AB#14886 a Stop, or a later pick for its chat, put a named task on Auto
it.effect.each(
  (["when a slot is free", "by Resume after a Stop"] as const).flatMap((how) => [
    { how, since: "with no pick for its chat since", pick: undefined },
    {
      how,
      since: "with its chat put on Auto for the same model since",
      pick: { ...parkedNamed, quotaAwareAuto: true },
    },
    {
      how,
      since: "with its chat put on Auto for another model since",
      pick: reroutedAutoPick,
    },
  ]),
)(
  "a named task the former release parked starts on its own model $how, $since",
  ({ how, since, pick }) => {
    const accounts = { haveRoom: true, checks: 0 };
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const eventSink = yield* EventSink.EventSinkV2;
      const name = `parked-named ${how}${since}`;
      const named = parkedNamed;
      const { childThreadId, held } = yield* delegateHeld(name, {
        memory: false,
        parentAutoRoute: autoDecisionFor(modelSelection),
        childSelection: named,
      });
      const [parentRun] = yield* runsOf(ThreadId.make(`thread:${name}`));
      const { thread } = yield* orchestrator.getThreadProjection(childThreadId);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${childThreadId}:former-owner`),
            type: "thread.metadata-updated",
            threadId: childThreadId,
            occurredAt: yield* DateTime.now,
            payload: { ...thread, autoRouteOwnerRunId: parentRun!.id },
          },
        ],
      });
      const { queueHeldByRepoCap: _line, ...parked } = held;
      yield* writeRun("parked", { ...parked, queueNeedsAutoRoute: true });
      if (pick !== undefined)
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`command:pick:${name}`),
          threadId: childThreadId,
          modelSelection: pick,
        });
      const stopped = how === "by Resume after a Stop";
      if (stopped) yield* stopThread(childThreadId, name);

      yield* dropInheritedAutoRoute;
      yield* routeParkedAutoRuns;
      const replay = yield* ProjectionReplay.ProjectionReplay.pipe(
        Effect.provide(
          ProjectionReplay.layer.pipe(
            Layer.provide(Layer.merge(EventStore.layer, ProjectionStore.layer)),
          ),
        ),
      );
      assert.isTrue((yield* replay.rebuild).valid);
      const [waiting] = yield* runsOf(childThreadId);
      assert.deepEqual(
        [waiting?.status, waiting?.queueHeld, waiting?.queueHeldByRepoCap],
        ["queued", true, stopped ? undefined : true],
      );

      if (stopped)
        yield* threads.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`command:resume:${name}`),
          threadId: childThreadId,
        });
      else yield* (yield* RepoCapWakeQueue.make).queueChanged;
      yield* (yield* makeRoutes).queueChanged;
      const [started] = yield* runsOf(childThreadId);
      assert.deepEqual(
        [started?.status, started?.modelSelection, started?.autoRoute, accounts.checks],
        ["starting", named, undefined, 0],
      );
    }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
  },
);

const reviewRounds: ProviderWorkflowRounds = [
  {
    id: "review",
    participants: [
      { id: "reviewer", role: "review" },
      { id: "second", targets: [{ differentDriverFrom: ["reviewer"] }] },
    ],
  },
];

/** A delegated review in line for a slot, whose account ran out, and what its chat records of it. */
const reviewWithLapsedRoute = Effect.fn("test.repoCapWakeQueue.reviewWithLapsedRoute")(function* (
  name: string,
  task: Pick<DelegatedTaskRequest, "workflowParticipation"> = {},
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { childThreadId, held } = yield* delegateHeld(name, {
    memory: false,
    childAutoRoute: {
      ...autoDecisionFor(modelSelection),
      requiredOptions: deepEffort,
      reviewOfInstanceId: ProviderInstanceId.make("author"),
    },
    task: { role: "review", ...task },
  });
  assert.isUndefined(held.delegatedTaskId);
  yield* (yield* RepoCapWakeQueue.make).queueChanged;
  const parentThreadId = ThreadId.make(`thread:${name}`);
  const record = Effect.map(
    orchestrator.getThreadProjection(parentThreadId),
    ({ subagents, turnItems }) => {
      const recorded = subagents.find((candidate) => candidate.childThreadId === childThreadId)!;
      const item = turnItems.find(
        (row) => row.type === "subagent" && row.subagentId === recorded.id,
      );
      return { task: recorded, itemDriver: item?.type === "subagent" ? item.driver : undefined };
    },
  );
  const child = Effect.map(runsOf(childThreadId), (runs) => runs[0]!);
  assert.deepEqual([(yield* child).status, (yield* child).queueNeedsAutoRoute], ["queued", true]);
  return { parentThreadId, childThreadId, record, child };
});

it.effect.each(["by itself", "by Resume"] as const)(
  "queued research rerouted %s stays on the subscription",
  (how) => {
    const accounts: Parameters<typeof layerAutoRoutes>[0] = { haveRoom: true, checks: 0 };
    return Effect.gen(function* () {
      const { childThreadId } = yield* delegateHeld(`research ${how}`, {
        memory: false,
        childAutoRoute: autoDecisionFor(modelSelection),
        task: { role: "research", reviewAssignment: { handle: "review_limited", planOnly: true } },
      });
      yield* (yield* RepoCapWakeQueue.make).queueChanged;
      if (how === "by itself") yield* (yield* makeRoutes).queueChanged;
      else {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        yield* threads.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("command:resume-research"),
          threadId: childThreadId,
        });
      }
      assert.equal(accounts.asked?.requesterThreadId, childThreadId);
      assert.isTrue(accounts.asked?.planOnly);
    }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
  },
);

// regression: AB#14894 a rerouted task forgot its role, its options and its place in the workflow
it.effect.each(["by itself", "by Resume"] as const)(
  "a delegated review rerouted %s asks for the same work, and its chat's record moves with it",
  (how) => {
    const accounts: Parameters<typeof layerAutoRoutes>[0] = {
      haveRoom: true,
      checks: 0,
      driver: otherDriver,
    };
    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const { childThreadId, record, child } = yield* reviewWithLapsedRoute(`review ${how}`, {
        workflowParticipation: { participant: "reviewer", rounds: reviewRounds },
      });
      const { task } = yield* record;
      if (how === "by itself") yield* (yield* makeRoutes).queueChanged;
      else
        yield* threads.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("command:resume-review"),
          threadId: childThreadId,
        });

      const { asked } = accounts;
      assert.deepEqual(
        {
          workClass: asked?.workClass,
          role: asked?.role,
          reviewOfInstanceId: asked?.reviewOfInstanceId,
          requiredOptions: asked?.requiredOptions,
          workflow: asked?.workflow,
          declarationTaskId: asked?.declarationTaskId,
          retryWorkflowAssignment: asked?.retryWorkflowAssignment,
        },
        {
          workClass: "delegated",
          role: "review",
          reviewOfInstanceId: ProviderInstanceId.make("author"),
          requiredOptions: deepEffort,
          workflow: { participant: "reviewer", rounds: reviewRounds },
          declarationTaskId: task.id,
          retryWorkflowAssignment: { taskId: task.id, expectedDriver: driver },
        },
      );
      assert.deepEqual((yield* child).modelSelection, reroutedSelection);
      // Kept, as a rewrite of the message has to ask for the same again, and so does the message
      // itself if a restart puts it back in the queue.
      assert.deepEqual((yield* child).queueRouteRequest, {
        requiredOptions: deepEffort,
        reviewOfInstanceId: ProviderInstanceId.make("author"),
      });
      const moved = yield* record;
      assert.deepEqual(
        [moved.task.driver, moved.task.modelSelection, moved.task.model, moved.itemDriver],
        [otherDriver, reroutedSelection, reroutedSelection.model, otherDriver],
      );
      assert.deepEqual(
        [moved.task.status, moved.task.providerThreadId],
        [task.status, task.providerThreadId],
      );
    }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
  },
);

// regression: AB#14894 a review that went on after a restart was routed as if nobody delegated it
it.effect.each([
  { next: "the turn that goes on after a restart", asksFor: "the review" },
  { next: "a follow-up of its own task", asksFor: "the review" },
  { next: "a message after its task ended", asksFor: "no delegated work" },
  { next: "the task, with the decision an earlier release left on it", asksFor: "the review" },
] as const)("in a delegated review, $next asks for $asksFor", ({ next, asksFor }) => {
  const accounts: Parameters<typeof layerAutoRoutes>[0] = {
    haveRoom: true,
    checks: 0,
    driver: otherDriver,
  };
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const { parentThreadId, childThreadId, record, child } = yield* reviewWithLapsedRoute(
      `next in review: ${next}`,
      { workflowParticipation: { participant: "reviewer", rounds: reviewRounds } },
    );
    const { task } = yield* record;
    const first = yield* child;
    if (next.startsWith("the task")) {
      const { queueRouteRequest, ...former } = first;
      yield* writeRun("former-release", {
        ...former,
        autoRoute: { ...autoDecisionFor(modelSelection), ...queueRouteRequest },
      });
    } else {
      const now = yield* DateTime.now;
      const secondId = RunId.make(`${first.id}:next`);
      const { messages } = yield* orchestrator.getThreadProjection(childThreadId);
      const message = messages.find((candidate) => candidate.id === first.userMessageId)!;
      const secondMessage = { ...message, id: MessageId.make(`${secondId}:message`) };
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${secondMessage.id}:sent`),
            type: "message.updated",
            threadId: childThreadId,
            runId: secondId,
            occurredAt: now,
            payload: { ...secondMessage, runId: secondId },
          },
          ...(next === "a message after its task ended"
            ? [
                {
                  id: EventId.make(`${task.id}:ended`),
                  type: "subagent.updated" as const,
                  threadId: parentThreadId,
                  occurredAt: now,
                  payload: { ...task, status: "completed" as const, completedAt: now },
                },
              ]
            : []),
        ],
      });
      yield* writeRun(
        "queued",
        {
          ...first,
          id: secondId,
          ordinal: 2,
          userMessageId: secondMessage.id,
          rootNodeId: null,
          ...(next.startsWith("the turn") ? { restartContinuationOfRunId: first.id } : {}),
          ...(next.startsWith("a follow-up") ? { delegatedTaskId: task.id } : {}),
        },
        "run.created",
      );
      yield* writeRun("ended", { ...first, status: "interrupted", completedAt: now });
    }
    yield* (yield* makeRoutes).queueChanged;

    const { asked } = accounts;
    const delegated = asksFor === "the review";
    assert.deepEqual(
      {
        workClass: asked?.workClass,
        role: asked?.role,
        reviewOfInstanceId: asked?.reviewOfInstanceId,
        requiredOptions: asked?.requiredOptions,
        workflow: asked?.workflow,
      },
      {
        workClass: delegated ? "delegated" : "interactive",
        role: delegated ? "review" : undefined,
        reviewOfInstanceId: delegated ? ProviderInstanceId.make("author") : undefined,
        requiredOptions: deepEffort,
        workflow: delegated ? { participant: "reviewer", rounds: reviewRounds } : undefined,
      },
    );
    const routed = (yield* runsOf(childThreadId)).at(-1);
    assert.deepEqual(routed?.modelSelection, reroutedSelection);
    // The parent's record moves with its own task only.
    assert.equal((yield* record).task.driver, delegated ? otherDriver : driver);
  }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
});

// regression: AB#14894 two participants of one round could end up on the same provider
it.effect.each(["by itself", "by Resume"] as const)(
  "a route found %s before the workflow took on another participant is not used",
  (how) => {
    const accounts: Parameters<typeof layerAutoRoutes>[0] = {
      haveRoom: true,
      checks: 0,
      driver: otherDriver,
    };
    let whileChecking: Effect.Effect<void> = Effect.void;
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const { parentThreadId, childThreadId, record, child } = yield* reviewWithLapsedRoute(
        `stale-review ${how}`,
        { workflowParticipation: { participant: "reviewer", rounds: reviewRounds } },
      );
      const before = yield* record;
      const [parentRun] = yield* runsOf(parentThreadId);
      whileChecking = orchestrator
        .dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`command:second:${how}`),
          parentThreadId,
          parentRunId: parentRun!.id,
          parentNodeId: parentRun!.rootNodeId!,
          task: "Review it too",
          modelSelection: { ...modelSelection, instanceId: otherInstanceId },
          workflowParticipation: { participant: "second", declaredBy: before.task.id },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.asVoid, Effect.orDie);
      const routes = yield* makeRoutes;
      if (how === "by itself") yield* routes.queueChanged;
      else {
        const refusal = yield* threads
          .dispatch({
            type: "queue.resume",
            commandId: CommandId.make("command:resume-stale-review"),
            threadId: childThreadId,
          })
          .pipe(Effect.flip);
        assert.include(String(refusal), "workflow changed while Auto chose its account");
      }
      assert.deepEqual(yield* record, before);
      assert.deepEqual(
        [(yield* child).status, (yield* child).queueNeedsAutoRoute],
        ["queued", true],
      );

      // The next check sees the new participant, so it leaves that one's provider alone.
      whileChecking = Effect.void;
      accounts.driver = driver;
      yield* TestClock.adjust("30 seconds");
      yield* routes.queueChanged;
      assert.deepEqual((yield* child).modelSelection, reroutedSelection);
      const { task } = yield* record;
      assert.deepEqual([task.driver, task.modelSelection], [driver, reroutedSelection]);
    }).pipe(
      Effect.provide(
        layerAutoRoutes(
          accounts,
          { free: 5 },
          Effect.suspend(() => whileChecking),
        ),
      ),
    );
  },
);

it.effect("a follow-up recorded as idle while it was held moves with its chat too", () => {
  const accounts: Parameters<typeof layerAutoRoutes>[0] = {
    haveRoom: true,
    checks: 0,
    driver: otherDriver,
  };
  return Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const { parentThreadId, record, child } = yield* reviewWithLapsedRoute("idle-record");
    const { task } = yield* record;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:idle-record"),
          type: "subagent.updated",
          threadId: parentThreadId,
          occurredAt: yield* DateTime.now,
          payload: { ...task, status: "idle" },
        },
      ],
    });
    yield* (yield* makeRoutes).queueChanged;
    assert.deepEqual((yield* child).modelSelection, reroutedSelection);
    const moved = yield* record;
    assert.deepEqual(
      [moved.task.status, moved.task.driver, moved.task.modelSelection, moved.itemDriver],
      ["idle", otherDriver, reroutedSelection, otherDriver],
    );
  }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
});

it.effect("a task whose delegating turn was stopped still gets its route", () => {
  const accounts = { haveRoom: true, checks: 0 };
  return Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const { parentThreadId, record, child } = yield* reviewWithLapsedRoute("stopped-parent");
    const before = yield* record;
    const [turn] = yield* runsOf(parentThreadId);
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:stopped-parent"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: turn!.id,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: { ...turn!, status: "cancelled", completedAt: now },
        },
      ],
    });
    yield* (yield* makeRoutes).queueChanged;
    assert.deepEqual((yield* child).modelSelection, reroutedSelection);
    assert.deepEqual(yield* record, before);
  }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
});

it.effect.each([
  {
    editor: "an agent",
    editedBy: { createdBy: "agent", creationSource: "mcp" },
    requiredOptions: [{ id: "reasoningEffort", value: "low" }],
  },
  // A composer sends the options of the run it shows.
  {
    editor: "a person",
    editedBy: { createdBy: "user", creationSource: "web" },
    requiredOptions: undefined,
  },
] as const)(
  "a review that $editor put on another Auto pick asks for that pick's options, and names the same author",
  ({ editor, editedBy, requiredOptions }) => {
    const accounts: Parameters<typeof layerAutoRoutes>[0] = { haveRoom: true, checks: 0 };
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { childThreadId, child } = yield* reviewWithLapsedRoute(`edited by ${editor}`);
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("command:edit-review"),
        threadId: childThreadId,
        runId: (yield* child).id,
        text: "Review it quickly",
        editedBy,
        modelSelection: {
          ...reroutedSelection,
          options: [{ id: "reasoningEffort", value: "low" }],
          quotaAwareAuto: true,
        },
      });
      yield* (yield* makeRoutes).queueChanged;
      assert.deepEqual(accounts.asked?.requiredOptions, requiredOptions);
      assert.equal(accounts.asked?.reviewOfInstanceId, ProviderInstanceId.make("author"));
      assert.deepEqual((yield* child).modelSelection, reroutedSelection);
    }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
  },
);

// regression: AB#14894 a task an agent gave other options kept the route found for the former ones
it.effect.each([
  { editor: "an agent", editedBy: { createdBy: "agent", creationSource: "mcp" }, asksFor: "low" },
  // The task was an agent's. A composer sends the options of the run it shows.
  {
    editor: "a person",
    editedBy: { createdBy: "user", creationSource: "web" },
    asksFor: undefined,
  },
] as const)(
  "options that $editor saves with an agent's routed task get a route of their own",
  ({ editor, editedBy, asksFor }) => {
    const lowEffort = [{ id: "reasoningEffort", value: "low" }];
    const former = { ...reroutedSelection, options: deepEffort };
    const found = { ...reroutedSelection, options: lowEffort };
    const accounts: Parameters<typeof layerAutoRoutes>[0] = {
      haveRoom: true,
      checks: 0,
      finds: found,
    };
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const decision = { ...autoDecisionFor(former), requiredOptions: deepEffort };
      const { childThreadId, held } = yield* delegateHeld(`options by ${editor}`, {
        memory: false,
        childSelection: former,
        childAutoRoute: decision,
      });
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("command:edit-options"),
        threadId: childThreadId,
        runId: held.id,
        text: "Fix it quickly",
        editedBy,
        modelSelection: { ...found, quotaAwareAuto: true },
      });
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      yield* (yield* makeRoutes).queueChanged;
      yield* queue.queueChanged;

      const [run] = yield* runsOf(childThreadId);
      assert.equal(run?.status, "starting");
      assert.equal(accounts.checks, 1);
      assert.deepEqual(accounts.asked?.requiredOptions, asksFor && lowEffort);
      assert.deepEqual(run?.modelSelection, found);
      assert.deepEqual(run?.autoRoute, autoDecisionFor(found));
      // A person's route need not meet the options, but another author's rewrite asks for them.
      assert.deepEqual(run?.queueRouteRequest, { requiredOptions: lowEffort });
    }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
  },
);

it.effect.each([
  { edit: "other options", options: [{ id: "reasoningEffort", value: "low" }] },
  { edit: "no options", options: [] },
])("a route found for the options asked for before an edit to $edit is not used", (row) => {
  const accounts: Parameters<typeof layerAutoRoutes>[0] = { haveRoom: true, checks: 0 };
  let whileChecking: Effect.Effect<void> = Effect.void;
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { childThreadId, child } = yield* reviewWithLapsedRoute(`edited to ${row.edit}`);
    const { id: runId } = yield* child;
    const edit = orchestrator.dispatch({
      type: "queued-run.edit",
      commandId: CommandId.make("command:edit-while-checking"),
      threadId: childThreadId,
      runId,
      text: "Review it with other options",
      editedBy: { createdBy: "agent", creationSource: "mcp" },
      modelSelection: {
        ...reroutedSelection,
        options: row.options,
        quotaAwareAuto: true,
      },
    });
    whileChecking = TestClock.adjust("1 second").pipe(
      Effect.andThen(edit),
      Effect.asVoid,
      Effect.orDie,
    );
    const routes = yield* makeRoutes;
    yield* routes.queueChanged;
    assert.deepEqual(accounts.asked?.requiredOptions, deepEffort);
    assert.deepEqual([(yield* child).status, (yield* child).autoRoute], ["queued", undefined]);

    whileChecking = Effect.void;
    yield* routes.queueChanged;
    assert.deepEqual(accounts.asked?.requiredOptions, row.options);
    assert.equal(accounts.asked?.reviewOfInstanceId, ProviderInstanceId.make("author"));
    assert.deepEqual((yield* child).autoRoute, autoDecisionFor(reroutedSelection));
  }).pipe(
    Effect.provide(
      layerAutoRoutes(
        accounts,
        { free: 5 },
        Effect.suspend(() => whileChecking),
      ),
    ),
  );
});

it.effect("an Auto pick saved again without options still asks for those of the review", () => {
  const accounts: Parameters<typeof layerAutoRoutes>[0] = { haveRoom: true, checks: 0 };
  return Effect.gen(function* () {
    const { childThreadId, child } = yield* reviewWithLapsedRoute("saved-again-review");
    const { id: runId, modelSelection: shown } = yield* child;
    yield* rewriterOf(childThreadId, runId)("again", byAgent, { ...shown, quotaAwareAuto: true });
    yield* (yield* makeRoutes).queueChanged;
    assert.deepEqual(
      [accounts.asked?.requiredOptions, accounts.asked?.reviewOfInstanceId],
      [deepEffort, ProviderInstanceId.make("author")],
    );
  }).pipe(Effect.provide(layerAutoRoutes(accounts, { free: 5 })));
});

it.effect("a refused chat is passed only by those that take nothing it waits for", () => {
  const attempts: Array<{ thread: ThreadId | undefined; requiresSlot: string | undefined }> = [];
  const holders = new Set<ThreadId | undefined>();
  // Its own background command still runs, so it wakes into the running slot it has.
  let waiting: ThreadId | undefined;
  const running = { free: 1 };
  const admission = RepoConcurrencyAdmission.layerTest({
    withReservation: (input, use) =>
      Effect.gen(function* () {
        attempts.push({ thread: input.wakeThreadId, requiresSlot: input.requiresSlot });
        const holdsSlot = holders.has(input.wakeThreadId);
        const needed = input.wakeThreadId === waiting ? 0 : 1;
        const allowed =
          holdsSlot && needed <= running.free && !(input.requiresSlot === "running" && needed > 0);
        const decision = {
          allowed,
          activeCount: 4,
          requestedCount: 1,
          limit: 1,
          repoKey: "github.com/gigazoro/codeship",
          breakdown: [],
          ...(holdsSlot ? {} : { takesNewSlot: true as const }),
        };
        if (!allowed) return { admitted: false as const, decision };
        running.free -= needed;
        return { admitted: true as const, decision, value: yield* use(decision) };
      }),
  });
  return Effect.gen(function* () {
    const names = ["new-1", "holder-1", "new-2", "holder-2", "holder-3", "new-3", "holder-4"];
    const threads: Array<ThreadId> = [];
    for (const name of names) {
      const threadId = yield* createIdleThread(`slot-${name}`);
      if (name.startsWith("holder")) holders.add(threadId);
      yield* agentSend(threadId, `slot-${name}`, true);
      yield* TestClock.adjust("1 millis");
      threads.push(threadId);
    }
    waiting = threads.at(-1);
    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;
    // The first holder refused means the repository runs at its cap: from there on only a chat
    // that needs no further running slot starts, and a refused one without a slot changes nothing.
    assert.deepEqual(
      attempts,
      [undefined, "held", "held", "held", "running", "running", "running"].map(
        (requiresSlot, index) => ({ thread: threads[index], requiresSlot }),
      ),
    );
    const queued = yield* Effect.forEach(threads, (threadId) =>
      runsOf(threadId).pipe(Effect.map(([run]) => run?.status === "queued")),
    );
    assert.deepEqual(queued, [true, false, true, true, true, true, false]);
    assert.isTrue(yield* queue.isWaiting);
  }).pipe(Effect.provide(Layer.merge(layerTest, admission)));
});

/** Makes the thread a chat of a schedule with this exemption, as the schedule's prompt does. */
const seedScheduledPrompt = Effect.fn("test.repoCapWakeQueue.seedScheduledPrompt")(function* (
  threadId: ThreadId,
  exemption: "drain" | "incident",
) {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const scheduledTaskId = ScheduledTaskId.make(`task:${threadId}`);
  yield* sql`CREATE TABLE IF NOT EXISTS scheduled_task_cap_exemption (task_id TEXT PRIMARY KEY, exemption TEXT NOT NULL)`;
  yield* sql`INSERT INTO scheduled_task_cap_exemption (task_id, exemption) VALUES (${scheduledTaskId}, ${exemption})`;
  yield* projections.apply({
    id: EventId.make(`event:scheduled-prompt:${threadId}`),
    type: "message.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: MessageId.make(`message:scheduled-prompt:${threadId}`),
      threadId,
      runId: null,
      nodeId: null,
      role: "user",
      text: "Run the schedule",
      attachments: [],
      streaming: false,
      createdBy: "system",
      creationSource: "web",
      scheduledTaskId,
      createdAt: now,
      updatedAt: now,
    },
  });
});

it.effect.each([
  { exemption: "incident", takesNewSlot: false },
  { exemption: "incident", takesNewSlot: true },
  { exemption: "drain", takesNewSlot: false },
  { exemption: "drain", takesNewSlot: true },
] as const)(
  "a chat of an exempt schedule starts past the sends its full repository holds: %o",
  ({ exemption, takesNewSlot }) => {
    const attempts: Array<{ thread: ThreadId | undefined; requiresSlot: string | undefined }> = [];
    let scheduled: ThreadId | undefined;
    const admission = RepoConcurrencyAdmission.layerTest({
      withReservation: (input, use) =>
        Effect.gen(function* () {
          const { requiresSlot } = input;
          attempts.push({ thread: input.wakeThreadId, requiresSlot });
          const allowed = input.wakeThreadId === scheduled && requiresSlot === undefined;
          const decision = {
            allowed,
            activeCount: 4,
            requestedCount: 1,
            limit: 4,
            repoKey: "github.com/gigazoro/codeship",
            breakdown: [],
            ...(takesNewSlot ? { takesNewSlot: true as const } : {}),
          };
          if (!allowed) return { admitted: false as const, decision };
          return { admitted: true as const, decision, value: yield* use(decision) };
        }),
    });
    return Effect.gen(function* () {
      const older = yield* createIdleThread("exempt-older");
      scheduled = yield* createIdleThread("exempt-scheduled");
      yield* seedScheduledPrompt(scheduled, exemption);
      yield* agentSend(older, "exempt-older", true);
      yield* TestClock.adjust("1 second");
      const [held] = yield* agentSend(scheduled, "exempt-scheduled", true);
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;

      assert.deepEqual(attempts, [
        { thread: older, requiresSlot: undefined },
        { thread: scheduled, requiresSlot: undefined },
      ]);
      const started = (yield* runsOf(scheduled)).find((run) => run.id === held?.id);
      assert.equal(started?.status, "starting");
      assert.equal((yield* runsOf(older))[0]?.status, "queued");
    }).pipe(Effect.provide(Layer.merge(layerTest, admission)));
  },
);

it.effect("a drain refused for memory does not hold back the sends behind it", () => {
  let drain: ThreadId | undefined;
  const admission = RepoConcurrencyAdmission.layerTest({
    withReservation: (input, use) =>
      Effect.gen(function* () {
        const allowed = input.wakeThreadId !== drain;
        const decision = {
          allowed,
          activeCount: 1,
          requestedCount: 1,
          limit: 4,
          repoKey: "github.com/gigazoro/codeship",
          breakdown: [],
        };
        if (allowed) return { admitted: true as const, decision, value: yield* use(decision) };
        const memoryShortage = {
          kind: "available" as const,
          totalBytes: 32,
          availableBytes: 1,
          reserveBytes: 2,
        };
        return { admitted: false as const, decision: { ...decision, memoryShortage } };
      }),
  });
  return Effect.gen(function* () {
    drain = yield* createIdleThread("memory-drain");
    const ordinary = yield* createIdleThread("memory-ordinary");
    yield* agentSend(drain, "memory-drain", true);
    yield* TestClock.adjust("1 second");
    const [held] = yield* agentSend(ordinary, "memory-ordinary", true);
    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;

    assert.equal((yield* runsOf(drain))[0]?.status, "queued");
    const started = (yield* runsOf(ordinary)).find((run) => run.id === held?.id);
    assert.equal(started?.status, "starting");
    assert.isTrue(yield* queue.isWaiting);
  }).pipe(Effect.provide(Layer.merge(layerTest, admission)));
});

it.effect(
  "a full repository holds back only its own sends, not a worktree of another repository in the same project",
  () => {
    const attempts: Array<ThreadId | undefined> = [];
    const other = ThreadId.make("thread:other-repo");
    // The admission reads the worktree's repository; this fake knows which thread works there.
    const repositoryOf = (threadId: ThreadId | undefined) =>
      threadId === other ? "other" : "project";
    return Effect.gen(function* () {
      const full = yield* createIdleThread("full-repo-a");
      const fullLater = yield* createIdleThread("full-repo-b");
      yield* createIdleThread("other-repo", "/worktrees/other-repository");
      yield* agentSend(full, "full-repo-a", true);
      yield* agentSend(fullLater, "full-repo-b", true);
      const [otherRun] = yield* agentSend(other, "other-repo", true);
      const queue = yield* RepoCapWakeQueue.make;

      yield* queue.queueChanged;
      assert.deepEqual(attempts, [full, fullLater, other]);
      assert.notEqual(
        (yield* runsOf(other)).find((run) => run.id === otherRun?.id)?.status,
        "queued",
      );
      assert.equal((yield* runsOf(fullLater))[0]?.status, "queued");
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerTest,
          RepoConcurrencyAdmission.layerTest({
            repositoryOf: (input) => Effect.succeed(repositoryOf(input.wakeThreadId)),
            withReservation: (input, use) =>
              Effect.gen(function* () {
                attempts.push(input.wakeThreadId);
                const allowed = repositoryOf(input.wakeThreadId) === "other";
                const decision = {
                  allowed,
                  activeCount: allowed ? 0 : 4,
                  requestedCount: 1,
                  limit: 4,
                  repoKey: null,
                  breakdown: [],
                };
                if (!allowed) return { admitted: false as const, decision };
                return { admitted: true as const, decision, value: yield* use(decision) };
              }),
          }),
        ),
      ),
    );
  },
);

it.effect("a reviewer's held send passes one that a repository gate holds ahead of it", () => {
  const attempts: Array<{ thread: ThreadId | undefined; senders: ReadonlyArray<ThreadId> }> = [];
  let reviewer: ThreadId | undefined;
  const admission = RepoConcurrencyAdmission.layerTest({
    withReservation: (input, use) =>
      Effect.gen(function* () {
        const senders = input.senderThreadIds ?? [];
        attempts.push({ thread: input.wakeThreadId, senders });
        const drains = reviewer !== undefined && senders.includes(reviewer);
        const decision = {
          allowed: drains,
          activeCount: 0,
          requestedCount: 1,
          limit: 4,
          repoKey: "github.com/gigazoro/codeship",
          breakdown: [],
          ...(drains ? {} : { gateFailure: "main_red" as const }),
        };
        if (!drains) return { admitted: false as const, decision };
        return { admitted: true as const, decision, value: yield* use(decision) };
      }),
  });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE IF NOT EXISTS scheduled_task_cap_exemption (task_id TEXT PRIMARY KEY, exemption TEXT NOT NULL)`;
    const plain = yield* createIdleThread("gate-plain-sender");
    reviewer = yield* createIdleThread("gate-reviewer", null, projectId, ["review"]);
    const blocked = yield* createIdleThread("gate-blocked");
    const alsoBlocked = yield* createIdleThread("gate-also-blocked");
    const rework = yield* createIdleThread("gate-rework");
    // The line is oldest first, so each send needs its own instant.
    yield* agentSend(blocked, "gate-blocked", true, plain);
    yield* TestClock.adjust("1 second");
    yield* agentSend(alsoBlocked, "gate-also-blocked", true, plain);
    yield* TestClock.adjust("1 second");
    const [held] = yield* agentSend(rework, "gate-rework", true, reviewer);
    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;

    assert.deepEqual(attempts, [
      { thread: blocked, senders: [plain] },
      { thread: alsoBlocked, senders: [plain] },
      { thread: rework, senders: [reviewer] },
    ]);
    assert.notEqual((yield* runsOf(rework)).find((run) => run.id === held?.id)?.status, "queued");
    assert.equal((yield* runsOf(blocked))[0]?.status, "queued");
    assert.isTrue(yield* queue.isWaiting);
  }).pipe(Effect.provide(Layer.merge(layerTest, admission)));
});

it.effect(
  "a linked environment's reviewer's held send passes a repository gate; its ordinary thread's does not",
  () => {
    const attempts: Array<{ thread: ThreadId | undefined; drains: boolean }> = [];
    const admission = RepoConcurrencyAdmission.layerTest({
      withReservation: (input, use) =>
        Effect.gen(function* () {
          const drains = input.linkedSenderDrains === true;
          attempts.push({ thread: input.wakeThreadId, drains });
          const decision = {
            allowed: drains,
            activeCount: 0,
            requestedCount: 1,
            limit: 4,
            repoKey: "github.com/gigazoro/codeship",
            breakdown: [],
            ...(drains ? {} : { gateFailure: "main_red" as const }),
          };
          if (!drains) return { admitted: false as const, decision };
          return { admitted: true as const, decision, value: yield* use(decision) };
        }),
    });
    const linked = (threadId: string, drains: boolean): OrchestrationV2LinkedSender => ({
      environmentId: EnvironmentId.make("environment:desk"),
      threadId: ThreadId.make(threadId),
      title: threadId,
      ...(drains ? { drains: true as const } : {}),
    });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE IF NOT EXISTS scheduled_task_cap_exemption (task_id TEXT PRIMARY KEY, exemption TEXT NOT NULL)`;
      const blocked = yield* createIdleThread("linked-blocked");
      const rework = yield* createIdleThread("linked-rework");
      yield* agentSend(
        blocked,
        "linked-blocked",
        true,
        undefined,
        linked("thread:desk-chat", false),
      );
      yield* TestClock.adjust("1 second");
      const [held] = yield* agentSend(
        rework,
        "linked-rework",
        true,
        undefined,
        linked("thread:desk-reviewer", true),
      );
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;

      assert.deepEqual(attempts, [
        { thread: blocked, drains: false },
        { thread: rework, drains: true },
      ]);
      assert.notEqual((yield* runsOf(rework)).find((run) => run.id === held?.id)?.status, "queued");
      assert.equal((yield* runsOf(blocked))[0]?.status, "queued");
    }).pipe(Effect.provide(Layer.merge(layerTest, admission)));
  },
);

it.effect("a refusal for lack of a seat does not hold back a later send that needs none", () => {
  let owner: ThreadId | undefined;
  const admission = RepoConcurrencyAdmission.layerTest({
    withReservation: (input, use) =>
      Effect.gen(function* () {
        const holdsSeat = input.wakeThreadId === owner;
        const decision = {
          allowed: holdsSeat,
          activeCount: 1,
          requestedCount: holdsSeat ? 0 : 1,
          limit: 1,
          repoKey: "github.com/gigazoro/codeship",
          breakdown: [],
          ...(holdsSeat ? {} : { gateFailure: "machine_full" as const }),
        };
        if (!holdsSeat) return { admitted: false as const, decision };
        return { admitted: true as const, decision, value: yield* use(decision) };
      }),
  });
  return Effect.gen(function* () {
    const other = yield* createIdleThread("seat-other");
    owner = yield* createIdleThread("seat-owner");
    yield* agentSend(other, "seat-other", true);
    yield* TestClock.adjust("1 second");
    const [continuation] = yield* agentSend(owner, "seat-owner", true);
    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;

    const started = (yield* runsOf(owner)).find((run) => run.id === continuation?.id);
    assert.equal(started?.status, "starting");
    assert.equal((yield* runsOf(other))[0]?.status, "queued");
  }).pipe(Effect.provide(Layer.merge(layerTest, admission)));
});

const oneSeatAdmission = () => {
  let seats = 1;
  return RepoConcurrencyAdmission.layerTest({
    withReservation: (_input, use) =>
      Effect.gen(function* () {
        const allowed = seats > 0;
        if (allowed) seats -= 1;
        const decision = {
          allowed,
          activeCount: 1,
          requestedCount: 1,
          limit: 1,
          repoKey: "github.com/gigazoro/codeship",
          breakdown: [],
        };
        if (!allowed) return { admitted: false as const, decision };
        return { admitted: true as const, decision, value: yield* use(decision) };
      }),
  });
};

/** Links an open pull request, out of draft, to the thread: its change is ready to land. */
const linkReadyPullRequest = Effect.fn("test.repoCapWakeQueue.linkReadyPullRequest")(function* (
  threadId: ThreadId,
  number: number,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const key = { host: "github.com", repository: "gigazoro/codeship", number };
  yield* orchestrator.dispatch({
    type: "thread.pull-request.link",
    commandId: CommandId.make(`command:ready-to-land:link:${number}`),
    threadId,
    ...key,
    url: `https://github.com/gigazoro/codeship/pull/${number}`,
    source: "agent",
  });
  yield* orchestrator.dispatch({
    type: "thread.pull-request-link.sync",
    commandId: CommandId.make(`command:ready-to-land:sync:${number}`),
    threadId,
    ...key,
    snapshot: {
      state: "open",
      title: "Ready change",
      headBranch: "feature",
      baseBranch: "main",
      isDraft: false,
      updatedAt: null,
      syncedAt: DateTime.formatIso(yield* DateTime.now),
    },
    stack: null,
  });
});

it.effect("a change ready to land takes the only seat ahead of an older send", () =>
  Effect.gen(function* () {
    const older = yield* createIdleThread("ready-older-send");
    const ready = yield* createIdleThread("ready-to-land");
    yield* linkReadyPullRequest(ready, 11);
    yield* agentSend(older, "ready-older-send", true);
    yield* TestClock.adjust("1 second");
    const [landing] = yield* agentSend(ready, "ready-to-land", true);
    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;

    assert.equal((yield* runsOf(ready)).find((run) => run.id === landing?.id)?.status, "starting");
    assert.equal((yield* runsOf(older))[0]?.status, "queued");
  }).pipe(Effect.provide(Layer.merge(layerTest, oneSeatAdmission()))),
);

it.effect(
  "a delegated child's ready change moves the chat it lands through ahead of the child",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const older = yield* createIdleThread("child-ready-older-send");
      const parent = yield* createIdleThread("child-ready-parent");
      const child = yield* createIdleThread("child-ready-child", "/worktrees/child-ready-child");
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json,
        '$.lineage.parentThreadId', ${parent},
        '$.lineage.relationshipToParent', 'subagent',
        '$.lineage.rootThreadId', ${parent})
      WHERE thread_id = ${child}
    `;
      yield* linkReadyPullRequest(child, 12);
      yield* agentSend(older, "child-ready-older-send", true);
      yield* TestClock.adjust("1 second");
      const [childSend] = yield* agentSend(child, "child-ready-child", true);
      yield* TestClock.adjust("1 second");
      const [landing] = yield* agentSend(parent, "child-ready-parent", true);
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;

      assert.equal(
        (yield* runsOf(parent)).find((run) => run.id === landing?.id)?.status,
        "starting",
      );
      assert.equal(
        (yield* runsOf(child)).find((run) => run.id === childSend?.id)?.status,
        "queued",
      );
      assert.equal((yield* runsOf(older))[0]?.status, "queued");
    }).pipe(Effect.provide(Layer.merge(layerTest, oneSeatAdmission()))),
);

it.effect(
  "a delegated child's ready change moves its own send ahead while the chat it lands through has none waiting",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const older = yield* createIdleThread("idle-parent-older-send");
      const parent = yield* createIdleThread("idle-parent");
      const child = yield* createIdleThread("idle-parent-child", "/worktrees/idle-parent-child");
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json,
        '$.lineage.parentThreadId', ${parent},
        '$.lineage.relationshipToParent', 'subagent',
        '$.lineage.rootThreadId', ${parent})
      WHERE thread_id = ${child}
    `;
      yield* linkReadyPullRequest(child, 16);
      yield* agentSend(older, "idle-parent-older-send", true);
      yield* TestClock.adjust("1 second");
      const [childSend] = yield* agentSend(child, "idle-parent-child", true);
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;

      assert.equal(
        (yield* runsOf(child)).find((run) => run.id === childSend?.id)?.status,
        "starting",
      );
      assert.equal((yield* runsOf(older))[0]?.status, "queued");
    }).pipe(Effect.provide(Layer.merge(layerTest, oneSeatAdmission()))),
);

it.effect(
  "a delegated child's ready change moves its own send ahead when a gate refuses the chat it lands through",
  () => {
    let refusedParent: ThreadId | undefined;
    let seats = 1;
    const admission = RepoConcurrencyAdmission.layerTest({
      withReservation: (input, use) =>
        Effect.gen(function* () {
          const gated = input.wakeThreadId === refusedParent;
          const allowed = !gated && seats > 0;
          if (allowed) seats -= 1;
          const decision = {
            allowed,
            activeCount: 1,
            requestedCount: 1,
            limit: 1,
            repoKey: "github.com/gigazoro/codeship",
            breakdown: [],
            ...(gated ? { gateFailure: "main_red" as const } : {}),
          };
          if (!allowed) return { admitted: false as const, decision };
          return { admitted: true as const, decision, value: yield* use(decision) };
        }),
    });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const older = yield* createIdleThread("refused-parent-older-send");
      const parent = yield* createIdleThread("refused-parent");
      refusedParent = parent;
      const child = yield* createIdleThread(
        "refused-parent-child",
        "/worktrees/refused-parent-child",
      );
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json,
        '$.lineage.parentThreadId', ${parent},
        '$.lineage.relationshipToParent', 'subagent',
        '$.lineage.rootThreadId', ${parent})
      WHERE thread_id = ${child}
    `;
      yield* linkReadyPullRequest(child, 17);
      yield* agentSend(older, "refused-parent-older-send", true);
      yield* TestClock.adjust("1 second");
      const [childSend] = yield* agentSend(child, "refused-parent-child", true);
      yield* TestClock.adjust("1 second");
      const [landing] = yield* agentSend(parent, "refused-parent", true);
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;

      assert.deepEqual(
        [
          (yield* runsOf(parent)).find((run) => run.id === landing?.id)?.status,
          (yield* runsOf(child)).find((run) => run.id === childSend?.id)?.status,
          (yield* runsOf(older))[0]?.status,
        ],
        ["queued", "starting", "queued"],
      );
    }).pipe(Effect.provide(Layer.merge(layerTest, admission)));
  },
);

it.effect(
  "a second ready child moves its own send ahead past the refused chat both land through",
  () => {
    let refusedParent: ThreadId | undefined;
    let seats = 1;
    const admission = RepoConcurrencyAdmission.layerTest({
      withReservation: (input, use) =>
        Effect.gen(function* () {
          const gated = input.wakeThreadId === refusedParent;
          const allowed = !gated && seats > 0;
          if (allowed) seats -= 1;
          const decision = {
            allowed,
            activeCount: 1,
            requestedCount: 1,
            limit: 1,
            repoKey: "github.com/gigazoro/codeship",
            breakdown: [],
            ...(gated ? { gateFailure: "main_red" as const } : {}),
          };
          if (!allowed) return { admitted: false as const, decision };
          return { admitted: true as const, decision, value: yield* use(decision) };
        }),
    });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const older = yield* createIdleThread("sibling-older-send");
      const parent = yield* createIdleThread("sibling-parent");
      refusedParent = parent;
      const first = yield* createIdleThread("sibling-first", "/worktrees/sibling-first");
      const second = yield* createIdleThread("sibling-second", "/worktrees/sibling-second");
      for (const child of [first, second]) {
        yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json,
          '$.lineage.parentThreadId', ${parent},
          '$.lineage.relationshipToParent', 'subagent',
          '$.lineage.rootThreadId', ${parent})
        WHERE thread_id = ${child}
      `;
      }
      // The first child has been ready longest but has no send waiting.
      yield* linkReadyPullRequest(first, 18);
      yield* TestClock.adjust("1 second");
      yield* linkReadyPullRequest(second, 19);
      yield* agentSend(older, "sibling-older-send", true);
      yield* TestClock.adjust("1 second");
      const [secondSend] = yield* agentSend(second, "sibling-second", true);
      yield* TestClock.adjust("1 second");
      const [landing] = yield* agentSend(parent, "sibling-parent", true);
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;

      assert.deepEqual(
        [
          (yield* runsOf(parent)).find((run) => run.id === landing?.id)?.status,
          (yield* runsOf(second)).find((run) => run.id === secondSend?.id)?.status,
          (yield* runsOf(older))[0]?.status,
        ],
        ["queued", "starting", "queued"],
      );
    }).pipe(Effect.provide(Layer.merge(layerTest, admission)));
  },
);

it.effect.each([false, true])(
  "a chat that started the send landing two ready children leads both, whichever of its sends came first (rework first: %s)",
  (reworkFirst) => {
    let seats = 2;
    const admission = RepoConcurrencyAdmission.layerTest({
      withReservation: (_input, use) =>
        Effect.gen(function* () {
          const allowed = seats > 0;
          if (allowed) seats -= 1;
          const decision = {
            allowed,
            activeCount: 1,
            requestedCount: 1,
            limit: 2,
            repoKey: "github.com/gigazoro/codeship",
            breakdown: [],
          };
          if (!allowed) return { admitted: false as const, decision };
          return { admitted: true as const, decision, value: yield* use(decision) };
        }),
    });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE IF NOT EXISTS scheduled_task_cap_exemption (task_id TEXT PRIMARY KEY, exemption TEXT NOT NULL)`;
      const tag = reworkFirst ? "rework-first" : "ordinary-first";
      const older = yield* createIdleThread(`led-older-${tag}`);
      const plain = yield* createIdleThread(`led-plain-${tag}`);
      const reviewer = yield* createIdleThread(`led-reviewer-${tag}`, null, projectId, ["review"]);
      const parent = yield* createIdleThread(`led-parent-${tag}`);
      const first = yield* createIdleThread(`led-first-${tag}`, `/worktrees/led-first-${tag}`);
      const second = yield* createIdleThread(`led-second-${tag}`, `/worktrees/led-second-${tag}`);
      for (const child of [first, second]) {
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json,
            '$.lineage.parentThreadId', ${parent},
            '$.lineage.relationshipToParent', 'subagent',
            '$.lineage.rootThreadId', ${parent})
          WHERE thread_id = ${child}
        `;
      }
      yield* linkReadyPullRequest(first, 20);
      yield* TestClock.adjust("1 second");
      yield* linkReadyPullRequest(second, 21);
      yield* agentSend(older, `led-older-${tag}`, true);
      yield* TestClock.adjust("1 second");
      const [secondSend] = yield* agentSend(second, `led-second-${tag}`, true);
      yield* TestClock.adjust("1 second");
      const sendRework = agentSend(parent, `led-rework-${tag}`, true, reviewer);
      const sendOrdinary = agentSend(parent, `led-ordinary-${tag}`, true, plain);
      let rework: ReadonlyArray<{ readonly id: unknown }> = [];
      if (reworkFirst) {
        rework = yield* sendRework;
        yield* TestClock.adjust("1 second");
        yield* sendOrdinary;
      } else {
        yield* sendOrdinary;
        yield* TestClock.adjust("1 second");
        rework = yield* sendRework;
      }
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;

      assert.deepEqual(
        [
          (yield* runsOf(parent)).find((run) => run.id === rework[0]?.id)?.status,
          (yield* runsOf(older))[0]?.status,
          (yield* runsOf(second)).find((run) => run.id === secondSend?.id)?.status,
        ],
        ["starting", "starting", "queued"],
      );
    }).pipe(Effect.provide(Layer.merge(layerTest, admission)));
  },
);

it.effect(
  "a ready child's send goes next when the chat it lands through is let off the line but cannot start",
  () => {
    const admitted: Array<ThreadId> = [];
    let stalledParent: ThreadId | undefined;
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const base = yield* Orchestrator.OrchestratorV2;
      const older = yield* createIdleThread("stalled-older-send");
      const parent = yield* createIdleThread("stalled-parent");
      stalledParent = parent;
      const child = yield* createIdleThread("stalled-child", "/worktrees/stalled-child");
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json,
        '$.lineage.parentThreadId', ${parent},
        '$.lineage.relationshipToParent', 'subagent',
        '$.lineage.rootThreadId', ${parent})
      WHERE thread_id = ${child}
    `;
      yield* linkReadyPullRequest(child, 22);
      yield* agentSend(older, "stalled-older-send", true);
      yield* TestClock.adjust("1 second");
      yield* agentSend(child, "stalled-child", true);
      yield* TestClock.adjust("1 second");
      yield* agentSend(parent, "stalled-parent", true);
      const queue = yield* RepoCapWakeQueue.make.pipe(
        Effect.provideService(Orchestrator.OrchestratorV2, {
          ...base,
          dispatch: (command) => {
            if (command.type !== "run.repo-cap-admit") return base.dispatch(command);
            admitted.push(command.threadId);
            // Admitted, yet still queued behind other work, as when a worktree's setup takes it over.
            if (command.threadId === stalledParent) {
              return Effect.succeed({
                commandId: command.commandId,
                status: "accepted" as const,
                replayed: false,
                storedEvents: [],
                repoCapAdmitted: true as const,
              });
            }
            return base.dispatch(command);
          },
        }),
      );
      yield* queue.queueChanged;

      assert.deepEqual(admitted, [parent, child, older]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect(
  "a delegated child without a checkout of its own, which may work in another repository, lands its own ready change",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* createIdleThread("cross-repo-parent");
      const child = yield* createIdleThread("cross-repo-child");
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json,
        '$.lineage.parentThreadId', ${parent},
        '$.lineage.relationshipToParent', 'subagent',
        '$.lineage.rootThreadId', ${parent})
      WHERE thread_id = ${child}
    `;
      yield* linkReadyPullRequest(child, 15);
      const [landing] = yield* agentSend(parent, "cross-repo-parent", true);
      yield* TestClock.adjust("1 second");
      const [childSend] = yield* agentSend(child, "cross-repo-child", true);
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;

      assert.equal(
        (yield* runsOf(child)).find((run) => run.id === childSend?.id)?.status,
        "starting",
      );
      assert.equal((yield* runsOf(parent)).find((run) => run.id === landing?.id)?.status, "queued");
    }).pipe(Effect.provide(Layer.merge(layerTest, oneSeatAdmission()))),
);

it.effect(
  "on a ready chat, the reviewer's landing send takes the seat ahead of the chat's other sends",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE IF NOT EXISTS scheduled_task_cap_exemption (task_id TEXT PRIMARY KEY, exemption TEXT NOT NULL)`;
      const plain = yield* createIdleThread("ready-drain-plain-sender");
      const reviewer = yield* createIdleThread("ready-drain-reviewer", null, projectId, ["review"]);
      const ready = yield* createIdleThread("ready-drain-target");
      yield* linkReadyPullRequest(ready, 14);
      const [ordinary] = yield* agentSend(ready, "ready-drain-ordinary", true, plain);
      yield* TestClock.adjust("1 second");
      const [landing] = yield* agentSend(ready, "ready-drain-landing", true, reviewer);
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;

      const runs = yield* runsOf(ready);
      assert.equal(runs.find((run) => run.id === landing?.id)?.status, "starting");
      assert.equal(runs.find((run) => run.id === ordinary?.id)?.status, "queued");
    }).pipe(Effect.provide(Layer.merge(layerTest, oneSeatAdmission()))),
);

it.effect("a ready chat whose parent cannot be read still lets the line move", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const older = yield* createIdleThread("unreadable-parent-older-send");
    const parent = yield* createIdleThread("unreadable-parent");
    const child = yield* createIdleThread(
      "unreadable-parent-child",
      "/worktrees/unreadable-parent-child",
    );
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json,
        '$.lineage.parentThreadId', ${parent},
        '$.lineage.relationshipToParent', 'subagent',
        '$.lineage.rootThreadId', ${parent})
      WHERE thread_id = ${child}
    `;
    yield* linkReadyPullRequest(child, 13);
    // The unreadable chat's own send waits ahead of the healthy one.
    yield* agentSend(parent, "unreadable-parent-own-send", true);
    yield* TestClock.adjust("1 second");
    yield* agentSend(older, "unreadable-parent-older-send", true);
    yield* TestClock.adjust("1 second");
    // The ready child still lands its change ahead of the older send.
    yield* agentSend(child, "unreadable-parent-child-send", true);
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.title', 42)
      WHERE thread_id = ${parent}
    `;
    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;

    assert.deepEqual(
      [(yield* runsOf(child))[0]?.status, (yield* runsOf(older))[0]?.status],
      ["starting", "queued"],
    );
  }).pipe(Effect.provide(Layer.merge(layerTest, oneSeatAdmission()))),
);

it.effect("a ready chat still goes first when another ready chat cannot be read", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const older = yield* createIdleThread("unreadable-candidate-older-send");
    const broken = yield* createIdleThread("unreadable-candidate-broken");
    const ready = yield* createIdleThread("unreadable-candidate-ready");
    yield* linkReadyPullRequest(broken, 16);
    yield* linkReadyPullRequest(ready, 17);
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.title', 42)
      WHERE thread_id = ${broken}
    `;
    yield* agentSend(older, "unreadable-candidate-older-send", true);
    yield* TestClock.adjust("1 second");
    yield* agentSend(ready, "unreadable-candidate-ready-send", true);
    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;

    assert.deepEqual(
      [(yield* runsOf(ready))[0]?.status, (yield* runsOf(older))[0]?.status],
      ["starting", "queued"],
    );
  }).pipe(Effect.provide(Layer.merge(layerTest, oneSeatAdmission()))),
);

it.effect("a reviewer's send starts alone, not an older message waiting on the same thread", () => {
  let reviewer: ThreadId | undefined;
  const admission = RepoConcurrencyAdmission.layerTest({
    withReservation: (input, use) =>
      Effect.gen(function* () {
        const drains = reviewer !== undefined && input.senderThreadIds?.[0] === reviewer;
        const decision = {
          allowed: drains,
          activeCount: 0,
          requestedCount: 1,
          limit: 4,
          repoKey: "github.com/gigazoro/codeship",
          breakdown: [],
          ...(drains ? {} : { gateFailure: "main_red" as const }),
        };
        if (!drains) return { admitted: false as const, decision };
        return { admitted: true as const, decision, value: yield* use(decision) };
      }),
  });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE IF NOT EXISTS scheduled_task_cap_exemption (task_id TEXT PRIMARY KEY, exemption TEXT NOT NULL)`;
    const plain = yield* createIdleThread("mixed-plain-sender");
    reviewer = yield* createIdleThread("mixed-reviewer", null, projectId, ["review"]);
    const target = yield* createIdleThread("mixed-target");
    const [ordinary] = yield* agentSend(target, "mixed-ordinary", true, plain);
    yield* TestClock.adjust("1 second");
    const [rework] = yield* agentSend(target, "mixed-rework", true, reviewer);
    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;

    const runs = yield* runsOf(target);
    assert.equal(runs.find((run) => run.id === rework?.id)?.status, "starting");
    assert.isTrue(runs.find((run) => run.id === ordinary?.id)?.queueHeldByRepoCap);
  }).pipe(Effect.provide(Layer.merge(layerTest, admission)));
});

it.effect("without an admission service the queue starts every held send", () =>
  Effect.gen(function* () {
    const threadId = yield* createIdleThread("no-admission");
    const [held] = yield* agentSend(threadId, "no-admission", true);
    const queue = yield* RepoCapWakeQueue.make;
    yield* queue.queueChanged;
    assert.notEqual((yield* runsOf(threadId)).find((run) => run.id === held?.id)?.status, "queued");
  }).pipe(Effect.provide(layerTest)),
);

const restartRecovery = (replay: typeof layerReplay, drain: typeof UpdateDrain.layer) =>
  ProviderRuntimeRecoveryService.layer.pipe(
    Layer.provide(Layer.mergeAll(replay, IdAllocator.layer, ServerSettings.layerTest(), drain)),
    Layer.provide(
      Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
        offer: () => Effect.void,
        take: Effect.never,
      }),
    ),
  );

it.effect.each([
  "current",
  "superseded at admission",
  "superseded before queue release",
  "superseded at dequeue",
  "superseded at startup",
  "overtaken by Send now",
  "revived at admission",
  "revived on queue release",
  "revived after the last stale resume",
] as const)("rechecks a manual resume held for the repo cap when %s", (scenario) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = yield* createIdleThread("held-resume");
    const [original] = yield* agentSend(threadId, "source", false);
    assert.isDefined(original);
    const now = yield* DateTime.now;
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make("event:interrupted"),
          type: "run.updated",
          threadId,
          runId: original.id,
          occurredAt: now,
          payload: { ...original, status: "interrupted", startedAt: now, completedAt: now },
        },
      ],
    });
    let cut: RunId | undefined;
    if (scenario.startsWith("revived")) {
      const [next] = yield* agentSend(threadId, "restart", false);
      assert.isDefined(next);
      cut = next.id;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      yield* recovery.reconcile("startup");
      assert.equal((yield* runsOf(threadId)).find((run) => run.id === cut)?.status, "cancelled");
    }
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:held-resume"),
      threadId,
      messageId: MessageId.make("message:held-resume"),
      text: "",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "mcp",
      manualContinuationOfRunId: original.id,
      holdForRepoCap: true,
    });
    const held = (yield* runsOf(threadId)).at(-1)!;
    assert.isTrue(held.queueHeldByRepoCap);
    if (scenario.startsWith("superseded")) {
      yield* writeCompletedRun({
        threadId,
        runId: RunId.make("newer"),
        ordinal: 3,
        text: "Continue",
      });
    }
    if (scenario === "overtaken by Send now" || scenario === "superseded before queue release") {
      const [message] = yield* agentSend(threadId, "next", true);
      assert.isDefined(message);
      const sent = yield* orchestrator.dispatch(
        scenario === "overtaken by Send now"
          ? {
              type: "queued-run.start",
              threadId,
              commandId: CommandId.make("command:send-now"),
              runId: message.id,
            }
          : { type: "queue.resume", threadId, commandId: CommandId.make("command:resume-queue") },
      );
      assert.isFalse(
        sent.storedEvents.some(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.id === held.id &&
            event.payload.status === "queued" &&
            !event.payload.queueHeld,
        ),
      );
      assert.deepEqual(yield* holdsOf(threadId, [message.id]), [["starting", false, false]]);
    } else if (
      scenario === "revived on queue release" ||
      scenario === "revived after the last stale resume"
    ) {
      if (scenario === "revived after the last stale resume") {
        yield* (yield* ProjectionStore.ProjectionStoreV2).apply({
          id: EventId.make("event:older-resume"),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: { ...held, manualContinuationOfRunId: RunId.make("older-source") },
        });
      }
      yield* orchestrator.dispatch({
        type: "queue.resume",
        threadId,
        commandId: CommandId.make("command:resume-queue"),
      });
    } else if (scenario === "superseded at startup") {
      yield* orchestrator.resumeQueuedRuns;
    } else if (scenario === "superseded at dequeue") {
      // Older servers could commit a release before the newer run finished.
      yield* (yield* ProjectionStore.ProjectionStoreV2).apply({
        id: EventId.make("event:already-released"),
        type: "run.updated",
        threadId,
        occurredAt: now,
        payload: { ...held, queueHeld: false, queueHeldByRepoCap: undefined },
      });
      const [next] = yield* agentSend(threadId, "next", false);
      assert.equal(next?.status, "starting");
    } else {
      yield* orchestrator.dispatch({
        type: "run.repo-cap-admit",
        threadId,
        commandId: CommandId.make("command:admit-resume"),
        runId: held.id,
      });
    }
    if (cut !== undefined) {
      assert.equal((yield* runsOf(threadId)).find((run) => run.id === cut)?.status, "starting");
    }
    assert.deepEqual(yield* holdsOf(threadId, [held.id]), [
      [scenario === "current" ? "starting" : "cancelled", false, false],
    ]);
  }).pipe(Effect.provide(Layer.merge(layerTest, restartRecovery(layerReplay, UpdateDrain.layer)))),
);

it.effect("a person's own send starts the held one: app messages are never held back", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = yield* createIdleThread("person-first");
    const [held] = yield* agentSend(threadId, "person-first-agent", true);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:msg:person-first-user"),
      threadId,
      messageId: MessageId.make("message:person-first-user"),
      text: "Go ahead",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
      modelSelection,
    });
    const run = (yield* runsOf(threadId)).find((candidate) => candidate.id === held?.id);
    assert.equal(run?.queueHeldByRepoCap, undefined);
    assert.notEqual(run?.queueHeld, true);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "a provider failure takes over a waiting repo-cap send (delivery order differs from ordinal order: %s)",
  (reordered) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* createStartedThread(
        `provider-fail-${reordered}`,
        "/tmp/worktree-provider-fail",
      );
      const [held] = yield* agentSend(threadId, "provider-fail-r2", true);
      assert.isDefined(held);
      assert.equal(held.queueHeldByRepoCap, true);
      const waiting = [held];
      if (reordered) {
        const [front] = yield* agentSend(threadId, "provider-fail-front", true);
        assert.isDefined(front);
        waiting.push(front);
        const otherProvider = ProviderInstanceId.make("codex-other");
        for (const [run, queuePosition] of [
          [held, 2],
          [front, 1],
        ] as const) {
          yield* projections.apply({
            id: EventId.make(`event:reorder:${run.id}`),
            type: "run.updated",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: {
              ...run,
              queuePosition,
              ...(run === held
                ? {
                    providerInstanceId: otherProvider,
                    modelSelection: { ...modelSelection, instanceId: otherProvider },
                  }
                : {}),
            },
          });
        }
      }

      // A server run starts on the thread while the agent handoff waits for a repo-cap slot.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:provider-fail-r1"),
        threadId,
        messageId: MessageId.make("message:provider-fail-r1"),
        text: "Server run",
        attachments: [],
        dispatchMode: {
          type: "defer_start",
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
        createdBy: "agent",
        creationSource: "server",
        modelSelection,
      });
      const r1 = (yield* runsOf(threadId)).find(
        (run) => run.userMessageId === MessageId.make("message:provider-fail-r1"),
      )!;
      assert.equal(
        (yield* runsOf(threadId)).find((run) => run.id === held?.id)?.queueHeldByRepoCap,
        true,
      );

      yield* orchestrator.dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make("command:fail:provider-fail-r1"),
        threadId,
        runId: r1.id,
        failure: {
          class: "transport_error",
          message: "Provider connection lost.",
          code: null,
          retryable: false,
        },
      });

      const sink = yield* EventSink.EventSinkV2;
      if (!reordered) {
        yield* (yield* RepoCapWakeQueue.make).queueChanged;
      } else {
        const takeover = yield* sink.stream({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === held.id &&
              event.payload.queueHeldByRepoCap === undefined,
          ),
          Stream.runHead,
          Effect.timeoutOption("2 seconds"),
          TestClock.withLive,
        );
        assert.isTrue(
          takeover._tag === "Some",
          "the first-to-deliver provider must take over the queue",
        );
      }
      const after = (yield* runsOf(threadId)).filter((run) =>
        waiting.some(({ id }) => run.id === id),
      );
      assert.lengthOf(after, waiting.length);
      for (const run of after) {
        assert.equal(run.status, "queued");
        assert.equal(run.queueHeld, true);
        assert.isUndefined(run.queueHeldByRepoCap);
        assert.equal(run.queueHeldByFailure, r1.id);
      }
      const now = yield* DateTime.now;
      const candidates = yield* projections.getNetworkRecoveryCandidates({
        now,
        since: DateTime.subtract(now, { hours: 24 }),
      });
      assert.isTrue(
        candidates.some((candidate) => candidate.run.id === r1.id && candidate.heldQueue),
        "network recovery never takes the thread",
      );
      assert.deepEqual(yield* projections.getRepoCapHeldRuns(), []);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "AB#12051: an automatic send joins the live recovery queue (at capacity: %s)",
  (atCapacity) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const threadId = yield* createIdleThread(
        `late-recovery-${atCapacity}`,
        "/tmp/worktree-late-recovery",
      );
      const queue = yield* RepoCapWakeQueue.make;
      const failAfter = yield* sink.latestSequence({ threadId });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:late-recovery-source"),
        threadId,
        messageId: MessageId.make("message:late-recovery-source"),
        text: "Server run",
        attachments: [],
        dispatchMode: {
          type: "defer_start",
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
        createdBy: "agent",
        creationSource: "server",
        modelSelection,
      });
      const [source] = yield* runsOf(threadId);
      assert.isDefined(source);
      const [earlier] = yield* agentSend(threadId, "late-recovery-earlier", false);
      assert.isDefined(earlier);
      yield* orchestrator.dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make("command:fail:late-recovery"),
        threadId,
        runId: source.id,
        failure: {
          class: "transport_error",
          message: "getaddrinfo ENOTFOUND",
          code: null,
          retryable: false,
        },
      });
      const observeRun = (afterSequence: number, runId: RunId, expected: "held" | "starting") =>
        sink.stream({ threadId, afterSequence, eventType: "run.updated" }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === runId &&
              (expected === "held"
                ? event.payload.queueHeldByFailure === source.id
                : event.payload.status === "starting"),
          ),
          Stream.runHead,
        );
      yield* observeRun(failAfter, earlier.id, "held");
      const [late] = yield* agentSend(threadId, "late-recovery-late", atCapacity);
      assert.isDefined(late);

      yield* queue.queueChanged;
      yield* orchestrator.dispatch({
        type: "run.repo-cap-admit",
        commandId: CommandId.make("command:admit:late-recovery-stale"),
        threadId,
        runId: late.id,
      });
      const before = yield* runsOf(threadId);
      assert.equal(
        before.find((run) => run.id === late.id)?.status,
        "queued",
        "the late send started ahead of the held queue",
      );
      for (const pending of [earlier, late]) {
        assert.deepInclude(
          before.find((run) => run.id === pending.id),
          {
            status: "queued",
            queueHeld: true,
            queueHeldByFailure: source.id,
          },
        );
        assert.isUndefined(before.find((run) => run.id === pending.id)?.queueHeldByRepoCap);
      }
      assert.deepEqual(yield* projections.getRepoCapHeldRuns(), []);
      const now = yield* DateTime.now;
      const candidates = yield* projections.getNetworkRecoveryCandidates({
        now,
        since: DateTime.subtract(now, { hours: 24 }),
        threadId,
      });
      assert.deepEqual(
        candidates.map(({ run, heldQueue }) => [run.id, heldQueue]),
        [[source.id, true]],
      );

      yield* orchestrator.dispatch({
        type: "prepared-run.retry",
        commandId: CommandId.make(`network-retry-run:1:${source.id}`),
        automatic: true,
        threadId,
        runId: source.id,
      });
      yield* orchestrator.dispatch({
        type: "prepared-run.release",
        commandId: CommandId.make("command:release:late-recovery"),
        threadId,
        runId: source.id,
      });
      const afterRetry = yield* runsOf(threadId);
      assert.deepEqual(
        afterRetry.map(({ id, status }) => [id, status]),
        [
          [source.id, "starting"],
          [earlier.id, "queued"],
          [late.id, "queued"],
        ],
      );
      for (const [completed, next] of [
        [source, earlier],
        [earlier, late],
      ] as const) {
        const afterSequence = yield* sink.latestSequence({ threadId });
        const run = (yield* runsOf(threadId)).find(({ id }) => id === completed.id)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`event:complete:${run.id}`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
        });
        yield* observeRun(afterSequence, next.id, "starting");
        yield* queue.queueChanged;
        const active = (yield* runsOf(threadId)).filter(({ status }) => status === "starting");
        assert.deepEqual(
          active.map(({ id }) => id),
          [next.id],
        );
      }
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      for (const run of [earlier, late]) {
        const commandId = CommandId.make(`command:system:start-queued:${run.id}`);
        const effects = yield* outbox.listByCommandId(commandId);
        assert.lengthOf(
          effects.filter(
            ({ request }) => request.type === "provider-turn.start" && request.runId === run.id,
          ),
          1,
        );
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a free slot sets a failed worktree up again, and the send that waited for it follows",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      // worktreePath is null, so failing a worktree-preparation run leaves worktreeMissing = true.
      const threadId = yield* createStartedThread("worktree-fail", null);
      const [held] = yield* agentSend(threadId, "worktree-fail-r2", true);
      assert.equal(held?.queueHeldByRepoCap, true);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:worktree-fail-r1"),
        threadId,
        messageId: MessageId.make("message:worktree-fail-r1"),
        text: "Server run",
        attachments: [],
        dispatchMode: {
          type: "defer_start",
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
        createdBy: "agent",
        creationSource: "server",
        modelSelection,
      });
      const r1 = (yield* runsOf(threadId)).find(
        (run) => run.userMessageId === MessageId.make("message:worktree-fail-r1"),
      )!;

      yield* orchestrator.dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make("command:fail:worktree-fail-r1"),
        threadId,
        runId: r1.id,
        failure: {
          class: "validation_error",
          message: "Worktree base ref missing.",
          code: null,
          retryable: false,
        },
      });

      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;

      const after = yield* runsOf(threadId);
      const send = after.find((run) => run.id === held?.id);
      assert.equal(after.find((run) => run.id === r1.id)?.status, "preparing");
      assert.equal(send?.status, "queued");
      assert.notEqual(send?.queueHeld, true);
      assert.equal(send?.queueHeldByRepoCap, undefined);
      assert.deepEqual(yield* projections.getRepoCapHeldRuns(), []);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a newer held send on the same thread never jumps ahead of an older backed-off send",
  () => {
    const slots = { free: 10 };
    const attempts: Array<ThreadId | undefined> = [];
    const admittedRunIds: Array<string> = [];
    let blockFirstRun = true;
    return Effect.gen(function* () {
      const baseOrchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* createIdleThread("same-thread-fifo");
      const [first] = yield* agentSend(threadId, "fifo-1", true);
      const [second] = yield* agentSend(threadId, "fifo-2", true);
      const queue = yield* RepoCapWakeQueue.make.pipe(
        Effect.provideService(Orchestrator.OrchestratorV2, {
          ...baseOrchestrator,
          dispatch: (command) => {
            if (command.type === "run.repo-cap-admit") {
              admittedRunIds.push(command.runId);
              if (blockFirstRun) {
                blockFirstRun = false;
                // Simulate a 0-event no-op admit (e.g. usage limit or mode ceiling) so R1 enters backoff.
                return Effect.succeed({
                  commandId: command.commandId,
                  status: "accepted" as const,
                  replayed: false,
                  storedEvents: [],
                });
              }
            }
            return baseOrchestrator.dispatch(command);
          },
        }),
      );

      // Sweep 1: R1 fails to lift and enters backoff; R2 on the same thread must NOT be probed or admitted.
      yield* queue.queueChanged;
      assert.deepEqual(admittedRunIds, [first!.id]);
      assert.deepEqual(attempts, [threadId]);

      // Sweep 2 (R1 is still in backoff, and the block has since cleared): R2 must still wait behind R1.
      yield* queue.queueChanged;
      assert.deepEqual(admittedRunIds, [first!.id]);
      assert.deepEqual(attempts, [threadId]);
      assert.equal((yield* runsOf(threadId)).find((r) => r.id === first?.id)?.status, "queued");
      assert.equal((yield* runsOf(threadId)).find((r) => r.id === second?.id)?.status, "queued");
    }).pipe(Effect.provide(Layer.merge(layerTest, layerAdmission(slots, attempts))));
  },
);

it.effect("replaying a 0-event run.repo-cap-admit receipt does not start a stopped run", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = yield* createIdleThread("replay-noop");
    const [held] = yield* agentSend(threadId, "replay-noop", true);
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("command:stop:replay-noop"),
      threadId,
    });
    const cmd = {
      type: "run.repo-cap-admit" as const,
      commandId: CommandId.make("command:repo-cap-admit:replay-noop-same-id"),
      threadId,
      runId: held!.id,
    };
    const firstResult = yield* orchestrator.dispatch(cmd);
    assert.deepEqual(firstResult.storedEvents, []);
    // Re-dispatching the exact same commandId replays the 0-event receipt.
    const replayedResult = yield* orchestrator.dispatch(cmd);
    assert.equal(replayedResult.replayed, true);
    assert.deepEqual(replayedResult.storedEvents, []);
    const run = (yield* runsOf(threadId)).find((candidate) => candidate.id === held?.id);
    assert.equal(run?.status, "queued");
    assert.equal(run?.queueHeld, true);
    assert.equal(run?.queueHeldByRepoCap, undefined);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "the queue skips a thread that already has an active run and stops mid-sweep if UpdateDrain starts",
  () => {
    const slots = { free: 4 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const drain = yield* UpdateDrain.UpdateDrain;
      const busyThread = yield* createStartedThread("busy-skip");
      yield* agentSend(busyThread, "busy-held", true);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:busy-active"),
        threadId: busyThread,
        messageId: MessageId.make("message:busy-active"),
        text: "Active server run",
        attachments: [],
        dispatchMode: {
          type: "defer_start",
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
        createdBy: "agent",
        creationSource: "server",
        modelSelection,
      });

      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      assert.deepEqual(attempts, []);
      assert.isTrue(yield* queue.isWaiting);

      // Now verify mid-loop UpdateDrain halts probing of later threads.
      const threadA = yield* createIdleThread("drain-a");
      const threadB = yield* createIdleThread("drain-b");
      yield* agentSend(threadA, "drain-a", true);
      yield* agentSend(threadB, "drain-b", true);
      const drainAttempts: Array<ThreadId | undefined> = [];
      const drainQueue = yield* RepoCapWakeQueue.make.pipe(
        Effect.provideService(
          RepoConcurrencyAdmission.RepoConcurrencyAdmission,
          RepoConcurrencyAdmission.RepoConcurrencyAdmission.of({
            check: () => Effect.die("unused"),
            checkDisk: () => Effect.die("unused"),
            repositoryOf: (input) => Effect.succeed(input.projectId),
            withReservation: (input, use) =>
              Effect.gen(function* () {
                drainAttempts.push(input.wakeThreadId);
                yield* SubscriptionRef.update(drain, (state) => ({
                  ...state,
                  holders: state.holders + 1,
                }));
                const decision = {
                  allowed: true,
                  activeCount: 1,
                  requestedCount: 1,
                  limit: 4,
                  repoKey: "github.com/gigazoro/codeship",
                  breakdown: [],
                };
                return { admitted: true as const, decision, value: yield* use(decision) };
              }),
          }),
        ),
      );
      yield* drainQueue.queueChanged;
      assert.deepEqual(drainAttempts, [threadA]);
    }).pipe(Effect.provide(Layer.merge(layerTest, layerAdmission(slots, attempts))));
  },
);

it.effect(
  "a fresh repo-cap held send to an idle thread whose earlier run failed still starts when a slot frees",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* createIdleThread("fresh-after-old-fail");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:old-fail-r1"),
        threadId,
        messageId: MessageId.make("message:old-fail-r1"),
        text: "Earlier run",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "agent",
        creationSource: "server",
        modelSelection,
      });
      const r1 = (yield* runsOf(threadId))[0]!;
      yield* orchestrator.dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make("command:fail:old-fail-r1"),
        threadId,
        runId: r1.id,
        failure: {
          class: "transport_error",
          message: "Earlier provider failure.",
          code: null,
          retryable: false,
        },
      });
      // Advance the clock past the failure without waiting for handleRunUpdate first:
      // a fresh post-failure send arriving before settlement must not be hijacked into a failure hold.
      yield* TestClock.adjust("1 millis");
      const [fresh] = yield* agentSend(threadId, "fresh-after-fail", true);
      // Now let handleRunUpdate settle the earlier failure while the fresh send is already queued.
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      const beforeSweep = (yield* runsOf(threadId)).find((run) => run.id === fresh?.id);
      assert.equal(beforeSweep?.queueHeldByRepoCap, true);

      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;

      const after = (yield* runsOf(threadId)).find((run) => run.id === fresh?.id);
      assert.equal(after?.queueHeldByRepoCap, undefined);
      assert.equal(after?.queueHeld, false);
      assert.notEqual(after?.status, "queued");
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a second failure after an in-place prepared-run.retry still takes over a repo-cap send even if admit beats settlement",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* createIdleThread("retry-second-fail", "/tmp/worktree-retry-fail");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:retry-r1"),
        threadId,
        messageId: MessageId.make("message:retry-r1"),
        text: "Prepared run to retry",
        attachments: [],
        dispatchMode: {
          type: "defer_start",
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
        createdBy: "agent",
        creationSource: "server",
        modelSelection,
      });
      const r1 = (yield* runsOf(threadId))[0]!;

      // Failure #1 settles while no repo-cap hold exists, populating lastSettledFailureRunByThread.
      yield* orchestrator.dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make("command:fail-1:retry-r1"),
        threadId,
        runId: r1.id,
        failure: {
          class: "transport_error",
          message: "First failure.",
          code: null,
          retryable: true,
        },
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      // Queue a repo-cap held send while idle, then retry r1 in place (same run id) and fail it again.
      yield* TestClock.adjust("1 seconds");
      const [held] = yield* agentSend(threadId, "retry-held", true);
      assert.equal(held?.queueHeldByRepoCap, true);

      yield* orchestrator.dispatch({
        type: "prepared-run.retry",
        commandId: CommandId.make("command:retry:retry-r1"),
        threadId,
        runId: r1.id,
      });
      yield* TestClock.adjust("1 seconds");
      yield* orchestrator.dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make("command:fail-2:retry-r1"),
        threadId,
        runId: r1.id,
        failure: {
          class: "transport_error",
          message: "Second failure after retry.",
          code: null,
          retryable: false,
        },
      });

      // Dispatch run.repo-cap-admit immediately (beating handleRunUpdate) and replay the same receipt.
      const admitCmd = {
        type: "run.repo-cap-admit" as const,
        commandId: CommandId.make("command:repo-cap-admit:retry-second-fail"),
        threadId,
        runId: held!.id,
      };
      yield* orchestrator.dispatch(admitCmd);
      const replayed = yield* orchestrator.dispatch(admitCmd);
      assert.equal(replayed.replayed, true);

      const after = (yield* runsOf(threadId)).find((run) => run.id === held?.id);
      assert.equal(after?.status, "queued");
      assert.equal(after?.queueHeld, true);
      assert.equal(after?.queueHeldByRepoCap, undefined);
      assert.deepEqual(yield* projections.getRepoCapHeldRuns(), []);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "settlement takes over a waiting repo-cap send on provider failure even before the queue sweeps",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* createStartedThread("settle-only-fail", "/tmp/worktree-settle-only");
      const [held] = yield* agentSend(threadId, "settle-only-held", true);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:settle-only-r1"),
        threadId,
        messageId: MessageId.make("message:settle-only-r1"),
        text: "Server run",
        attachments: [],
        dispatchMode: {
          type: "defer_start",
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
        createdBy: "agent",
        creationSource: "server",
        modelSelection,
      });
      const r1 = (yield* runsOf(threadId)).find(
        (run) => run.userMessageId === MessageId.make("message:settle-only-r1"),
      )!;
      yield* orchestrator.dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make("command:fail:settle-only-r1"),
        threadId,
        runId: r1.id,
        failure: {
          class: "transport_error",
          message: "Provider connection lost.",
          code: null,
          retryable: false,
        },
      });
      // Allow handleRunUpdate to settle without running RepoCapWakeQueue at all.
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const after = (yield* runsOf(threadId)).find((run) => run.id === held?.id);
      assert.equal(after?.status, "queued");
      assert.equal(after?.queueHeld, true);
      assert.equal(after?.queueHeldByRepoCap, undefined);
      assert.deepEqual(yield* projections.getRepoCapHeldRuns(), []);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "getRepoCapHeldRuns breaks same-millisecond ties by numeric ordinal rather than lexicographic run_id",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* createIdleThread("numeric-ordinal-tiebreak");
      for (let i = 1; i <= 10; i++) {
        yield* agentSend(threadId, `tiebreak-${i}`, true);
      }
      const line = yield* projections.getRepoCapHeldRuns();
      assert.deepEqual(
        line.map((run) => run.ordinal),
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a fresh repo-cap send arriving immediately after a provider failure (before settlement) is not hijacked into a failure hold",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* createIdleThread("fresh-race-before-settle");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:race-fail-r1"),
        threadId,
        messageId: MessageId.make("message:race-fail-r1"),
        text: "Earlier run",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "agent",
        creationSource: "server",
        modelSelection,
      });
      const r1 = (yield* runsOf(threadId))[0]!;
      yield* orchestrator.dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make("command:fail:race-fail-r1"),
        threadId,
        runId: r1.id,
        failure: {
          class: "transport_error",
          message: "Earlier provider failure.",
          code: null,
          retryable: false,
        },
      });
      // Immediately send a fresh repo-cap message with NO yield so handleRunUpdate settles afterward.
      const [fresh] = yield* agentSend(threadId, "fresh-before-settle", true);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const beforeSweep = (yield* runsOf(threadId)).find((run) => run.id === fresh?.id);
      assert.equal(beforeSweep?.queueHeldByRepoCap, true);

      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;

      const after = (yield* runsOf(threadId)).find((run) => run.id === fresh?.id);
      assert.equal(after?.queueHeldByRepoCap, undefined);
      assert.equal(after?.queueHeld, false);
      assert.notEqual(after?.status, "queued");
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a stale failure update arriving after prepared-run.retry does not poison a second failure takeover",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* createStartedThread(
        "stale-retry-poison",
        "/tmp/worktree-stale-retry",
      );
      const [held] = yield* agentSend(threadId, "stale-retry-held", true);
      assert.equal(held?.queueHeldByRepoCap, true);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:stale-retry-r1"),
        threadId,
        messageId: MessageId.make("message:stale-retry-r1"),
        text: "Prepared run to retry",
        attachments: [],
        dispatchMode: {
          type: "defer_start",
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
        createdBy: "agent",
        creationSource: "server",
        modelSelection,
      });
      const r1 = (yield* runsOf(threadId)).find(
        (run) => run.userMessageId === MessageId.make("message:stale-retry-r1"),
      )!;

      // Fail #1 (validation_error) and retry immediately so stale fail-1 settles while r1 is preparing.
      yield* orchestrator.dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make("command:fail-1:stale-retry-r1"),
        threadId,
        runId: r1.id,
        failure: {
          class: "validation_error",
          message: "Transient validation failure.",
          code: null,
          retryable: true,
        },
      });
      yield* orchestrator.dispatch({
        type: "prepared-run.retry",
        commandId: CommandId.make("command:retry:stale-retry-r1"),
        threadId,
        runId: r1.id,
      });
      // Drain the stale fail-1 event while r1 is preparing.
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      yield* TestClock.adjust("1 seconds");
      yield* orchestrator.dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make("command:fail-2:stale-retry-r1"),
        threadId,
        runId: r1.id,
        failure: {
          class: "transport_error",
          message: "Second failure after stale fail-1.",
          code: null,
          retryable: false,
        },
      });

      yield* orchestrator.dispatch({
        type: "run.repo-cap-admit",
        commandId: CommandId.make("command:repo-cap-admit:stale-retry-poison"),
        threadId,
        runId: held!.id,
      });

      const after = (yield* runsOf(threadId)).find((run) => run.id === held?.id);
      assert.equal(after?.status, "queued");
      assert.equal(after?.queueHeld, true);
      assert.equal(after?.queueHeldByRepoCap, undefined);
      assert.deepEqual(yield* projections.getRepoCapHeldRuns(), []);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a stale worktree-missing failure update arriving mid-retry does not strip queueHeldByRepoCap",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* createStartedThread("stale-retry-worktree", null);
      const [held] = yield* agentSend(threadId, "stale-wt-held", true);
      assert.equal(held?.queueHeldByRepoCap, true);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:stale-wt-r1"),
        threadId,
        messageId: MessageId.make("message:stale-wt-r1"),
        text: "Worktree setup run",
        attachments: [],
        dispatchMode: {
          type: "defer_start",
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
        createdBy: "agent",
        creationSource: "server",
        modelSelection,
      });
      const r1 = (yield* runsOf(threadId)).find(
        (run) => run.userMessageId === MessageId.make("message:stale-wt-r1"),
      )!;

      // Fail without yielding, then retry immediately so handleRunUpdate(fail-1) runs while preparing.
      yield* orchestrator.dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make("command:fail-1:stale-wt-r1"),
        threadId,
        runId: r1.id,
        failure: {
          class: "transport_error",
          message: "Worktree setup failed.",
          code: null,
          retryable: true,
        },
      });
      yield* orchestrator.dispatch({
        type: "prepared-run.retry",
        commandId: CommandId.make("command:retry:stale-wt-r1"),
        threadId,
        runId: r1.id,
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const after = (yield* runsOf(threadId)).find((run) => run.id === held?.id);
      assert.equal(after?.status, "queued");
      assert.equal(after?.queueHeld, true);
      assert.equal(after?.queueHeldByRepoCap, true);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "an UpdateDrain starting between run.repo-cap-admit and startNextQueuedRun keeps queueHeldByRepoCap intact",
  () => {
    let armed = false;
    let targetThreadId: ThreadId | null = null;
    let fullReads = 0;
    let triggerDrain: (() => Effect.Effect<void>) | null = null;
    const dbLayer = SqlitePersistence.layerMemory;
    const wrappedReplay = ProviderReplayHarness.layerWithRegistry(
      { name: "repo-cap-drain-race" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: dbLayer,
        runEffectWorker: false,
        wrapProjectionStore: (store) => ({
          ...store,
          getThreadRecords: (threadId, tables, filter) =>
            store.getThreadRecords(threadId, tables, filter).pipe(
              Effect.tap(() => {
                if (
                  armed &&
                  threadId === targetThreadId &&
                  (tables as ReadonlyArray<string>).includes("messages")
                ) {
                  fullReads += 1;
                  // Read #1 is dispatchRunRepoCapAdmit; read #2 is startNextQueuedRunOnce right before tryAdmitStartRef.
                  if (fullReads === 2 && triggerDrain !== null) {
                    return triggerDrain();
                  }
                }
                return Effect.void;
              }),
            ),
        }),
      },
    );
    const raceLayer = Layer.mergeAll(dbLayer, wrappedReplay).pipe(
      Layer.provideMerge(UpdateDrain.layer),
    );
    const slots = { free: 1 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const drain = yield* UpdateDrain.UpdateDrain;
      const threadId = yield* createIdleThread("drain-mid-admit");
      const [held] = yield* agentSend(threadId, "drain-mid-admit", true);
      assert.equal(held?.queueHeldByRepoCap, true);

      targetThreadId = threadId;
      triggerDrain = () =>
        SubscriptionRef.update(drain, (state) => ({
          ...state,
          holders: state.holders + 1,
        }));
      armed = true;

      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      armed = false;
      assert.equal(fullReads, 2);

      const afterRace = (yield* runsOf(threadId)).find((run) => run.id === held?.id);
      assert.equal(afterRace?.status, "queued");
      assert.equal(afterRace?.queueHeld, true);
      assert.equal(afterRace?.queueHeldByRepoCap, true);
      assert.equal(afterRace?.queueHeldByUpdateDrain, undefined);
      assert.deepEqual(
        (yield* projections.getRepoCapHeldRuns()).map((run) => run.id),
        [held!.id],
      );
      assert.isTrue(yield* queue.isWaiting);

      // Ending UpdateDrain while the repository is still full must NOT start the run;
      // once a slot opens, the queue starts it immediately (not delayed by blockedUntilMs).
      yield* SubscriptionRef.update(drain, (state) => ({
        ...state,
        holders: Math.max(0, state.holders - 1),
      }));
      slots.free = 0;
      yield* queue.queueChanged;
      const stillHeld = (yield* runsOf(threadId)).find((run) => run.id === held?.id);
      assert.equal(stillHeld?.status, "queued");
      assert.equal(stillHeld?.queueHeldByRepoCap, true);

      slots.free = 1;
      yield* queue.queueChanged;
      const started = (yield* runsOf(threadId)).find((run) => run.id === held?.id);
      assert.notEqual(started?.status, "queued");
      assert.equal(started?.queueHeldByRepoCap, undefined);
    }).pipe(Effect.provide(Layer.merge(raceLayer, layerAdmission(slots, attempts))));
  },
);

it.effect(
  "a full repository with 500 held runs does not starve an unrelated open repository past row 500",
  () => {
    const fullProject = ProjectId.make("project:full-500");
    const openProject = ProjectId.make("project:open-501");
    const attempts: Array<ProjectId> = [];
    const perRepoAdmission = RepoConcurrencyAdmission.layerTest({
      withReservation: (input, use) =>
        Effect.gen(function* () {
          attempts.push(input.projectId);
          const allowed = input.projectId === openProject;
          const decision = {
            allowed,
            activeCount: allowed ? 0 : 4,
            requestedCount: 1,
            limit: 4,
            repoKey: String(input.projectId),
            breakdown: [],
          };
          if (!allowed) return { admitted: false as const, decision };
          return { admitted: true as const, decision, value: yield* use(decision) };
        }),
    });
    return Effect.gen(function* () {
      const fullThread = yield* createIdleThread("full-repo-thread", null, fullProject);
      const openThread = yield* createIdleThread("open-repo-thread", null, openProject);
      for (let i = 0; i < 500; i += 1) {
        yield* agentSend(fullThread, `full-${i}`, true);
      }
      yield* TestClock.adjust("1 millis");
      const [openRun] = yield* agentSend(openThread, "open-501", true);
      assert.equal(openRun?.queueHeldByRepoCap, true);

      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const firstPage = yield* projections.getRepoCapHeldRuns({ limit: 500 });
      assert.equal(firstPage.length, 500);
      const lastOfFirst = firstPage.at(-1)!;
      const secondPage = yield* projections.getRepoCapHeldRuns({
        limit: 500,
        after: {
          requestedAt: lastOfFirst.requestedAt,
          ordinal: lastOfFirst.ordinal,
          runId: lastOfFirst.id,
        },
      });
      assert.deepEqual(
        secondPage.map((run) => run.id),
        [openRun!.id],
      );

      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;

      const openAfter = (yield* runsOf(openThread)).find((run) => run.id === openRun?.id);
      assert.notEqual(openAfter?.status, "queued");
      assert.equal(openAfter?.queueHeldByRepoCap, undefined);
      assert.deepEqual(attempts, [fullProject, openProject]);
    }).pipe(Effect.provide(Layer.merge(layerTest, perRepoAdmission)));
  },
);

it.effect(
  "an idle thread with a pending merge-back waits held at a full cap and consumes the transfer once on admission",
  () => {
    const slots = { free: 1 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parentId = yield* createIdleThread("merge-back-cap-parent");
      const parentRunId = RunId.make("run:merge-back-cap-parent-1");
      yield* writeCompletedRun({
        threadId: parentId,
        runId: parentRunId,
        ordinal: 1,
        text: "Parent turn",
      });
      const forkId = ThreadId.make("thread:merge-back-cap-fork");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("command:fork:merge-back-cap"),
        sourceThreadId: parentId,
        targetThreadId: forkId,
        sourcePoint: { type: "run", runId: parentRunId },
        sideChat: true,
        createdBy: "user",
        creationSource: "web",
      });
      const forkRunId = RunId.make("run:merge-back-cap-fork-1");
      yield* writeCompletedRun({
        threadId: forkId,
        runId: forkRunId,
        ordinal: 1,
        text: "Fork work to merge back",
      });
      yield* orchestrator.dispatch({
        type: "thread.merge_back",
        commandId: CommandId.make("command:merge-back:merge-back-cap"),
        sourceThreadId: forkId,
        targetThreadId: parentId,
        sourcePoint: { type: "run", runId: forkRunId },
        createdBy: "user",
        creationSource: "web",
      });

      // While the repository is full, the send must wait held and preserve the pending transfer.
      const [first] = yield* agentSend(parentId, "merge-back-held-1", true);
      assert.equal(first?.status, "queued");
      assert.equal(first?.queueHeld, true);
      assert.equal(first?.queueHeldByRepoCap, true);
      const beforeProjection = yield* orchestrator.getThreadProjection(parentId);
      const pendingBefore = beforeProjection.contextTransfers.filter(
        (t) => t.type === "merge_back",
      );
      assert.equal(pendingBefore.length, 1);
      assert.equal(pendingBefore[0]?.status, "pending");

      // A second send joins behind the first while still preserving the pending transfer.
      yield* TestClock.adjust("1 millis");
      const [second] = yield* agentSend(parentId, "merge-back-held-2", false);
      assert.equal(second?.status, "queued");
      assert.equal(second?.queueHeldByRepoCap, true);

      // Once a slot opens, the first run starts and consumes the merge-back transfer exactly once.
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      const afterProjection = yield* orchestrator.getThreadProjection(parentId);
      const started = afterProjection.runs.find((run) => run.id === first?.id);
      assert.notEqual(started?.status, "queued");
      assert.equal(started?.queueHeldByRepoCap, undefined);
      assert.isNotNull(started?.contextHandoffId);
      const afterTransfers = afterProjection.contextTransfers.filter(
        (t) => t.type === "merge_back",
      );
      assert.equal(afterTransfers.length, 1);
      assert.equal(afterTransfers[0]?.status, "consumed");
      assert.equal(afterTransfers[0]?.targetRunId, first?.id);
      assert.equal(afterTransfers[0]?.resolution?.strategy, "fork_delta_context");
      const handoffItems = afterProjection.turnItems.filter((item) => item.type === "handoff");
      assert.equal(handoffItems.length, 1);
      assert.equal(handoffItems[0]?.runId, first?.id);
      // The second run remains queued until the first finishes.
      const secondAfter = afterProjection.runs.find((run) => run.id === second?.id);
      assert.equal(secondAfter?.status, "queued");
      assert.equal(secondAfter?.queueHeldByRepoCap, true);
    }).pipe(Effect.provide(Layer.merge(layerTest, layerAdmission(slots, attempts))));
  },
);

it.effect(
  "an UpdateDrain that ends between tryAdmitStartRef refusal and admit re-read does not trigger backoff",
  () => {
    let armed = false;
    let drainTriggered = false;
    let drainReleased = false;
    let targetThreadId: ThreadId | null = null;
    let fullReads = 0;
    let startDrain: (() => Effect.Effect<void>) | null = null;
    let endDrain: (() => Effect.Effect<void>) | null = null;
    const dbLayer = SqlitePersistence.layerMemory;
    const wrappedReplay = ProviderReplayHarness.layerWithRegistry(
      { name: "repo-cap-drain-release-race" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: dbLayer,
        runEffectWorker: false,
        wrapProjectionStore: (store) => ({
          ...store,
          getThreadRecords: (threadId, tables, filter) =>
            store.getThreadRecords(threadId, tables, filter).pipe(
              Effect.tap(() => {
                if (!armed || threadId !== targetThreadId) return Effect.void;
                if ((tables as ReadonlyArray<string>).includes("messages")) {
                  fullReads += 1;
                  // Read #2 is startNextQueuedRunOnce right before tryAdmitStartRef.
                  if (fullReads === 2 && startDrain !== null) {
                    drainTriggered = true;
                    return startDrain();
                  }
                } else if (
                  drainTriggered &&
                  !drainReleased &&
                  tables.length === 1 &&
                  tables[0] === "runs" &&
                  endDrain !== null
                ) {
                  // Fires on RepoCapWakeQueue.admit's post-dispatch threadRuns read, before isDraining().
                  drainReleased = true;
                  return endDrain();
                }
                return Effect.void;
              }),
            ),
        }),
      },
    );
    const raceLayer = Layer.mergeAll(dbLayer, wrappedReplay).pipe(
      Layer.provideMerge(UpdateDrain.layer),
    );
    const slots = { free: 1 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const drain = yield* UpdateDrain.UpdateDrain;
      const threadId = yield* createIdleThread("drain-release-race");
      const [held] = yield* agentSend(threadId, "drain-release-race", true);
      assert.equal(held?.queueHeldByRepoCap, true);

      targetThreadId = threadId;
      startDrain = () =>
        SubscriptionRef.update(drain, (state) => ({ ...state, holders: state.holders + 1 }));
      endDrain = () =>
        SubscriptionRef.update(drain, (state) => ({
          ...state,
          holders: Math.max(0, state.holders - 1),
        }));
      armed = true;

      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      armed = false;
      assert.equal(drainTriggered, true);
      assert.equal(drainReleased, true);

      assert.equal(attempts.length, 1);
      const afterFirstSweep = (yield* runsOf(threadId)).find((run) => run.id === held?.id);
      assert.equal(afterFirstSweep?.status, "queued");
      assert.equal(afterFirstSweep?.queueHeldByRepoCap, true);

      // Restore the mock reservation slot and sweep immediately without advancing the clock:
      // no 5-minute backoff was recorded, so the drain-end sweep must start the run immediately.
      slots.free = 1;
      yield* queue.queueChanged;
      assert.equal(attempts.length, 2);
      const afterSecondSweep = (yield* runsOf(threadId)).find((run) => run.id === held?.id);
      assert.notEqual(afterSecondSweep?.status, "queued");
      assert.equal(afterSecondSweep?.queueHeldByRepoCap, undefined);
    }).pipe(Effect.provide(Layer.merge(raceLayer, layerAdmission(slots, attempts))));
  },
);

it.effect(
  "an automatic send during UpdateDrain with a pending merge-back waits queued and consumes the transfer once when drain ends",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const drain = yield* UpdateDrain.UpdateDrain;
      const sink = yield* EventSink.EventSinkV2;
      const parentId = yield* createIdleThread("merge-back-drain-parent");
      const parentRunId = RunId.make("run:merge-back-drain-parent-1");
      yield* writeCompletedRun({
        threadId: parentId,
        runId: parentRunId,
        ordinal: 1,
        text: "Parent work before fork",
      });
      const forkId = ThreadId.make("thread:merge-back-drain-fork");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("command:fork:merge-back-drain"),
        sourceThreadId: parentId,
        targetThreadId: forkId,
        sourcePoint: { type: "run", runId: parentRunId },
        sideChat: true,
        createdBy: "user",
        creationSource: "web",
      });
      const forkRunId = RunId.make("run:merge-back-drain-fork-1");
      yield* writeCompletedRun({
        threadId: forkId,
        runId: forkRunId,
        ordinal: 1,
        text: "Fork work to merge back after drain",
      });
      yield* orchestrator.dispatch({
        type: "thread.merge_back",
        commandId: CommandId.make("command:merge-back:merge-back-drain"),
        sourceThreadId: forkId,
        targetThreadId: parentId,
        sourcePoint: { type: "run", runId: forkRunId },
        createdBy: "user",
        creationSource: "web",
      });

      // Enter an automatic update drain while capacity is available.
      yield* SubscriptionRef.update(drain, (state) => ({ ...state, holders: state.holders + 1 }));
      const [queued] = yield* agentSend(parentId, "merge-back-during-drain", false);
      assert.equal(queued?.status, "queued");
      assert.equal(queued?.queueHeldByUpdateDrain, true);
      const duringDrain = yield* orchestrator.getThreadProjection(parentId);
      const transfersDuringDrain = duringDrain.contextTransfers.filter(
        (t) => t.type === "merge_back",
      );
      assert.equal(transfersDuringDrain.length, 1);
      assert.equal(transfersDuringDrain[0]?.status, "pending");

      const afterSequence = yield* sink.latestSequence();
      const promoted = yield* Effect.forkChild(
        sink.stream({ afterSequence }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.threadId === parentId &&
              stored.event.runId === queued?.id &&
              stored.event.payload.status === "starting",
          ),
          Stream.runHead,
        ),
        { startImmediately: true },
      );
      yield* SubscriptionRef.update(drain, (state) => ({
        ...state,
        holders: Math.max(0, state.holders - 1),
      }));
      yield* Fiber.join(promoted);

      const afterDrain = yield* orchestrator.getThreadProjection(parentId);
      const started = afterDrain.runs.find((run) => run.id === queued?.id);
      assert.equal(started?.status, "starting");
      assert.equal(started?.queueHeldByUpdateDrain, undefined);
      assert.isNotNull(started?.contextHandoffId);
      const transfersAfterDrain = afterDrain.contextTransfers.filter(
        (t) => t.type === "merge_back",
      );
      assert.equal(transfersAfterDrain.length, 1);
      assert.equal(transfersAfterDrain[0]?.status, "consumed");
      assert.equal(transfersAfterDrain[0]?.targetRunId, queued?.id);
      assert.equal(transfersAfterDrain[0]?.resolution?.strategy, "fork_delta_context");
      const handoffItems = afterDrain.turnItems.filter((item) => item.type === "handoff");
      assert.equal(handoffItems.length, 1);
      assert.equal(handoffItems[0]?.runId, queued?.id);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "an auto send whose target becomes idle after the first read re-enters admission and waits held at a full cap",
  () => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const admission = yield* Effect.serviceOption(
        RepoConcurrencyAdmission.RepoConcurrencyAdmission,
      );
      const senderId = yield* createIdleThread("active-to-idle-sender");
      const targetId = yield* createIdleThread("active-to-idle-target");

      // Start an active turn on the target so the first read sees it active.
      const [activeRun] = yield* agentSend(targetId, "initial-active-turn", false);
      assert.notEqual(activeRun?.status, "queued");
      const firstRead = yield* orchestrator.getThreadProjection(targetId);
      assert.equal(
        RepoConcurrencyAdmission.wakesIdleImplementationThread({
          target: firstRead,
          senderThreadId: senderId,
          linkedCaller: false,
          mode: "auto",
        }),
        false,
      );

      // Before ThreadManagementService reads the target, its turn finishes and the cap is full.
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("command:interrupt:active-to-idle-target"),
        threadId: targetId,
        runId: activeRun!.id,
      });
      const idleAfterInterrupt = yield* orchestrator.getThreadProjection(targetId);
      assert.equal(
        idleAfterInterrupt.runs.some(
          (run) => run.status === "starting" || run.status === "running",
        ),
        false,
      );

      const wakeInput = {
        target: firstRead,
        senderThreadId: senderId,
        linkedCaller: false,
        mode: "auto" as const,
      };
      const commandId = CommandId.make("command:send:active-to-idle-race");
      const messageId = MessageId.make("message:send:active-to-idle-race");
      const sent = yield* RepoConcurrencyAdmission.withRepoSlotOrHold({
        admission,
        wakesIdleThread: RepoConcurrencyAdmission.wakesIdleImplementationThread(wakeInput),
        retryAdmissionIfBecameIdle: RepoConcurrencyAdmission.mayWakeImplementationThread(wakeInput),
        projectId,
        wakeThreadId: targetId,
        use: (holdForRepoCap, options) =>
          threadManagement.sendToThread({
            projectId,
            commandId,
            threadId: targetId,
            senderThreadId: senderId,
            messageId,
            text: "handoff after active turn finished",
            attachments: [],
            mode: "auto",
            ...(holdForRepoCap ? { holdForRepoCap: true } : {}),
            ...(options?.requireActive === true ? { requireActiveRunForRepoCap: true } : {}),
            createdBy: "agent",
            creationSource: "mcp",
          }),
        isAdmissionRequiredError: (error) =>
          error._tag === "OrchestratorRepoCapAdmissionRequiredError",
      });

      assert.equal(attempts.length, 1);
      assert.equal(sent.queued, true);
      assert.equal(sent.value.run.status, "queued");
      assert.equal(sent.value.run.queueHeldByRepoCap, true);

      // Also verify the second TOCTOU window (active turn finishes after ThreadManagementService
      // chose steer_active + auto, right before Orchestrator acquires the thread lock): Orchestrator
      // refuses without writing a receipt, allowing an immediate same-commandId retry through admission.
      const target2Id = yield* createIdleThread("active-to-idle-orchestrator-target");
      const [activeRun2] = yield* agentSend(target2Id, "initial-active-turn-2", false);
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("command:interrupt:active-to-idle-target-2"),
        threadId: target2Id,
        runId: activeRun2!.id,
      });
      const lockRaceCommandId = CommandId.make("command:send:active-to-idle-lock-race");
      const lockRaceMessageId = MessageId.make("message:send:active-to-idle-lock-race");
      const lockRaceSent = yield* RepoConcurrencyAdmission.withRepoSlotOrHold({
        admission,
        wakesIdleThread: false,
        retryAdmissionIfBecameIdle: true,
        projectId,
        wakeThreadId: target2Id,
        use: (holdForRepoCap, options) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: lockRaceCommandId,
            threadId: target2Id,
            messageId: lockRaceMessageId,
            text: "handoff raced into orchestrator lock",
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: activeRun2!.id },
            deliveryIntent: "auto",
            ...(holdForRepoCap ? { holdForRepoCap: true } : {}),
            ...(options?.requireActive === true ? { requireActiveRunForRepoCap: true } : {}),
            createdBy: "agent",
            creationSource: "mcp",
            modelSelection,
          }),
        isAdmissionRequiredError: (error) =>
          error._tag === "OrchestratorRepoCapAdmissionRequiredError",
      });
      assert.equal(attempts.length, 2);
      assert.equal(lockRaceSent.queued, true);
      const target2After = yield* orchestrator.getThreadProjection(target2Id);
      const lockRaceRun = target2After.runs.find((run) => run.userMessageId === lockRaceMessageId);
      assert.equal(lockRaceRun?.status, "queued");
      assert.equal(lockRaceRun?.queueHeldByRepoCap, true);
    }).pipe(
      Effect.provide(
        Layer.merge(
          ThreadManagementService.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                layerTest,
                CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase)),
                ServerSettings.layerTest(),
              ),
            ),
          ),
          layerAdmission(slots, attempts),
        ),
      ),
    );
  },
);

/** The orchestrator, its own database and the recovery a server runs when it starts. */
const layerWithRestart = (
  name: string,
  slots: { free: number },
  attempts: Array<ThreadId | undefined>,
  options?: {
    readonly adapter?: ProviderAdapter.ProviderAdapterV2["Service"];
    readonly managedPolicy?: ManagedPolicyDocument;
    readonly admissionLayer?: Layer.Layer<RepoConcurrencyAdmission.RepoConcurrencyAdmission>;
    readonly continueThreadsAfterServerUpdate?: boolean;
  },
) => {
  const layerDrain = UpdateDrain.layer;
  const layerDb = SqlitePersistence.layerMemory;
  const layerRep = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([options?.adapter ?? adapter]),
    {
      databaseLayer: layerDb,
      runEffectWorker: false,
      ...(options?.managedPolicy === undefined ? {} : { managedPolicy: options.managedPolicy }),
      ...(options?.continueThreadsAfterServerUpdate === undefined
        ? {}
        : { continueThreadsAfterServerUpdate: options.continueThreadsAfterServerUpdate }),
    },
  );
  const layerRecovery = ProviderRuntimeRecoveryService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerRep,
        IdAllocator.layer,
        ServerSettings.layerTest(
          options?.continueThreadsAfterServerUpdate === undefined
            ? {}
            : { continueThreadsAfterServerUpdate: options.continueThreadsAfterServerUpdate },
        ),
        layerDrain,
      ),
    ),
    Layer.provide(
      Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
        offer: () => Effect.void,
        take: Effect.never,
      }),
    ),
  );
  return Layer.mergeAll(
    layerDb,
    ProjectionStore.layer.pipe(Layer.provide(layerDb)),
    layerRep,
    layerRecovery,
    options?.admissionLayer ?? layerAdmission(slots, attempts),
  ).pipe(Layer.provideMerge(layerDrain));
};

it.effect.each([
  { start: "message", by: "an agent's message sent outside the repository queue" },
  { start: "system", by: "a system message" },
  { start: "resume", by: "an agent's queue resume" },
] as const)(
  "a restart gives back the slot of a held launch the queue admitted: after $by, it waits for the repository queue and then for memory",
  ({ start }) => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const name = `restart-cut-launch-${start}`;
      const { childThreadId, held } = yield* delegateHeld(name, { memory: true });
      yield* orchestrator.dispatch({
        type: "run.repo-cap-admit",
        commandId: CommandId.make(`command:repo-cap-admit:${name}`),
        threadId: childThreadId,
        runId: held.id,
      });
      yield* orchestrator.dispatch({
        type: "run.memory-admit",
        commandId: CommandId.make(`command:memory-admit:${name}`),
        threadId: childThreadId,
        runId: held.id,
      });
      // For resume, queue the follow-up while the launch is active so restart holds it without queueHeldByRepoCap.
      const queuedBeforeRestart =
        start === "resume"
          ? (yield* agentSend(childThreadId, `${name}-next`, false))[0]
          : undefined;
      yield* recovery.reconcile("startup");
      const launch = runsOf(childThreadId).pipe(
        Effect.map((runs) => runs.find((run) => run.id === held.id)),
      );
      const cut = yield* launch;
      let next = queuedBeforeRestart;
      if (start === "message") {
        [next] = yield* agentSend(childThreadId, `${name}-next`, false);
      } else if (start === "system") {
        const messageId = MessageId.make(`message:${name}-next`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:msg:${name}-next`),
          threadId: childThreadId,
          messageId,
          text: `System ${name}`,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "system",
          creationSource: "mcp",
          modelSelection,
        });
        next = (yield* runsOf(childThreadId)).find((run) => run.userMessageId === messageId);
      } else {
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`command:resume:${name}`),
          threadId: childThreadId,
          respectRepoCapHold: true,
        });
      }
      const whileFull = yield* launch;
      const nextWhileFull = (yield* runsOf(childThreadId)).find((run) => run.id === next!.id);
      const queue = yield* RepoCapWakeQueue.make;
      slots.free = 1;
      yield* queue.queueChanged;
      const admitted = yield* launch;

      assert.equal(cut?.status, "cancelled");
      assert.deepEqual(
        {
          launch: whileFull?.status,
          next: nextWhileFull?.status,
          heldByRepoCap: nextWhileFull?.queueHeldByRepoCap,
        },
        { launch: "cancelled", next: "queued", heldByRepoCap: true },
      );
      assert.equal(admitted?.status, "starting");
      assert.isTrue(orchestrationV2RunAwaitsMemory(admitted!));
    }).pipe(
      Effect.provide(layerWithRestart(`repo-cap-restart-cut-launch-${start}`, slots, attempts)),
    );
  },
);

it.effect(
  "an agent's empty-queue resume does not revive a restart-cut held launch, while a person's resume starts it without waiting for memory",
  () => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const name = "restart-cut-empty-resume";
      const { childThreadId, held } = yield* delegateHeld(name, { memory: true });
      yield* orchestrator.dispatch({
        type: "run.repo-cap-admit",
        commandId: CommandId.make(`command:repo-cap-admit:${name}`),
        threadId: childThreadId,
        runId: held.id,
      });
      yield* orchestrator.dispatch({
        type: "run.memory-admit",
        commandId: CommandId.make(`command:memory-admit:${name}`),
        threadId: childThreadId,
        runId: held.id,
      });
      yield* recovery.reconcile("startup");
      const launch = runsOf(childThreadId).pipe(
        Effect.map((runs) => runs.find((run) => run.id === held.id)),
      );

      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(`command:agent-resume:${name}`),
        threadId: childThreadId,
        respectRepoCapHold: true,
      });
      const afterAgentResume = yield* launch;

      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(`command:person-resume:${name}`),
        threadId: childThreadId,
      });
      const afterPersonResume = yield* launch;

      assert.equal(afterAgentResume?.status, "cancelled");
      assert.equal(afterPersonResume?.status, "starting");
      assert.isFalse(orchestrationV2RunAwaitsMemory(afterPersonResume!));
    }).pipe(Effect.provide(layerWithRestart("repo-cap-restart-cut-empty-resume", slots, attempts)));
  },
);

// regression: AB#14894 back in the repository queue, a run on its chat's Auto route left Auto
it.effect("a task that shares its chat's Auto route keeps it back in the repository queue", () => {
  const slots = { free: 0 };
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const name = "requeued-shared-route";
    const { childThreadId, held } = yield* delegateHeld(name, {
      memory: false,
      childAutoRoute: autoDecisionFor(modelSelection),
    });
    // Stopped before its provider ran, the task's first run leaves its route to the chat.
    yield* orchestrator.dispatch({
      type: "run.repo-cap-admit",
      commandId: CommandId.make(`command:admit:${name}`),
      threadId: childThreadId,
      runId: held.id,
    });
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make(`command:stop:${name}`),
      threadId: childThreadId,
      runId: held.id,
    });
    const cut = yield* sendOn(childThreadId, "cut", modelSelection, onAuto(modelSelection));
    assert.deepEqual([cut.status, cut.autoRoute], ["starting", undefined]);
    yield* recovery.reconcile("startup");
    yield* worker.drain();
    const run = Effect.map(runsOf(childThreadId), (runs) => runs.find(({ id }) => id === cut.id));
    const waiting = yield* run;
    assert.deepEqual(
      [waiting?.status, waiting?.queueHeldByRepoCap, waiting?.autoRoute],
      ["queued", true, autoDecisionFor(modelSelection)],
    );

    slots.free = 1;
    yield* (yield* RepoCapWakeQueue.make).queueChanged;
    assert.deepEqual(
      [(yield* run)?.status, (yield* run)?.modelSelection],
      ["starting", modelSelection],
    );
    const { thread } = yield* orchestrator.getThreadProjection(childThreadId);
    assert.equal(thread.autoRouteOwnerRunId, cut.id);
  }).pipe(
    Effect.provide(
      layerWithRestart("repo-cap-requeued-shared-route", slots, [], {
        continueThreadsAfterServerUpdate: true,
      }),
    ),
  );
});

it.effect(
  "during an automatic drain, a person edit keeps their Send now pick and clears the drain hold, an agent rewrite clears the pick and restores the drain hold, and restart keeps it in the repo-cap queue",
  () => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const name = "edit-drain-authorship-and-restart";
      const { childThreadId } = yield* delegateHeld(name, { memory: true });
      const [second] = yield* agentSend(childThreadId, `${name}-next`, false);
      assert.isDefined(second);
      const drains = yield* takeDrains(["automatic"]);

      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make(`command:send-now:${name}`),
        threadId: childThreadId,
        runId: second.id,
      });
      const afterSendNow = (yield* runsOf(childThreadId)).find((run) => run.id === second.id);
      assert.equal(afterSendNow?.repoCapStartedByPerson, true);
      assert.equal(afterSendNow?.queueHeldByUpdateDrain, true);

      // Person edits the picked message: authorship becomes user, clearing automatic-drain hold while keeping the pick.
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make(`command:person-edit:${name}`),
        threadId: childThreadId,
        runId: second.id,
        text: "Person-edited handoff",
        editedBy: { createdBy: "user", creationSource: "web" },
      });
      const afterPersonEdit = (yield* runsOf(childThreadId)).find((run) => run.id === second.id);
      assert.equal(afterPersonEdit?.repoCapStartedByPerson, true);
      assert.equal(afterPersonEdit?.queueHeldByUpdateDrain, undefined);

      // Agent rewrites the message: pick is cleared AND automatic-drain hold is re-applied.
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make(`command:agent-edit:${name}`),
        threadId: childThreadId,
        runId: second.id,
        text: "Agent-rewritten handoff",
        editedBy: { createdBy: "agent", creationSource: "mcp" },
      });
      const afterAgentEdit = (yield* runsOf(childThreadId)).find((run) => run.id === second.id);
      assert.equal(afterAgentEdit?.repoCapStartedByPerson, undefined);
      assert.equal(afterAgentEdit?.queueHeldByUpdateDrain, true);

      // Restart and drain release at a full cap must put the launch back into the repository queue.
      yield* recovery.reconcile("startup");
      while (drains.length > 0) yield* endInnermostDrain(drains);
      assert.deepEqual(yield* startedRuns(childThreadId), []);
      const afterDrainEnd = yield* runsOf(childThreadId);
      assert.isTrue(
        afterDrainEnd.every((run) => run.status === "queued" && run.queueHeldByRepoCap === true),
      );

      // Freeing a slot admits through the repository queue with the launch's memory requirement intact.
      const queue = yield* RepoCapWakeQueue.make;
      slots.free = 1;
      yield* queue.queueChanged;
      const admitted = yield* startedRuns(childThreadId);
      assert.lengthOf(admitted, 1);
      assert.isTrue(orchestrationV2RunAwaitsMemory(admitted[0]!));
    }).pipe(
      Effect.provide(
        layerWithRestart("repo-cap-edit-drain-authorship-and-restart", slots, attempts),
      ),
    );
  },
);

it.effect.each([
  {
    bound: false,
    state: "before its worktree was bound",
    expectedWorktreeReserve: true,
    expectedStatus: "preparing",
  },
  {
    bound: true,
    state: "after its worktree was bound",
    expectedWorktreeReserve: false,
    expectedStatus: "starting",
  },
] as const)(
  "a restart-cut held worktree launch cut $state asks for worktree headroom only when unbound",
  ({ bound, expectedWorktreeReserve, expectedStatus }) => {
    const volume = { full: true };
    const reservedWorktrees: Array<boolean> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const name = `restart-cut-worktree-${bound ? "bound" : "unbound"}`;
      const { childThreadId, held } = yield* delegateHeld(name, {
        memory: true,
        workspace: worktreeSetup,
      });
      yield* orchestrator.dispatch({
        type: "run.repo-cap-admit",
        commandId: CommandId.make(`command:repo-cap-admit:${name}`),
        threadId: childThreadId,
        runId: held.id,
      });
      yield* orchestrator.dispatch({
        type: "run.memory-admit",
        commandId: CommandId.make(`command:memory-admit:${name}`),
        threadId: childThreadId,
        runId: held.id,
      });
      if (bound) {
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`command:bind-worktree:${name}`),
          threadId: childThreadId,
          branch: "cs/bound-before-restart",
          worktreePath: "/repo/.t3/worktrees/bound-before-restart",
        });
        yield* orchestrator.dispatch({
          type: "prepared-run.release",
          commandId: CommandId.make(`command:release-prep:${name}`),
          threadId: childThreadId,
          runId: held.id,
        });
      }
      yield* recovery.reconcile("startup");
      const launch = runsOf(childThreadId).pipe(
        Effect.map((runs) => runs.find((run) => run.id === held.id)),
      );
      yield* agentSend(childThreadId, `${name}-next`, false);
      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      const whileFull = yield* launch;
      if (!bound) {
        volume.full = false;
        yield* queue.queueChanged;
      }
      const admitted = yield* launch;

      assert.equal(reservedWorktrees[0], expectedWorktreeReserve);
      assert.equal(whileFull?.status, bound ? "starting" : "cancelled");
      assert.equal(admitted?.status, expectedStatus);
      assert.isTrue(orchestrationV2RunAwaitsMemory(admitted!));
    }).pipe(
      Effect.provide(
        layerWithRestart(
          `repo-cap-restart-cut-worktree-${bound ? "bound" : "unbound"}`,
          { free: 0 },
          [],
          {
            admissionLayer: layerWorktreeVolume(volume, reservedWorktrees),
          },
        ),
      ),
    );
  },
);

it.effect.each([
  {
    bound: false,
    state: "before its worktree was bound",
    expectedWorktreeReserve: true,
    expectedStatus: "preparing",
  },
  {
    bound: true,
    state: "after its worktree was bound",
    expectedWorktreeReserve: false,
    expectedStatus: "starting",
  },
] as const)(
  "automatic restart recovery through the effect worker returns a held launch cut $state to the repository queue instead of bypassing a full cap, while an ordinary thread still retries",
  ({ bound, expectedWorktreeReserve, expectedStatus }) => {
    const slots = { free: 0 };
    const reservedWorktrees: Array<boolean> = [];
    const admissionLayer = RepoConcurrencyAdmission.layerTest({
      withReservation: (input, use) =>
        Effect.gen(function* () {
          reservedWorktrees.push(input.createsWorktree === true);
          const decision = {
            ...RepoConcurrencyAdmissionTestkit.repoAtCap,
            allowed: slots.free > 0,
            activeCount: RepoConcurrencyAdmissionTestkit.repoAtCap.limit - slots.free,
          };
          if (slots.free <= 0) return { admitted: false as const, decision };
          slots.free -= 1;
          return { admitted: true as const, decision, value: yield* use(decision) };
        }),
    });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const name = `auto-restart-effect-worker-${bound ? "bound" : "unbound"}`;

      // 1. Held launch admitted before restart, cut before its provider starts.
      const { childThreadId, held } = yield* delegateHeld(name, {
        memory: true,
        workspace: worktreeSetup,
      });
      yield* orchestrator.dispatch({
        type: "run.repo-cap-admit",
        commandId: CommandId.make(`command:repo-cap-admit:${name}`),
        threadId: childThreadId,
        runId: held.id,
      });
      yield* orchestrator.dispatch({
        type: "run.memory-admit",
        commandId: CommandId.make(`command:memory-admit:${name}`),
        threadId: childThreadId,
        runId: held.id,
      });
      if (bound) {
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`command:bind-worktree:${name}`),
          threadId: childThreadId,
          branch: "cs/bound-auto-restart",
          worktreePath: "/repo/.t3/worktrees/bound-auto-restart",
        });
        yield* orchestrator.dispatch({
          type: "prepared-run.release",
          commandId: CommandId.make(`command:release-prep:${name}`),
          threadId: childThreadId,
          runId: held.id,
        });
      }

      // 2. Ordinary non-held thread cut before its provider starts must still retry directly.
      const ordinaryThreadId = yield* createIdleThread(`${name}-ordinary`);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:msg:ordinary:${name}`),
        threadId: ordinaryThreadId,
        messageId: MessageId.make(`message:ordinary:${name}`),
        text: "Ordinary restart-cut turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
        modelSelection,
      });

      // Restart with automatic continuation enabled and drain recovery effects via EffectWorker.
      yield* recovery.reconcile("startup");
      yield* worker.drain();

      const queue = yield* RepoCapWakeQueue.make;
      yield* queue.queueChanged;
      const heldWhileFull = (yield* runsOf(childThreadId)).find((run) => run.id === held.id);
      const ordinaryAfterRecovery = (yield* runsOf(ordinaryThreadId))[0];

      assert.equal(heldWhileFull?.status, "queued");
      assert.equal(heldWhileFull?.queueHeld, true);
      assert.equal(heldWhileFull?.queueHeldByRepoCap, true);
      assert.equal(ordinaryAfterRecovery?.status, "starting");
      assert.isTrue(orchestrationV2RunAwaitsMemory(ordinaryAfterRecovery!));

      // Opening one slot admits the held launch with memory admission and bound/unbound worktree handling.
      slots.free = 1;
      yield* queue.queueChanged;
      const admitted = (yield* runsOf(childThreadId)).find((run) => run.id === held.id);
      assert.equal(reservedWorktrees[0], expectedWorktreeReserve);
      assert.equal(admitted?.status, expectedStatus);
      assert.isTrue(orchestrationV2RunAwaitsMemory(admitted!));
    }).pipe(
      Effect.provide(
        layerWithRestart(`repo-cap-auto-restart-worker-${bound ? "bound" : "unbound"}`, slots, [], {
          admissionLayer,
          continueThreadsAfterServerUpdate: true,
        }),
      ),
    );
  },
);

it.effect(
  "consecutive automatic restart cuts at equal clock times requeue a held launch with distinct generations, honor the restart loop limit, and preserve unconfirmed delivery",
  () => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sink = yield* EventSink.EventSinkV2;
      const queue = yield* RepoCapWakeQueue.make;

      const name = "consecutive-restart-cuts-equal-clock";
      const { childThreadId, held } = yield* delegateHeld(name, { memory: false });
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const unsettledStartEffects = (threadId: ThreadId) =>
        outbox.listUnsettled({
          threadIds: [threadId],
          effectTypes: ["provider-turn.start", "workspace.prepare"],
        });

      // Three consecutive restart cuts at the exact same TestClock timestamp all requeue cleanly.
      // After the first cut, automatic recovery requires memory admission even on a slot-only launch.
      for (const generation of [1, 2, 3]) {
        yield* outbox.cancelUnsettled({
          threadId: childThreadId,
          effectTypes: ["provider-turn.start", "workspace.prepare"],
          reason: "test setup",
        });
        slots.free = 1;
        yield* queue.queueChanged;
        const admitted = (yield* runsOf(childThreadId)).find((run) => run.id === held.id);
        assert.equal(admitted?.status, "starting");
        assert.equal(orchestrationV2RunAwaitsMemory(admitted!), generation > 1);
        if (generation > 1) {
          assert.deepEqual(yield* unsettledStartEffects(childThreadId), []);
          yield* orchestrator.dispatch({
            type: "run.memory-admit",
            commandId: CommandId.make(`command:mem-admit:${name}:${generation}`),
            threadId: childThreadId,
            runId: held.id,
          });
        }
        assert.lengthOf(yield* unsettledStartEffects(childThreadId), 1);
        yield* recovery.reconcile("startup");
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(childThreadId);
        const current = projection.runs.find((run) => run.id === held.id);
        const notices = restartRetryNotices(held.id, projection.turnItems);
        assert.equal(current?.status, "queued");
        assert.equal(current?.queueHeld, true);
        assert.equal(current?.queueHeldByRepoCap, true);
        assert.lengthOf(notices, generation);
        assert.equal(notices.at(-1)?.delivery, "unsent");
        const noticeItem = projection.turnItems.find(
          (item) => item.id === restartRetryNoticeId(held.id, generation, "unsent"),
        );
        assert.equal(noticeItem?.type, "system_notice");
        if (noticeItem?.type === "system_notice") {
          assert.equal(noticeItem.title, "Returned to repository queue");
          assert.include(noticeItem.message, "returned to the repository queue");
        }
      }

      // Fourth cut within the restart-loop window must stop at MAX_CONTINUATION_CHAIN = 3.
      yield* outbox.cancelUnsettled({
        threadId: childThreadId,
        effectTypes: ["provider-turn.start", "workspace.prepare"],
        reason: "test setup",
      });
      slots.free = 1;
      yield* queue.queueChanged;
      const fourthAdmitted = (yield* runsOf(childThreadId)).find((run) => run.id === held.id);
      assert.equal(fourthAdmitted?.status, "starting");
      assert.isTrue(orchestrationV2RunAwaitsMemory(fourthAdmitted!));
      assert.deepEqual(yield* unsettledStartEffects(childThreadId), []);
      yield* orchestrator.dispatch({
        type: "run.memory-admit",
        commandId: CommandId.make(`command:mem-admit:${name}:4`),
        threadId: childThreadId,
        runId: held.id,
      });
      yield* recovery.reconcile("startup");
      yield* worker.drain();
      const afterFourth = yield* orchestrator.getThreadProjection(childThreadId);
      assert.equal(afterFourth.runs.find((run) => run.id === held.id)?.status, "cancelled");
      assert.lengthOf(restartRetryNotices(held.id, afterFourth.turnItems), 3);

      // Carry forward unconfirmed delivery across a requeue while still marking it returned to queue.
      const unconfirmedName = "requeue-preserves-unconfirmed-delivery";
      const { childThreadId: unconfirmedThread, held: unconfirmedHeld } = yield* delegateHeld(
        unconfirmedName,
        { memory: false },
      );
      slots.free = 1;
      yield* queue.queueChanged;
      const beforeCut = yield* orchestrator.getThreadProjection(unconfirmedThread);
      const unconfirmedRun = beforeCut.runs.find((run) => run.id === unconfirmedHeld.id)!;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:seed-unconfirmed:${unconfirmedName}`),
            type: "turn-item.updated",
            threadId: unconfirmedThread,
            runId: unconfirmedRun.id,
            nodeId: unconfirmedRun.rootNodeId!,
            providerInstanceId: instanceId,
            occurredAt: unconfirmedRun.requestedAt,
            payload: {
              id: restartRetryNoticeId(unconfirmedRun.id, 1, "unconfirmed"),
              type: "system_notice",
              threadId: unconfirmedThread,
              runId: unconfirmedRun.id,
              nodeId: unconfirmedRun.rootNodeId!,
              providerThreadId: unconfirmedRun.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 10,
              status: "completed",
              title: "Message sent again",
              message: "Earlier unconfirmed restart delivery.",
              startedAt: unconfirmedRun.requestedAt,
              completedAt: unconfirmedRun.requestedAt,
              updatedAt: unconfirmedRun.requestedAt,
            },
          },
        ],
      });
      yield* recovery.reconcile("startup");
      yield* worker.drain();
      const afterUnconfirmed = yield* orchestrator.getThreadProjection(unconfirmedThread);
      const unconfirmedAfter = afterUnconfirmed.runs.find((run) => run.id === unconfirmedHeld.id);
      const unconfirmedNotices = restartRetryNotices(
        unconfirmedHeld.id,
        afterUnconfirmed.turnItems,
      );
      assert.equal(unconfirmedAfter?.status, "queued");
      assert.equal(unconfirmedAfter?.queueHeldByRepoCap, true);
      assert.lengthOf(unconfirmedNotices, 2);
      assert.equal(unconfirmedNotices.at(-1)?.delivery, "unconfirmed");
      const secondNotice = afterUnconfirmed.turnItems.find(
        (item) => item.id === restartRetryNoticeId(unconfirmedHeld.id, 2, "unconfirmed"),
      );
      assert.equal(secondNotice?.type, "system_notice");
      if (secondNotice?.type === "system_notice") {
        assert.equal(secondNotice.title, "Returned to repository queue");
        assert.include(secondNotice.message, "returned to the repository queue");
      }
    }).pipe(
      Effect.provide(
        layerWithRestart("repo-cap-consecutive-restarts", slots, attempts, {
          continueThreadsAfterServerUpdate: true,
        }),
      ),
    );
  },
);

it.effect(
  "an unconfirmed provider start cut by restart returns to the repository queue with delivery uncertainty preserved, while confirmed provider acceptance fulfills the launch obligation",
  () => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sink = yield* EventSink.EventSinkV2;
      const queue = yield* RepoCapWakeQueue.make;
      const now = yield* DateTime.now;

      // 1. First genuine unconfirmed cut: run marked running with startedAt set, NO provider turn.
      const unconfirmedName = "unconfirmed-running-cut";
      const { childThreadId, held } = yield* delegateHeld(unconfirmedName, { memory: true });
      slots.free = 1;
      yield* queue.queueChanged;
      const beforeRunning = (yield* runsOf(childThreadId)).find((run) => run.id === held.id)!;
      assert.equal(beforeRunning.status, "starting");
      yield* orchestrator.dispatch({
        type: "run.memory-admit",
        commandId: CommandId.make(`command:mem-admit:${unconfirmedName}`),
        threadId: childThreadId,
        runId: held.id,
      });
      const admittedRun = (yield* runsOf(childThreadId)).find((run) => run.id === held.id)!;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:mark-running-unaccepted:${unconfirmedName}`),
            type: "run.updated",
            threadId: childThreadId,
            runId: admittedRun.id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...admittedRun, status: "running", startedAt: now },
          },
        ],
      });

      // Restart with 0 free slots: must requeue in repository queue (not bypass into starting).
      slots.free = 0;
      yield* recovery.reconcile("startup");
      const beforeWorkerDrain = yield* orchestrator.getThreadProjection(childThreadId);
      const cutBeforeRequeue = beforeWorkerDrain.runs.find((run) => run.id === held.id);
      assert.equal(cutBeforeRequeue?.status, "cancelled");
      assert.equal(cutBeforeRequeue?.restartDeliveryUnconfirmed, true);
      assert.isNotNull(cutBeforeRequeue?.startedAt);
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      assert.isFalse(
        (yield* projections.getRepoCapacityWorktrees()).some(
          (entry) => entry.threadId === childThreadId,
        ),
      );

      yield* worker.drain();
      const afterFirstCut = yield* orchestrator.getThreadProjection(childThreadId);
      const runAfterFirstCut = afterFirstCut.runs.find((run) => run.id === held.id);
      const firstNotices = restartRetryNotices(held.id, afterFirstCut.turnItems);
      assert.equal(runAfterFirstCut?.status, "queued");
      assert.equal(runAfterFirstCut?.queueHeld, true);
      assert.equal(runAfterFirstCut?.queueHeldByRepoCap, true);
      assert.isNull(runAfterFirstCut?.startedAt);
      assert.equal(runAfterFirstCut?.restartDeliveryUnconfirmed, undefined);
      assert.lengthOf(firstNotices, 1);
      assert.equal(firstNotices[0]?.delivery, "unconfirmed");
      const firstNoticeItem = afterFirstCut.turnItems.find(
        (item) => item.id === restartRetryNoticeId(held.id, 1, "unconfirmed"),
      );
      assert.equal(firstNoticeItem?.type, "system_notice");
      if (firstNoticeItem?.type === "system_notice") {
        assert.equal(firstNoticeItem.title, "Returned to repository queue");
      }

      // Opening a slot re-admits it with memory wait preserved; a second cut after memory admission
      // returns it to the queue and keeps unconfirmed delivery.
      slots.free = 1;
      yield* queue.queueChanged;
      const readmitted = (yield* runsOf(childThreadId)).find((run) => run.id === held.id);
      assert.equal(readmitted?.status, "starting");
      assert.isTrue(orchestrationV2RunAwaitsMemory(readmitted!));
      yield* orchestrator.dispatch({
        type: "run.memory-admit",
        commandId: CommandId.make(`command:mem-admit-2:${unconfirmedName}`),
        threadId: childThreadId,
        runId: held.id,
      });

      slots.free = 0;
      yield* recovery.reconcile("startup");
      yield* worker.drain();
      const afterSecondCut = yield* orchestrator.getThreadProjection(childThreadId);
      const runAfterSecondCut = afterSecondCut.runs.find((run) => run.id === held.id);
      const secondNotices = restartRetryNotices(held.id, afterSecondCut.turnItems);
      assert.equal(runAfterSecondCut?.status, "queued");
      assert.equal(runAfterSecondCut?.queueHeldByRepoCap, true);
      assert.lengthOf(secondNotices, 2);
      assert.equal(secondNotices[1]?.delivery, "unconfirmed");

      // 2. Confirmed provider acceptance control: once a provider turn exists, launch obligation ends.
      const confirmedName = "confirmed-provider-acceptance";
      const { childThreadId: confirmedThread, held: confirmedHeld } = yield* delegateHeld(
        confirmedName,
        { memory: true },
      );
      slots.free = 1;
      yield* queue.queueChanged;
      yield* orchestrator.dispatch({
        type: "run.memory-admit",
        commandId: CommandId.make(`command:mem-admit:${confirmedName}`),
        threadId: confirmedThread,
        runId: confirmedHeld.id,
      });
      const confirmedProjection = yield* orchestrator.getThreadProjection(confirmedThread);
      const confirmedRun = confirmedProjection.runs.find((run) => run.id === confirmedHeld.id)!;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:mark-running-confirmed:${confirmedName}`),
            type: "run.updated",
            threadId: confirmedThread,
            runId: confirmedRun.id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...confirmedRun, status: "running", startedAt: now },
          },
          {
            id: EventId.make(`event:provider-turn-confirmed:${confirmedName}`),
            type: "provider-turn.updated",
            threadId: confirmedThread,
            runId: confirmedRun.id,
            nodeId: confirmedRun.rootNodeId!,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make(`provider-turn:${confirmedName}`),
              providerThreadId: confirmedRun.providerThreadId!,
              runAttemptId: confirmedRun.activeAttemptId!,
              nodeId: confirmedRun.rootNodeId!,
              nativeTurnRef: { driver, nativeId: `native:${confirmedName}`, strength: "strong" },
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
      slots.free = 0;
      yield* recovery.reconcile("startup");
      yield* worker.drain();
      const confirmedAfter = yield* orchestrator.getThreadProjection(confirmedThread);
      const confirmedOriginal = confirmedAfter.runs.find((run) => run.id === confirmedHeld.id);
      assert.equal(confirmedOriginal?.status, "cancelled");
      assert.isNotNull(confirmedOriginal?.startedAt);
      assert.isEmpty(restartRetryNotices(confirmedHeld.id, confirmedAfter.turnItems));
    }).pipe(
      Effect.provide(
        layerWithRestart("repo-cap-unconfirmed-start", slots, attempts, {
          continueThreadsAfterServerUpdate: true,
        }),
      ),
    );
  },
);

it.effect.each([
  {
    bound: false,
    memory: false,
    state: "slot-only without worktree setup",
    workspace: undefined,
    expectedWorktreeReserve: false,
    expectedStatus: "starting",
  },
  {
    bound: false,
    memory: true,
    state: "slot-and-memory without worktree setup",
    workspace: undefined,
    expectedWorktreeReserve: false,
    expectedStatus: "starting",
  },
  {
    bound: true,
    memory: false,
    state: "slot-only after its worktree was bound",
    workspace: worktreeSetup,
    expectedWorktreeReserve: false,
    expectedStatus: "starting",
  },
  {
    bound: true,
    memory: true,
    state: "slot-and-memory after its worktree was bound",
    workspace: worktreeSetup,
    expectedWorktreeReserve: false,
    expectedStatus: "starting",
  },
] as const)(
  "automatic network recovery of a failed unstarted launch ($state) returns to the repository queue and waits for memory before emitting start effects, while confirmed prior starts and manual retries stay unaffected",
  ({ bound, memory, workspace, expectedWorktreeReserve, expectedStatus }) => {
    const slots = { free: 0 };
    const reservedWorktrees: Array<boolean> = [];
    const admissionLayer = RepoConcurrencyAdmission.layerTest({
      withReservation: (input, use) =>
        Effect.gen(function* () {
          reservedWorktrees.push(input.createsWorktree === true);
          const decision = {
            ...RepoConcurrencyAdmissionTestkit.repoAtCap,
            allowed: slots.free > 0,
            activeCount: RepoConcurrencyAdmissionTestkit.repoAtCap.limit - slots.free,
          };
          if (slots.free <= 0) return { admitted: false as const, decision };
          slots.free -= 1;
          return { admitted: true as const, decision, value: yield* use(decision) };
        }),
    });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const queue = yield* RepoCapWakeQueue.make;
      const now = yield* DateTime.now;
      const tag = `${bound ? "bound" : "plain"}-${memory ? "mem" : "slot"}`;
      const name = `network-recovery-repo-cap-${tag}`;
      const unsettledStartEffects = (threadId: ThreadId) =>
        outbox.listUnsettled({
          threadIds: [threadId],
          effectTypes: ["provider-turn.start", "workspace.prepare"],
        });

      const clearStartEffects = (threadId: ThreadId) =>
        outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-turn.start", "workspace.prepare"],
          reason: "test setup",
        });

      // 1. Held launch enters running with startedAt set (as ProviderTurnStartService does before
      // provider acceptance) and fails with prompt_not_sent (no provider turn recorded).
      const { childThreadId, held } = yield* delegateHeld(name, {
        memory,
        ...(workspace === undefined ? {} : { workspace }),
      });
      yield* orchestrator.dispatch({
        type: "run.repo-cap-admit",
        commandId: CommandId.make(`command:admit:${name}`),
        threadId: childThreadId,
        runId: held.id,
      });
      if (memory) {
        yield* orchestrator.dispatch({
          type: "run.memory-admit",
          commandId: CommandId.make(`command:mem-admit:${name}`),
          threadId: childThreadId,
          runId: held.id,
        });
      }
      if (bound) {
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`command:bind:${name}`),
          threadId: childThreadId,
          branch: `cs/${name}`,
          worktreePath: `/repo/.t3/worktrees/${name}`,
        });
        yield* orchestrator.dispatch({
          type: "prepared-run.release",
          commandId: CommandId.make(`command:release:${name}`),
          threadId: childThreadId,
          runId: held.id,
        });
      }
      // Clear initial start effects so post-readmission outbox assertions observe only the retry.
      yield* clearStartEffects(childThreadId);
      const beforeFail = (yield* runsOf(childThreadId)).find((run) => run.id === held.id)!;
      const failedRun: OrchestrationV2Run = {
        ...beforeFail,
        status: "failed",
        startedAt: now,
        completedAt: now,
      };
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:fail-run:${name}`),
            type: "run.updated",
            threadId: childThreadId,
            runId: failedRun.id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: failedRun,
          },
          {
            id: EventId.make(`event:fail-item:${name}`),
            type: "turn-item.updated",
            threadId: childThreadId,
            runId: failedRun.id,
            nodeId: failedRun.rootNodeId!,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`item:prompt-not-sent:${name}`),
              type: "error",
              threadId: childThreadId,
              runId: failedRun.id,
              nodeId: failedRun.rootNodeId!,
              providerThreadId: failedRun.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 10,
              status: "failed",
              title: "Connection lost",
              failure: {
                class: "transport_error",
                message: "Provider connection lost before prompt delivery.",
                code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
                retryable: true,
              },
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });

      const plan = networkRecoveryPlan(
        {
          threadId: childThreadId,
          run: failedRun,
          overloaded: false,
          undelivered: true,
          heldQueue: false,
          lastWorkAt: null,
        },
        DateTime.toEpochMillis(now),
      );
      assert.isNotNull(plan);
      assert.equal(plan!.command.type, "prepared-run.retry");

      // With zero free slots, automatic recovery must return the launch to the repository queue.
      yield* orchestrator.dispatch(plan!.command);
      const whileFull = (yield* runsOf(childThreadId)).find((run) => run.id === held.id);
      assert.equal(whileFull?.status, "queued");
      assert.equal(whileFull?.queueHeld, true);
      assert.equal(whileFull?.queueHeldByRepoCap, true);
      assert.deepEqual(yield* unsettledStartEffects(childThreadId), []);

      // Opening one slot re-admits it into memory admission first — even on a slot-only launch —
      // leaving provider and workspace start effects absent until run.memory-admit runs.
      slots.free = 1;
      yield* queue.queueChanged;
      const readmitted = (yield* runsOf(childThreadId)).find((run) => run.id === held.id);
      assert.equal(reservedWorktrees[0], expectedWorktreeReserve);
      assert.equal(readmitted?.status, expectedStatus);
      assert.isTrue(orchestrationV2RunAwaitsMemory(readmitted!));
      assert.deepEqual(yield* unsettledStartEffects(childThreadId), []);

      yield* orchestrator.dispatch({
        type: "run.memory-admit",
        commandId: CommandId.make(`command:mem-admit-retry:${name}`),
        threadId: childThreadId,
        runId: held.id,
      });
      assert.lengthOf(yield* unsettledStartEffects(childThreadId), 1);

      // 2. Workspace preparation failure automatic retry also returns to the repository queue and
      // keeps both workspace.prepare and provider-turn.start absent until memory admission.
      if (!bound) {
        reservedWorktrees.length = 0;
        const prepName = `network-recovery-prep-fail-${tag}`;
        const { childThreadId: prepThread, held: prepHeld } = yield* delegateHeld(prepName, {
          memory,
          workspace: worktreeSetup,
        });
        yield* orchestrator.dispatch({
          type: "run.repo-cap-admit",
          commandId: CommandId.make(`command:admit:${prepName}`),
          threadId: prepThread,
          runId: prepHeld.id,
        });
        if (memory) {
          yield* orchestrator.dispatch({
            type: "run.memory-admit",
            commandId: CommandId.make(`command:mem-admit:${prepName}`),
            threadId: prepThread,
            runId: prepHeld.id,
          });
        }
        yield* clearStartEffects(prepThread);
        yield* orchestrator.dispatch({
          type: "prepared-run.fail",
          commandId: CommandId.make(`command:prep-fail:${prepName}`),
          threadId: prepThread,
          runId: prepHeld.id,
          failure: {
            class: "transport_error",
            message: "Git could not reach the remote.",
            code: null,
            retryable: true,
          },
        });
        slots.free = 0;
        yield* orchestrator.dispatch({
          type: "prepared-run.retry",
          automatic: true,
          commandId: CommandId.make(`command:auto-retry:${prepName}`),
          threadId: prepThread,
          runId: prepHeld.id,
        });
        const prepWhileFull = (yield* runsOf(prepThread)).find((run) => run.id === prepHeld.id);
        assert.equal(prepWhileFull?.status, "queued");
        assert.equal(prepWhileFull?.queueHeldByRepoCap, true);
        assert.deepEqual(yield* unsettledStartEffects(prepThread), []);

        slots.free = 1;
        yield* queue.queueChanged;
        const prepReadmitted = (yield* runsOf(prepThread)).find((run) => run.id === prepHeld.id);
        assert.equal(reservedWorktrees[0], true);
        assert.equal(prepReadmitted?.status, "preparing");
        assert.isTrue(orchestrationV2RunAwaitsMemory(prepReadmitted!));
        assert.deepEqual(yield* unsettledStartEffects(prepThread), []);

        yield* orchestrator.dispatch({
          type: "run.memory-admit",
          commandId: CommandId.make(`command:mem-admit-retry:${prepName}`),
          threadId: prepThread,
          runId: prepHeld.id,
        });
        assert.lengthOf(yield* unsettledStartEffects(prepThread), 1);

        // 3. Confirmed prior provider start control: once an earlier run confirmed start, a later
        // timestamped prompt_not_sent failure retries directly without returning to the repo queue.
        if (!memory) {
          const confirmedName = `confirmed-prior-start-${tag}`;
          const { childThreadId: confirmedThread, held: confirmedFirst } = yield* delegateHeld(
            confirmedName,
            { memory: false },
          );
          yield* orchestrator.dispatch({
            type: "run.repo-cap-admit",
            commandId: CommandId.make(`command:admit:${confirmedName}`),
            threadId: confirmedThread,
            runId: confirmedFirst.id,
          });
          const firstAdmitted = (yield* runsOf(confirmedThread)).find(
            (run) => run.id === confirmedFirst.id,
          )!;
          yield* sink.write({
            events: [
              {
                id: EventId.make(`event:complete-first:${confirmedName}`),
                type: "run.updated",
                threadId: confirmedThread,
                runId: firstAdmitted.id,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: {
                  ...firstAdmitted,
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                },
              },
            ],
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:second:${confirmedName}`),
            threadId: confirmedThread,
            messageId: MessageId.make(`message:second:${confirmedName}`),
            text: "Second prompt after confirmed start",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
            modelSelection,
          });
          const secondRun = (yield* runsOf(confirmedThread)).find(
            (run) => run.id !== confirmedFirst.id,
          )!;
          yield* clearStartEffects(confirmedThread);
          yield* sink.write({
            events: [
              {
                id: EventId.make(`event:fail-second:${confirmedName}`),
                type: "run.updated",
                threadId: confirmedThread,
                runId: secondRun.id,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: {
                  ...secondRun,
                  status: "failed",
                  startedAt: now,
                  completedAt: now,
                },
              },
              {
                id: EventId.make(`event:fail-second-item:${confirmedName}`),
                type: "turn-item.updated",
                threadId: confirmedThread,
                runId: secondRun.id,
                nodeId: secondRun.rootNodeId!,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make(`item:prompt-not-sent:${confirmedName}`),
                  type: "error",
                  threadId: confirmedThread,
                  runId: secondRun.id,
                  nodeId: secondRun.rootNodeId!,
                  providerThreadId: secondRun.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 20,
                  status: "failed",
                  title: "Connection lost",
                  failure: {
                    class: "transport_error",
                    message: "Provider connection lost before prompt delivery.",
                    code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
                    retryable: true,
                  },
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
          slots.free = 0;
          yield* orchestrator.dispatch({
            type: "prepared-run.retry",
            automatic: true,
            commandId: CommandId.make(`command:auto-retry-second:${confirmedName}`),
            threadId: confirmedThread,
            runId: secondRun.id,
          });
          const secondAfter = (yield* runsOf(confirmedThread)).find(
            (run) => run.id === secondRun.id,
          );
          assert.equal(secondAfter?.status, "starting");
          assert.isTrue(orchestrationV2RunAwaitsMemory(secondAfter!));
        }

        // 4. Manual retry control: a person's manual retry starts immediately with 0 free slots
        // and no memory wait, emitting provider-turn.start immediately.
        const manualName = `manual-retry-prompt-not-sent-${tag}`;
        const { childThreadId: manualThread, held: manualHeld } = yield* delegateHeld(manualName, {
          memory,
        });
        yield* orchestrator.dispatch({
          type: "run.repo-cap-admit",
          commandId: CommandId.make(`command:admit:${manualName}`),
          threadId: manualThread,
          runId: manualHeld.id,
        });
        yield* clearStartEffects(manualThread);
        const manualBefore = (yield* runsOf(manualThread)).find((run) => run.id === manualHeld.id)!;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`event:fail-run:${manualName}`),
              type: "run.updated",
              threadId: manualThread,
              runId: manualBefore.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: { ...manualBefore, status: "failed", startedAt: now, completedAt: now },
            },
            {
              id: EventId.make(`event:fail-item:${manualName}`),
              type: "turn-item.updated",
              threadId: manualThread,
              runId: manualBefore.id,
              nodeId: manualBefore.rootNodeId!,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`item:prompt-not-sent:${manualName}`),
                type: "error",
                threadId: manualThread,
                runId: manualBefore.id,
                nodeId: manualBefore.rootNodeId!,
                providerThreadId: manualBefore.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 10,
                status: "failed",
                title: "Connection lost",
                failure: {
                  class: "transport_error",
                  message: "Provider connection lost before prompt delivery.",
                  code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
                  retryable: true,
                },
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });
        slots.free = 0;
        yield* orchestrator.dispatch({
          type: "prepared-run.retry",
          commandId: CommandId.make(`command:manual-retry:${manualName}`),
          threadId: manualThread,
          runId: manualHeld.id,
        });
        const manualAfter = (yield* runsOf(manualThread)).find((run) => run.id === manualHeld.id);
        assert.equal(manualAfter?.status, "starting");
        assert.isFalse(orchestrationV2RunAwaitsMemory(manualAfter!));
        assert.lengthOf(yield* unsettledStartEffects(manualThread), 1);
      }
    }).pipe(
      Effect.provide(
        layerWithRestart(
          `repo-cap-network-recovery-${bound ? "bound" : "unbound"}-${memory ? "mem" : "slot"}`,
          slots,
          [],
          { admissionLayer },
        ),
      ),
    );
  },
);

it.effect(
  "explicitly cancelling a requeued restart-cut launch at equal clock times invalidates restart eligibility so a replacement runs instead",
  () => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const queue = yield* RepoCapWakeQueue.make;

      const name = "cancel-after-requeue-equal-clock";
      const { childThreadId, held } = yield* delegateHeld(name, { memory: false });
      slots.free = 1;
      yield* queue.queueChanged;
      assert.equal(
        (yield* runsOf(childThreadId)).find((run) => run.id === held.id)?.status,
        "starting",
      );

      // Restart cut + automatic requeue at the exact same TestClock timestamp.
      yield* recovery.reconcile("startup");
      yield* worker.drain();
      assert.equal(
        (yield* runsOf(childThreadId)).find((run) => run.id === held.id)?.status,
        "queued",
      );

      // Person cancels the requeued original prompt at the exact same timestamp, then an agent sends a replacement.
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`command:cancel-original:${name}`),
        threadId: childThreadId,
        runId: held.id,
      });
      const [replacement] = yield* agentSend(childThreadId, `${name}-replacement`, true);
      assert.isDefined(replacement);

      // Freeing a slot must start the replacement and keep the cancelled original cancelled.
      slots.free = 1;
      yield* queue.queueChanged;
      const runsAfterAdmit = yield* runsOf(childThreadId);
      assert.equal(runsAfterAdmit.find((run) => run.id === held.id)?.status, "cancelled");
      assert.deepEqual(
        (yield* startedRuns(childThreadId)).map((run) => run.id),
        [replacement.id],
      );

      // On a second thread with no replacement, a human Resume must not revive the cancelled original either.
      const name2 = "cancel-after-requeue-human-resume";
      const { childThreadId: t2, held: held2 } = yield* delegateHeld(name2, { memory: false });
      slots.free = 1;
      yield* queue.queueChanged;
      yield* recovery.reconcile("startup");
      yield* worker.drain();
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`command:cancel-original:${name2}`),
        threadId: t2,
        runId: held2.id,
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(`command:human-resume:${name2}`),
        threadId: t2,
      });
      assert.equal((yield* runsOf(t2)).find((run) => run.id === held2.id)?.status, "cancelled");
      assert.deepEqual(yield* startedRuns(t2), []);
    }).pipe(
      Effect.provide(
        layerWithRestart("repo-cap-cancel-after-requeue", slots, attempts, {
          continueThreadsAfterServerUpdate: true,
        }),
      ),
    );
  },
);

it.effect(
  "a restart-cut run is not revived at a full cap and revives ahead of held sends once a slot opens",
  () => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const admission = yield* Effect.serviceOption(
        RepoConcurrencyAdmission.RepoConcurrencyAdmission,
      );
      const queue = yield* RepoCapWakeQueue.make;

      // Case 1: Thread already has a restart-cut cancelled run eligible for revival.
      const threadId = yield* createIdleThread("restart-cut-held");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:restart-cut-initial"),
        threadId,
        messageId: MessageId.make("message:restart-cut-initial"),
        text: "Original task cut by restart",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
        modelSelection,
      });
      yield* recovery.reconcile("startup");
      const [cutRun] = yield* runsOf(threadId);
      assert.isDefined(cutRun);
      assert.equal(cutRun.status, "cancelled");

      // An MCP handoff held for repo cap must NOT revive the cut run while capacity is full.
      const [held1] = yield* agentSend(threadId, "restart-cut-handoff-1", true);
      const afterHeld1 = yield* runsOf(threadId);
      assert.equal(
        afterHeld1.find((run) => run.id === cutRun.id)?.status,
        "cancelled",
        "restart-cut run must remain cancelled while held for repo cap",
      );
      assert.equal(held1?.status, "queued");
      assert.equal(held1?.queueHeld, true);
      assert.equal(held1?.queueHeldByRepoCap, true);

      // A second MCP handoff arriving while the first is already repo-cap-held must also not revive it.
      const [held2] = yield* agentSend(threadId, "restart-cut-handoff-2", false);
      const afterHeld2 = yield* runsOf(threadId);
      assert.equal(afterHeld2.find((run) => run.id === cutRun.id)?.status, "cancelled");
      assert.equal(held2?.status, "queued");
      assert.equal(held2?.queueHeld, true);
      assert.equal(held2?.queueHeldByRepoCap, true);

      // Once a repository slot opens, admitting the held send revives the cut run ahead of both
      // held sends and lifts their repo-cap hold so they run in order once the revived run finishes.
      slots.free = 1;
      yield* queue.queueChanged;

      const afterAdmit = yield* orchestrator.getThreadProjection(threadId);
      const revived = afterAdmit.runs.find((run) => run.id === cutRun.id);
      assert.equal(revived?.status, "starting");
      assert.isTrue(orchestrationV2RunAwaitsMemory(revived!));
      assert.isTrue(
        afterAdmit.turnItems.some(
          (item) =>
            item.runId === cutRun.id &&
            item.type === "system_notice" &&
            item.title === "Message sent again",
        ),
      );
      const queued1 = afterAdmit.runs.find((run) => run.id === held1!.id);
      const queued2 = afterAdmit.runs.find((run) => run.id === held2!.id);
      assert.equal(queued1?.status, "queued");
      assert.equal(queued1?.queueHeld, false);
      assert.equal(queued1?.queueHeldByRepoCap, undefined);
      assert.equal(queued2?.status, "queued");
      assert.equal(queued2?.queueHeld, false);
      assert.equal(queued2?.queueHeldByRepoCap, undefined);
      assert.deepEqual(yield* projections.getRepoCapHeldRuns(), []);

      // Case 2: Active-to-idle TOCTOU where a restart cuts the active run before dispatch;
      // retrying through admission at a full cap must still keep the cut run cancelled.
      slots.free = 0;
      const thread2Id = yield* createIdleThread("restart-cut-toctou");
      const [activeBeforeRestart] = yield* agentSend(thread2Id, "restart-cut-active", false);
      assert.isDefined(activeBeforeRestart);
      yield* recovery.reconcile("startup");
      const afterRestart2 = yield* runsOf(thread2Id);
      assert.equal(
        afterRestart2.find((run) => run.id === activeBeforeRestart.id)?.status,
        "cancelled",
      );

      const attemptsBefore = attempts.length;
      const toctouMessageId = MessageId.make("message:restart-cut-toctou-send");
      const toctouSent = yield* RepoConcurrencyAdmission.withRepoSlotOrHold({
        admission,
        wakesIdleThread: false,
        retryAdmissionIfBecameIdle: true,
        projectId,
        wakeThreadId: thread2Id,
        use: (holdForRepoCap, options) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:restart-cut-toctou-send"),
            threadId: thread2Id,
            messageId: toctouMessageId,
            text: "handoff raced with restart",
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: activeBeforeRestart.id },
            deliveryIntent: "auto",
            ...(holdForRepoCap ? { holdForRepoCap: true } : {}),
            ...(options?.requireActive === true ? { requireActiveRunForRepoCap: true } : {}),
            createdBy: "agent",
            creationSource: "mcp",
            modelSelection,
          }),
        isAdmissionRequiredError: (error) =>
          error._tag === "OrchestratorRepoCapAdmissionRequiredError",
      });
      assert.equal(attempts.length, attemptsBefore + 1);
      assert.equal(toctouSent.queued, true);
      const afterToctou = yield* runsOf(thread2Id);
      assert.equal(
        afterToctou.find((run) => run.id === activeBeforeRestart.id)?.status,
        "cancelled",
      );
      const toctouRun = afterToctou.find((run) => run.userMessageId === toctouMessageId);
      assert.equal(toctouRun?.status, "queued");
      assert.equal(toctouRun?.queueHeldByRepoCap, true);
    }).pipe(Effect.provide(layerWithRestart("repo-cap-restart-cut", slots, attempts)));
  },
);

it.effect(
  "a lowered runtime-mode ceiling blocks restart-cut revival on admission and keeps sends held with backoff",
  () => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    const layerCeilingTest = layerWithRestart("repo-cap-restart-cut-ceiling", slots, attempts, {
      managedPolicy: {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { maxRuntimeMode: "auto-accept-edits" },
      },
    });

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const queue = yield* RepoCapWakeQueue.make;

      const threadId = ThreadId.make("thread:restart-cut-ceiling");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:create:restart-cut-ceiling"),
        threadId,
        projectId,
        title: "restart-cut-ceiling",
        modelSelection,
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:msg:ceiling-initial"),
        threadId,
        messageId: MessageId.make("message:ceiling-initial"),
        text: "Initial task cut by restart",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
        modelSelection,
      });
      yield* recovery.reconcile("startup");
      const [cutRun] = yield* runsOf(threadId);
      assert.equal(cutRun?.status, "cancelled");

      const [held1] = yield* agentSend(threadId, "ceiling-held-1", true);
      const [held2] = yield* agentSend(threadId, "ceiling-held-2", true);
      assert.equal(held1?.queueHeldByRepoCap, true);
      assert.equal(held2?.queueHeldByRepoCap, true);

      // Simulate the thread being above the ceiling (e.g. ceiling lowered after enqueue).
      const { thread } = yield* orchestrator.getThreadRecords(threadId, []);
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:raise-behind-policy:restart-cut-ceiling"),
            type: "thread.runtime-mode-updated",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: { ...thread, runtimeMode: "full-access" },
          },
        ],
      });

      // Slot opens: ceiling must block revival and leave both sends held with backoff.
      slots.free = 1;
      yield* queue.queueChanged;
      assert.equal(attempts.length, 1);

      const blocked = yield* runsOf(threadId);
      assert.equal(
        blocked.find((run) => run.id === cutRun!.id)?.status,
        "cancelled",
        "restart-cut run must stay cancelled above runtime-mode ceiling",
      );
      assert.equal(blocked.find((run) => run.id === held1!.id)?.queueHeldByRepoCap, true);
      assert.equal(blocked.find((run) => run.id === held2!.id)?.queueHeldByRepoCap, true);

      // Normal backoff prevents immediately retrying the blocked thread.
      slots.free = 1;
      yield* queue.queueChanged;
      assert.equal(attempts.length, 1);

      // Lowering the thread mode back under the ceiling and advancing past backoff lets revival
      // proceed and unholds both sends.
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("command:mode:lower-for-ceiling"),
        threadId,
        runtimeMode: "auto-accept-edits",
      });
      yield* TestClock.adjust("5 minutes");
      slots.free = 1;
      yield* queue.queueChanged;
      assert.equal(attempts.length, 2);

      const afterLower = yield* runsOf(threadId);
      assert.equal(afterLower.find((run) => run.id === cutRun!.id)?.status, "starting");
      assert.equal(afterLower.find((run) => run.id === held1!.id)?.queueHeldByRepoCap, undefined);
      assert.equal(afterLower.find((run) => run.id === held2!.id)?.queueHeldByRepoCap, undefined);
    }).pipe(Effect.provide(layerCeilingTest));
  },
);

it.effect(
  "slot admission preserves cross-thread oldest-request priority and honors queue reorder within the thread",
  () => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const queue = yield* RepoCapWakeQueue.make;

      const thread1Id = yield* createIdleThread("reorder-thread-1");
      const thread2Id = yield* createIdleThread("reorder-thread-2");

      // Send A on thread 1 at t=0, send C on thread 2 at t=1s, send B on thread 1 at t=2s.
      const [runA] = yield* agentSend(thread1Id, "reorder-a", true);
      yield* TestClock.adjust("1 second");
      const [runC] = yield* agentSend(thread2Id, "reorder-c", true);
      yield* TestClock.adjust("1 second");
      const [runB] = yield* agentSend(thread1Id, "reorder-b", true);
      assert.isDefined(runA);
      assert.isDefined(runB);
      assert.isDefined(runC);

      // Reorder B ahead of A on thread 1.
      yield* orchestrator.dispatch({
        type: "queued-run.reorder",
        commandId: CommandId.make("command:reorder:b-before-a"),
        threadId: thread1Id,
        runId: runB.id,
        beforeRunId: runA.id,
      });

      // Open one slot: thread 1 still wins over thread 2 (A is older than C), and within thread 1
      // B starts instead of A because B was moved first in delivery order.
      slots.free = 1;
      yield* queue.queueChanged;

      const t1AfterFirst = yield* runsOf(thread1Id);
      const t2AfterFirst = yield* runsOf(thread2Id);
      assert.equal(
        t1AfterFirst.find((run) => run.id === runB.id)?.status,
        "starting",
        "reordered run B must start ahead of run A",
      );
      assert.equal(t1AfterFirst.find((run) => run.id === runB.id)?.queueHeldByRepoCap, undefined);
      assert.equal(t1AfterFirst.find((run) => run.id === runA.id)?.status, "queued");
      assert.equal(t1AfterFirst.find((run) => run.id === runA.id)?.queueHeldByRepoCap, true);
      assert.equal(t2AfterFirst.find((run) => run.id === runC.id)?.status, "queued");
      assert.equal(t2AfterFirst.find((run) => run.id === runC.id)?.queueHeldByRepoCap, true);
      assert.isTrue(yield* queue.isWaiting);

      // Finish B on thread 1 and open another slot: A must admit immediately (no bogus backoff).
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("command:interrupt:reorder-b"),
        threadId: thread1Id,
        runId: runB.id,
      });
      slots.free = 1;
      yield* queue.queueChanged;

      const t1AfterSecond = yield* runsOf(thread1Id);
      assert.equal(
        t1AfterSecond.find((run) => run.id === runA.id)?.status,
        "starting",
        "run A must admit on the next slot without bogus backoff",
      );
      assert.equal(t1AfterSecond.find((run) => run.id === runA.id)?.queueHeldByRepoCap, undefined);
    }).pipe(Effect.provide(Layer.merge(layerTest, layerAdmission(slots, attempts))));
  },
);

it.effect(
  "a capability lookup error when admitting a reordered repo-cap send fails the selected run instead of an unrelated unheld run",
  () => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    let failCapabilities = false;
    const flakyAdapter = {
      ...adapter,
      getCapabilities: () =>
        failCapabilities
          ? Effect.fail(new ProviderAdapter.ProviderAdapterCapabilitiesError({ driver }))
          : Effect.succeed(CodexProviderCapabilitiesV2),
    } as ProviderAdapter.ProviderAdapterV2["Service"];
    const layerDb = SqlitePersistence.layerMemory;
    const layerRep = ProviderReplayHarness.layerWithRegistry(
      { name: "repo-cap-capability-error" },
      ProviderAdapterRegistry.layerFromAdapters([flakyAdapter]),
      { databaseLayer: layerDb, runEffectWorker: false },
    );
    const layerFlaky = Layer.mergeAll(
      layerDb,
      ProjectionStore.layer.pipe(Layer.provide(layerDb)),
      layerRep,
      layerAdmission(slots, attempts),
    ).pipe(Layer.provideMerge(UpdateDrain.layer));

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const queue = yield* RepoCapWakeQueue.make;

      const threadId = yield* createIdleThread("reorder-capability-error");
      const [runA] = yield* agentSend(threadId, "cap-err-a", true);
      yield* TestClock.adjust("1 second");
      const [runB] = yield* agentSend(threadId, "cap-err-b", true);
      yield* TestClock.adjust("1 second");
      const [runUnheld] = yield* agentSend(threadId, "cap-err-unheld", true);
      assert.isDefined(runA);
      assert.isDefined(runB);
      assert.isDefined(runUnheld);

      // Make runUnheld an unrelated unheld queued run at the back of the queue, and reorder B ahead of A.
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:cap-err:unhold-third"),
            type: "run.updated",
            threadId,
            runId: runUnheld.id,
            providerInstanceId: runUnheld.providerInstanceId,
            occurredAt: yield* DateTime.now,
            payload: (() => {
              const { queueHeldByRepoCap: _drop, ...rest } = runUnheld;
              return { ...rest, queueHeld: false };
            })(),
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "queued-run.reorder",
        commandId: CommandId.make("command:reorder:cap-err-b-before-a"),
        threadId,
        runId: runB.id,
        beforeRunId: runA.id,
      });

      // Force capability lookup failure during admission of reordered B.
      failCapabilities = true;
      slots.free = 1;
      yield* queue.queueChanged;

      const afterError = yield* runsOf(threadId);
      assert.equal(
        afterError.find((run) => run.id === runB.id)?.status,
        "failed",
        "reordered run B must be marked failed when its start errors",
      );
      assert.equal(afterError.find((run) => run.id === runB.id)?.queueHeldByRepoCap, undefined);
      assert.equal(
        afterError.find((run) => run.id === runUnheld.id)?.status,
        "queued",
        "unrelated unheld queued run must not be marked failed",
      );
      assert.equal(afterError.find((run) => run.id === runA.id)?.status, "queued");
    }).pipe(Effect.provide(layerFlaky));
  },
);

it.effect(
  "a reordered run that finishes between dispatch and the wake queue read does not put the older held send into backoff",
  () => {
    const slots = { free: 0 };
    const attempts: Array<ThreadId | undefined> = [];
    return Effect.gen(function* () {
      const realOrchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* createIdleThread("reorder-fast-finish-race");

      const [runA] = yield* agentSend(threadId, "fast-race-a", true);
      yield* TestClock.adjust("1 second");
      const [runB] = yield* agentSend(threadId, "fast-race-b", true);
      assert.isDefined(runA);
      assert.isDefined(runB);

      yield* realOrchestrator.dispatch({
        type: "queued-run.reorder",
        commandId: CommandId.make("command:reorder:fast-race-b-before-a"),
        threadId,
        runId: runB.id,
        beforeRunId: runA.id,
      });

      // Intercept the first run.repo-cap-admit and interrupt B immediately after dispatch returns,
      // before RepoCapWakeQueue.admit reads threadRuns.
      let intercepted = false;
      const racingOrchestrator: Orchestrator.OrchestratorV2["Service"] = {
        ...realOrchestrator,
        dispatch: (command) =>
          Effect.gen(function* () {
            const result = yield* realOrchestrator.dispatch(command);
            if (
              !intercepted &&
              command.type === "run.repo-cap-admit" &&
              command.threadId === threadId
            ) {
              intercepted = true;
              yield* realOrchestrator.dispatch({
                type: "run.interrupt",
                commandId: CommandId.make("command:interrupt:fast-race-b-mid-admit"),
                threadId,
                runId: runB.id,
              });
            }
            return result;
          }),
      };

      const queue = yield* RepoCapWakeQueue.make.pipe(
        Effect.provideService(Orchestrator.OrchestratorV2, racingOrchestrator),
      );

      // First sweep admits reordered B, which finishes before admit reads threadRuns.
      slots.free = 1;
      yield* queue.queueChanged;
      assert.isTrue(intercepted);

      const afterFirst = yield* runsOf(threadId);
      assert.equal(afterFirst.find((run) => run.id === runB.id)?.status, "interrupted");
      assert.equal(afterFirst.find((run) => run.id === runA.id)?.status, "queued");
      assert.equal(afterFirst.find((run) => run.id === runA.id)?.queueHeldByRepoCap, true);

      // Immediate second sweep (without advancing TestClock 5 minutes) must admit A with no backoff.
      slots.free = 1;
      yield* queue.queueChanged;

      const afterSecond = yield* runsOf(threadId);
      assert.equal(
        afterSecond.find((run) => run.id === runA.id)?.status,
        "starting",
        "run A must not be put into 5-minute backoff when reordered run B finished before admit read projection",
      );
      assert.equal(afterSecond.find((run) => run.id === runA.id)?.queueHeldByRepoCap, undefined);
    }).pipe(Effect.provide(Layer.merge(layerTest, layerAdmission(slots, attempts))));
  },
);
