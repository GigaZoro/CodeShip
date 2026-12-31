import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  SpawnScopeKey,
  type OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { limitRecoveryDeclined } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as UpdateDrain from "../cloud/updateDrain.ts";
import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { deliverContextHandoffs } from "./ContextHandoffDelivery.ts";
import * as AccountRouting from "./AccountRouting.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { backgroundWorkStoppedNoticeId } from "./RestartBackgroundNote.ts";
import {
  ABORT_RECOVERY_WINDOW_MS,
  abortDisposition,
  abortNotification,
  storedGuardRequest,
} from "./RunAbort.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import {
  classifyRecoverySend,
  countRecoveryResumesForDemand,
  demandKeyForRun,
  evaluateRecoveryResumeGuard,
  evaluateRecoveryScarcity,
  LOCKOUT_SPILLOVER_REMAINING_PERCENT_THRESHOLD,
  MAX_AUTOMATIC_RESUMES_PER_DEMAND,
  SCARCITY_REMAINING_PERCENT_THRESHOLD,
  threadStartedByUser,
} from "./RecoveryResumeGuard.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import * as NetworkRecoveryWorker from "./NetworkRecoveryWorker.ts";
import { NetworkProbe } from "./NetworkProbe.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import { limitRecoveryCommand } from "./LimitRecoveryDecision.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");

const CLAUDE_A = ProviderInstanceId.make("claudeAgent");
const CODEX_A = ProviderInstanceId.make("codex");
const ANTIGRAVITY_A = ProviderInstanceId.make("antigravity");
const ANTIGRAVITY_B = ProviderInstanceId.make("antigravity_b");
const CLAUDE_B = ProviderInstanceId.make("claude_b");

const T0 = DateTime.makeUnsafe("2026-12-08T10:00:00.000Z");
const T0_MS = DateTime.toEpochMillis(T0);

function makeProvider(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly remainingPercent?: number;
  readonly usageAllowed?: boolean;
  readonly resetAt?: string;
  readonly now?: DateTime.Utc;
}): ServerProvider {
  const now = input.now ?? T0;
  const checkedAt = DateTime.formatIso(now);
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    displayName: input.instanceId,
    enabled: true,
    status: "ready",
    installed: true,
    version: "test",
    auth: { status: "authenticated" },
    checkedAt,
    slashCommands: [],
    skills: [],
    models: [
      {
        slug: input.model,
        name: input.model,
        isCustom: false,
        capabilities: null,
      },
    ],
    ...(input.remainingPercent !== undefined || input.usageAllowed !== undefined
      ? {
          usageLimits: {
            checkedAt,
            ...(input.usageAllowed === undefined ? {} : { usageAllowed: input.usageAllowed }),
            windows:
              input.remainingPercent === undefined
                ? []
                : [
                    {
                      id: "weekly",
                      kind: "weekly",
                      label: "Weekly",
                      scope: "account",
                      usedPercent: Math.max(0, Math.min(100, 100 - input.remainingPercent)),
                      resetsAt: input.resetAt ?? DateTime.formatIso(DateTime.add(now, { days: 3 })),
                      observedAt: checkedAt,
                    },
                  ],
          },
        }
      : {}),
  };
}

function makeFakeAdapter(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly cwd: string;
  readonly supportsSteeringByInterruptRestart?: boolean;
  readonly turns: Array<{
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
    readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
  }>;
}): ProviderAdapter.ProviderAdapterV2["Service"] {
  let threadCounter = 0;
  const capabilities =
    input.supportsSteeringByInterruptRestart === true
      ? {
          ...ClaudeProviderCapabilitiesV2,
          turns: {
            ...ClaudeProviderCapabilitiesV2.turns,
            supportsSteeringByInterruptRestart: true,
          },
        }
      : ClaudeProviderCapabilitiesV2;
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        return {
          instanceId: input.instanceId,
          driver: input.driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession: {
            id: sessionInput.providerSessionId,
            driver: input.driver,
            providerInstanceId: input.instanceId,
            status: "ready",
            cwd: input.cwd,
            model: input.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) => {
            threadCounter += 1;
            return Effect.succeed({
              id: ProviderThreadId.make(
                `provider-thread:${input.instanceId}:${threadId}:${threadCounter}`,
              ),
              driver: input.driver,
              providerInstanceId: input.instanceId,
              providerSessionId: sessionInput.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: input.driver,
                nativeId: `native:${input.instanceId}:${threadId}:${threadCounter}`,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            });
          },
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              input.turns.push({
                instanceId: input.instanceId,
                driver: input.driver,
                turn,
                events,
              });
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver: input.driver,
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
}

function makeMultiProviderHarness(
  name: string,
  initialProviders: ReadonlyArray<ServerProvider>,
  options?: {
    readonly supportsSteeringByInterruptRestart?: boolean;
    readonly wrapProjectionStore?: (
      store: ProjectionStore.ProjectionStoreV2Shape,
    ) => ProjectionStore.ProjectionStoreV2Shape;
    readonly wrapEffectOutbox?: (
      outbox: EffectOutbox.EffectOutboxV2Shape,
    ) => EffectOutbox.EffectOutboxV2Shape;
    readonly wrapWorkspaceFoldersProjectStore?: (
      store: ProjectStore.ProjectStoreV2["Service"],
    ) => ProjectStore.ProjectStoreV2["Service"];
    readonly continueThreadsAfterServerUpdate?: boolean;
  },
) {
  return Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(name);
    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(initialProviders);
    const turns: Array<{
      readonly instanceId: ProviderInstanceId;
      readonly driver: ProviderDriverKind;
      readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
      readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
    }> = [];
    const adapters = new Map<ProviderInstanceId, ProviderAdapter.ProviderAdapterV2["Service"]>([
      [
        CLAUDE_A,
        makeFakeAdapter({
          instanceId: CLAUDE_A,
          driver: CLAUDE_DRIVER,
          model: "claude-opus-4-6",
          cwd,
          ...(options?.supportsSteeringByInterruptRestart === true
            ? { supportsSteeringByInterruptRestart: true }
            : {}),
          turns,
        }),
      ],
      [
        CODEX_A,
        makeFakeAdapter({
          instanceId: CODEX_A,
          driver: CODEX_DRIVER,
          model: "gpt-5.4",
          cwd,
          turns,
        }),
      ],
      [
        ANTIGRAVITY_A,
        makeFakeAdapter({
          instanceId: ANTIGRAVITY_A,
          driver: ANTIGRAVITY_DRIVER,
          model: "gemini-4-neon",
          cwd,
          turns,
        }),
      ],
      [
        ANTIGRAVITY_B,
        makeFakeAdapter({
          instanceId: ANTIGRAVITY_B,
          driver: ANTIGRAVITY_DRIVER,
          model: "gemini-4-neon",
          cwd,
          turns,
        }),
      ],
    ]);
    const layerAdapters = Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
      get: (id) => {
        const adapter = adapters.get(id);
        return adapter === undefined
          ? Effect.fail(
              new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId: id }),
            )
          : Effect.succeed(adapter);
      },
      list: () => Effect.succeed(Array.from(adapters.keys())),
      getMetadata: (id) => {
        const adapter = adapters.get(id);
        return adapter === undefined
          ? Effect.fail(
              new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId: id }),
            )
          : Effect.succeed({
              driver: adapter.driver,
              continuationKey: `${adapter.driver}:instance:${id}`,
              enabled: true,
              capabilities: ClaudeProviderCapabilitiesV2,
            });
      },
    });
    const layerProviderRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Ref.get(providersRef),
      streamChanges: Stream.never,
    });
    const layerDatabase = SqlitePersistence.layerMemory;
    const layerOrchestrator = ProviderReplayHarness.layerWithRegistry({ name }, layerAdapters, {
      databaseLayer: layerDatabase,
      providerRegistry: layerProviderRegistry,
      runEffectWorker: false,
      inMemoryCheckpoints: true,
      ...(options?.wrapProjectionStore === undefined
        ? {}
        : { wrapProjectionStore: options.wrapProjectionStore }),
      ...(options?.wrapEffectOutbox === undefined
        ? {}
        : { wrapEffectOutbox: options.wrapEffectOutbox }),
      ...(options?.wrapWorkspaceFoldersProjectStore === undefined
        ? {}
        : { wrapWorkspaceFoldersProjectStore: options.wrapWorkspaceFoldersProjectStore }),
      ...(options?.continueThreadsAfterServerUpdate === undefined
        ? {}
        : { continueThreadsAfterServerUpdate: options.continueThreadsAfterServerUpdate }),
    });
    // The gate's tests make their own repositories; the harness keeps its Git to itself.
    const layerGit = GitVcsDriver.layer.pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-resume-gate-git-" })),
    );
    const layer = Layer.mergeAll(layerOrchestrator, layerDatabase, layerGit).pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(NodeCrypto.layer),
    );
    return { cwd, turns, providersRef, layer };
  });
}

function makeStubThread(
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread {
  return {
    id: ThreadId.make("thread:stub"),
    projectId: ProjectId.make("project:stub"),
    title: "Stub",
    providerInstanceId: CLAUDE_A,
    modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    historyOrigin: "v2",
    lineage: { parentThreadId: null, relationshipToParent: "root" },
    forkedFrom: null,
    delegatedFrom: null,
    workflowRun: null,
    launchedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: T0,
    updatedAt: T0,
    archivedAt: null,
    deletedAt: null,
    lastVisitedAt: null,
    settledOverride: null,
    settledAt: null,
    settledReason: null,
    unsettledAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    snoozedUntil: null,
    snoozedAt: null,
    limitRecovery: null,
    ...overrides,
  } as OrchestrationV2AppThread;
}

describe("RecoveryResumeGuard pure policy", () => {
  it("classifies recovery-origin sends and excludes user, delegator, scheduled, and restart sends", () => {
    const threadId = ThreadId.make("thread:classify");
    const parentThreadId = ThreadId.make("thread:parent");
    const failedRun: OrchestrationV2Run = {
      id: RunId.make("run:1"),
      threadId,
      ordinal: 1,
      providerInstanceId: CLAUDE_A,
      modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
      providerThreadId: null,
      userMessageId: MessageId.make("msg:1"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "failed",
      requestedAt: T0,
      startedAt: T0,
      completedAt: T0,
      checkpointId: null,
      contextHandoffId: null,
    };
    const thread = makeStubThread({
      id: threadId,
      lineage: {
        parentThreadId,
        rootThreadId: parentThreadId,
        relationshipToParent: "subagent",
      },
    });
    const baseCommand = {
      type: "message.dispatch" as const,
      commandId: CommandId.make("cmd:1"),
      threadId,
      messageId: MessageId.make("msg:2"),
      text: "Continue",
      attachments: [],
      dispatchMode: { type: "start_immediately" as const },
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
    };

    assert.equal(
      classifyRecoverySend({
        command: { ...baseCommand, usageLimitContinuationOfRunId: failedRun.id },
        projection: { thread, runs: [failedRun] },
        hasDelegatedCompletion: false,
      })?.kind,
      "usage_limit",
    );
    assert.equal(
      classifyRecoverySend({
        command: { ...baseCommand, automaticContinuationOfRunId: failedRun.id },
        projection: { thread, runs: [failedRun] },
        hasDelegatedCompletion: false,
      })?.kind,
      "automatic",
    );
    assert.equal(
      classifyRecoverySend({
        command: { ...baseCommand, manualContinuationOfRunId: failedRun.id },
        projection: { thread, runs: [failedRun] },
        hasDelegatedCompletion: false,
      })?.kind,
      "external_agent",
    );
    assert.deepEqual(
      classifyRecoverySend({
        command: baseCommand,
        projection: { thread, runs: [failedRun] },
        hasDelegatedCompletion: false,
      }),
      { kind: "external_agent", targetRunId: failedRun.id, explicitContinuation: false },
    );
    assert.isNull(
      classifyRecoverySend({
        command: {
          ...baseCommand,
          manualContinuationOfRunId: failedRun.id,
          createdBy: "user",
          creationSource: "web",
        },
        projection: { thread, runs: [failedRun] },
        hasDelegatedCompletion: false,
      }),
    );
    assert.isNull(
      classifyRecoverySend({
        command: { ...baseCommand, senderThreadId: parentThreadId },
        projection: { thread, runs: [failedRun] },
        hasDelegatedCompletion: false,
      }),
    );
    assert.isNull(
      classifyRecoverySend({
        command: { ...baseCommand, scheduledTaskId: ScheduledTaskId.make("task:1") },
        projection: { thread, runs: [failedRun] },
        hasDelegatedCompletion: false,
      }),
    );
    assert.isNull(
      classifyRecoverySend({
        command: { ...baseCommand, restartContinuationOfRunId: failedRun.id },
        projection: { thread, runs: [failedRun] },
        hasDelegatedCompletion: false,
      }),
    );
    assert.isNull(
      classifyRecoverySend({
        command: baseCommand,
        projection: { thread, runs: [{ ...failedRun, status: "completed" }] },
        hasDelegatedCompletion: false,
      }),
    );
  });

  it("caps automatic resumes at one per (threadId, demandId) and enforces same-instance reset backoff", () => {
    const threadId = ThreadId.make("thread:cap");
    const demandA = `demand:${"a".repeat(64)}`;
    const demandB = `demand:${"b".repeat(64)}`;
    const thread = makeStubThread({ id: threadId });
    const run1: OrchestrationV2Run = {
      id: RunId.make("run:1"),
      threadId,
      ordinal: 1,
      demandId: demandA,
      providerInstanceId: CLAUDE_A,
      modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
      providerThreadId: null,
      userMessageId: MessageId.make("msg:1"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "failed",
      requestedAt: T0,
      startedAt: T0,
      completedAt: T0,
      checkpointId: null,
      contextHandoffId: null,
    };
    const run2: OrchestrationV2Run = {
      ...run1,
      id: RunId.make("run:2"),
      ordinal: 2,
      userMessageId: MessageId.make("msg:2"),
      usageLimitContinuationOfRunId: run1.id,
      recoveryOrigin: true,
    };
    const run3OtherDemand: OrchestrationV2Run = {
      ...run1,
      id: RunId.make("run:3"),
      ordinal: 3,
      demandId: demandB,
      userMessageId: MessageId.make("msg:3"),
    };
    const resetFuture = DateTime.formatIso(DateTime.add(T0, { hours: 2 }));

    const backoff = evaluateRecoveryResumeGuard({
      projection: { thread, runs: [run1], messages: [] },
      targetRun: run1,
      targetInstanceId: CLAUDE_A,
      targetFailureClass: "usage_limit",
      targetResetAt: resetFuture,
      nowMs: T0_MS,
    });
    assert.equal(backoff.kind, "backoff");
    if (backoff.kind === "backoff") {
      assert.equal(backoff.notBeforeMs, Date.parse(resetFuture));
    }

    assert.equal(
      evaluateRecoveryResumeGuard({
        projection: { thread, runs: [run1], messages: [] },
        targetRun: run1,
        targetInstanceId: ANTIGRAVITY_A,
        targetFailureClass: "usage_limit",
        targetResetAt: resetFuture,
        nowMs: T0_MS,
      }).kind,
      "allow",
    );
    assert.equal(
      evaluateRecoveryResumeGuard({
        projection: { thread, runs: [run1], messages: [] },
        targetRun: run1,
        targetInstanceId: CLAUDE_A,
        targetFailureClass: "usage_limit",
        targetResetAt: resetFuture,
        nowMs: Date.parse(resetFuture),
      }).kind,
      "allow",
    );

    assert.equal(
      countRecoveryResumesForDemand({ thread, runs: [run1, run2], messages: [] }, demandA),
      1,
    );
    assert.equal(demandKeyForRun(run2, { runs: [run1, run2], messages: [] }), demandA);
    const routingRetry = {
      ...run1,
      id: RunId.make("run:routing-retry"),
      ordinal: 3,
      restartContinuationOfRunId: run2.id,
      automaticContinuationOfRunId: run2.id,
      abort: { cause: { kind: "provider_fault", code: "transport_error" }, inFlightAtAbort: 0 },
    } as const;
    assert.equal(
      countRecoveryResumesForDemand({ thread, runs: [run1, routingRetry], messages: [] }, demandA),
      0,
    );
    assert.equal(
      evaluateRecoveryResumeGuard({
        projection: { thread, runs: [run1, run2, routingRetry], messages: [] },
        targetRun: routingRetry,
        targetInstanceId: CLAUDE_A,
        targetFailureClass: "transport_error",
        targetResetAt: undefined,
        nowMs: T0_MS,
      }).kind,
      "cap_reached",
    );
    const capped = evaluateRecoveryResumeGuard({
      projection: { thread, runs: [run1, run2], messages: [] },
      targetRun: run2,
      targetInstanceId: ANTIGRAVITY_A,
      targetFailureClass: "usage_limit",
      targetResetAt: resetFuture,
      nowMs: Date.parse(resetFuture),
    });
    assert.deepEqual(capped, {
      kind: "cap_reached",
      demandKey: demandA,
      priorResumes: 1,
      maxResumes: MAX_AUTOMATIC_RESUMES_PER_DEMAND,
    });

    assert.equal(
      evaluateRecoveryResumeGuard({
        projection: { thread, runs: [run1, run2, run3OtherDemand], messages: [] },
        targetRun: run3OtherDemand,
        targetInstanceId: ANTIGRAVITY_A,
        targetFailureClass: "usage_limit",
        targetResetAt: resetFuture,
        nowMs: T0_MS,
      }).kind,
      "allow",
    );
  });

  it("resets the automatic resume budget after a completed run in the same demand", () => {
    const threadId = ThreadId.make("thread:post-completion-cap");
    const demandA = `demand:${"a".repeat(64)}`;
    const demandB = `demand:${"b".repeat(64)}`;
    const thread = makeStubThread({ id: threadId, createdBy: "agent" });
    const makeRun = (
      ordinal: number,
      overrides: Partial<OrchestrationV2Run> = {},
    ): OrchestrationV2Run => ({
      id: RunId.make(`run:${ordinal}`),
      threadId,
      ordinal,
      demandId: demandA,
      providerInstanceId: CLAUDE_A,
      modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
      providerThreadId: null,
      userMessageId: MessageId.make(`msg:${ordinal}`),
      rootNodeId: null,
      activeAttemptId: null,
      status: "completed",
      requestedAt: T0,
      startedAt: T0,
      completedAt: T0,
      checkpointId: null,
      contextHandoffId: null,
      ...overrides,
    });

    // Explicit demandId: earlier recovery completed, later turn hits a usage limit.
    const r1Failed = makeRun(1, { status: "failed" });
    const r2Recovered = makeRun(2, {
      status: "completed",
      automaticContinuationOfRunId: r1Failed.id,
      recoveryOrigin: true,
    });
    const r3Completed = makeRun(3, { status: "completed" });
    const r4Failed = makeRun(4, { status: "failed" });
    const explicitRuns = [r1Failed, r2Recovered, r3Completed, r4Failed];
    assert.equal(
      countRecoveryResumesForDemand({ thread, runs: explicitRuns, messages: [] }, demandA, 4),
      0,
      "completed runs in the demand must reset the automatic resume budget for later turns",
    );
    assert.equal(
      evaluateRecoveryResumeGuard({
        projection: { thread, runs: explicitRuns, messages: [] },
        targetRun: r4Failed,
        targetInstanceId: CLAUDE_B,
        targetFailureClass: "usage_limit",
        targetResetAt: DateTime.formatIso(DateTime.add(T0, { hours: 2 })),
        nowMs: T0_MS,
      }).kind,
      "allow",
      "a later usage-limit stop after completed runs must be allowed to fail over",
    );

    // Consecutive unrecovered failure in the new episode still hits cap_reached at 1/1.
    const r5FailedRecovery = makeRun(5, {
      status: "failed",
      providerInstanceId: CLAUDE_B,
      automaticContinuationOfRunId: r4Failed.id,
      recoveryOrigin: true,
    });
    assert.equal(
      evaluateRecoveryResumeGuard({
        projection: { thread, runs: [...explicitRuns, r5FailedRecovery], messages: [] },
        targetRun: r5FailedRecovery,
        targetInstanceId: ANTIGRAVITY_A,
        targetFailureClass: "usage_limit",
        targetResetAt: DateTime.formatIso(DateTime.add(T0, { hours: 2 })),
        nowMs: T0_MS,
      }).kind,
      "cap_reached",
    );

    // Failed earlier recovery followed by completed runs still allows a later failure to recover.
    const d1Failed = makeRun(1, { status: "failed" });
    const d2FailedRecovery = makeRun(2, {
      status: "failed",
      automaticContinuationOfRunId: d1Failed.id,
      recoveryOrigin: true,
    });
    const d3Completed = makeRun(3, { status: "completed" });
    const d4Failed = makeRun(4, { status: "failed" });
    assert.equal(
      evaluateRecoveryResumeGuard({
        projection: {
          thread,
          runs: [d1Failed, d2FailedRecovery, d3Completed, d4Failed],
          messages: [],
        },
        targetRun: d4Failed,
        targetInstanceId: CLAUDE_B,
        targetFailureClass: "usage_limit",
        targetResetAt: DateTime.formatIso(DateTime.add(T0, { hours: 2 })),
        nowMs: T0_MS,
      }).kind,
      "allow",
    );

    // Control: a completed run in a different demand does not reset demandA's cap.
    const otherDemandCompleted = makeRun(3, { status: "completed", demandId: demandB });
    assert.equal(
      evaluateRecoveryResumeGuard({
        projection: {
          thread,
          runs: [d1Failed, d2FailedRecovery, otherDemandCompleted],
          messages: [],
        },
        targetRun: d2FailedRecovery,
        targetInstanceId: CLAUDE_B,
        targetFailureClass: "usage_limit",
        targetResetAt: DateTime.formatIso(DateTime.add(T0, { hours: 2 })),
        nowMs: T0_MS,
      }).kind,
      "cap_reached",
    );

    // Legacy null-demandId server-wake chain (like mcp:launch threads): earlier recovery completed,
    // later server-wake turn fails -> allowed, while stale targeting of the earlier stop stays capped.
    const makeNullDemandRun = (
      ordinal: number,
      overrides: Partial<OrchestrationV2Run> = {},
    ): OrchestrationV2Run => ({
      ...makeRun(ordinal, overrides),
      demandId: null,
    });
    const n1 = makeNullDemandRun(1, { status: "completed" });
    const n2 = makeNullDemandRun(2, { status: "failed" });
    const n3 = makeNullDemandRun(3, {
      status: "completed",
      automaticContinuationOfRunId: n2.id,
      recoveryOrigin: true,
    });
    const n4 = makeNullDemandRun(4, { status: "completed" });
    const n5 = makeNullDemandRun(5, { status: "failed" });
    const nullDemandMessages: ReadonlyArray<OrchestrationV2ConversationMessage> = [
      {
        id: n1.userMessageId,
        threadId,
        runId: n1.id,
        nodeId: null,
        role: "user",
        text: "Initial launch",
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "mcp",
        createdAt: T0,
        updatedAt: T0,
      },
      ...[n2, n3, n4, n5].map((r) => ({
        id: r.userMessageId,
        threadId,
        runId: r.id,
        nodeId: null,
        role: "user" as const,
        text: `Server wake ${r.ordinal}`,
        attachments: [],
        streaming: false,
        createdBy: "agent" as const,
        creationSource: "server" as const,
        createdAt: T0,
        updatedAt: T0,
      })),
    ];
    const nullDemandProjection = {
      thread,
      runs: [n1, n2, n3, n4, n5],
      messages: nullDemandMessages,
    };
    assert.equal(
      evaluateRecoveryResumeGuard({
        projection: nullDemandProjection,
        targetRun: n5,
        targetInstanceId: CLAUDE_B,
        targetFailureClass: "usage_limit",
        targetResetAt: DateTime.formatIso(DateTime.add(T0, { hours: 2 })),
        nowMs: T0_MS,
      }).kind,
      "allow",
    );
    assert.equal(
      evaluateRecoveryResumeGuard({
        projection: nullDemandProjection,
        targetRun: n2,
        targetInstanceId: CLAUDE_B,
        targetFailureClass: "usage_limit",
        targetResetAt: DateTime.formatIso(DateTime.add(T0, { hours: 2 })),
        nowMs: T0_MS,
      }).kind,
      "cap_reached",
    );

    // Queued recovery run with ordinal > targetRun.ordinal in the new episode still hits cap_reached.
    const n6QueuedRecovery = makeNullDemandRun(6, {
      status: "queued",
      startedAt: null,
      completedAt: null,
      automaticContinuationOfRunId: n5.id,
      recoveryOrigin: true,
    });
    assert.equal(
      evaluateRecoveryResumeGuard({
        projection: {
          thread,
          runs: [...nullDemandProjection.runs, n6QueuedRecovery],
          messages: [
            ...nullDemandMessages,
            {
              id: n6QueuedRecovery.userMessageId,
              threadId,
              runId: n6QueuedRecovery.id,
              nodeId: null,
              role: "user",
              text: "Queued failover",
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "server",
              createdAt: T0,
              updatedAt: T0,
            },
          ],
        },
        targetRun: n5,
        targetInstanceId: CLAUDE_B,
        targetFailureClass: "usage_limit",
        targetResetAt: DateTime.formatIso(DateTime.add(T0, { hours: 2 })),
        nowMs: T0_MS,
      }).kind,
      "cap_reached",
    );

    // Long 300-run multi-demand null-demandId history resolves cleanly and allows post-completion failover.
    const longRuns: OrchestrationV2Run[] = [];
    const longMessages: OrchestrationV2ConversationMessage[] = [];
    for (let ordinal = 1; ordinal <= 300; ordinal += 1) {
      const isRoot = ordinal === 1 || ordinal === 151;
      const status = ordinal === 36 || ordinal === 299 ? "failed" : "completed";
      const run = makeNullDemandRun(ordinal, {
        status,
        ...(ordinal === 37 || ordinal === 180
          ? { automaticContinuationOfRunId: RunId.make(`run:${ordinal - 1}`), recoveryOrigin: true }
          : {}),
      });
      longRuns.push(run);
      longMessages.push({
        id: run.userMessageId,
        threadId,
        runId: run.id,
        nodeId: null,
        role: "user",
        text: isRoot ? `Root ${ordinal}` : `Wake ${ordinal}`,
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: isRoot ? "mcp" : "server",
        createdAt: T0,
        updatedAt: T0,
      });
    }
    assert.equal(
      evaluateRecoveryResumeGuard({
        projection: { thread, runs: longRuns, messages: longMessages },
        targetRun: longRuns[298]!,
        targetInstanceId: CLAUDE_B,
        targetFailureClass: "usage_limit",
        targetResetAt: DateTime.formatIso(DateTime.add(T0, { hours: 2 })),
        nowMs: T0_MS,
      }).kind,
      "allow",
    );
  });

  const weeklyStream = (remainingPercent: number): ServerProvider => {
    const provider = makeProvider({
      instanceId: CLAUDE_A,
      driver: CLAUDE_DRIVER,
      model: "claude-opus-4-6",
      remainingPercent,
      resetAt: DateTime.formatIso(DateTime.add(T0, { days: 7 })),
    });
    return { ...provider, usageLimits: { ...provider.usageLimits!, streamOnly: true } };
  };

  it("keeps plan refusals separate from API-only refusals during recovery", () => {
    const refusal = {
      refusedAt: DateTime.formatIso(T0),
      resetAt: DateTime.formatIso(DateTime.add(T0, { hours: 1 })),
    };
    const decide = (apiCredit: boolean, planOnly: true | undefined) =>
      evaluateRecoveryScarcity({
        planOnly,
        providers: [weeklyStream(98)],
        targetInstanceId: CLAUDE_A,
        targetModel: "claude-opus-4-6",
        sourceDriver: CLAUDE_DRIVER,
        startedByUser: false,
        nowMs: T0_MS,
        recordedLimits: new Map([
          [CLAUDE_A, [{ ...refusal, ...(apiCredit && { apiCredit: true as const }) }]],
        ]),
      });
    assert.equal(decide(false, true).reason, "target_usage_limited");
    assert.equal(decide(true, undefined).reason, "target_usage_limited");
    assert.equal(decide(true, true).kind, "allow");
  });

  it("does not defer a recovery on projected weekly consumption", () => {
    const decide = (target: ServerProvider, nowMs: number) =>
      evaluateRecoveryScarcity({
        planOnly: undefined,
        providers: [target],
        targetInstanceId: CLAUDE_A,
        targetModel: "claude-opus-4-6",
        sourceDriver: CLAUDE_DRIVER,
        startedByUser: false,
        nowMs,
        recordedLimits: new Map(),
      });
    const fourDaysLater = DateTime.toEpochMillis(DateTime.add(T0, { days: 4 }));
    // A turn is the only way to refresh this reading. Its routing estimate is below 15%.
    assert.equal(decide(weeklyStream(60), fourDaysLater).kind, "allow");
    const low = weeklyStream(12);
    const finalDay = {
      ...low,
      usageLimits: {
        ...low.usageLimits!,
        windows: [
          {
            ...low.usageLimits!.windows[0]!,
            resetsAt: DateTime.formatIso(DateTime.add(T0, { hours: 24 })),
          },
        ],
      },
    };
    assert.equal(decide(finalDay, T0_MS).kind, "allow");
    assert.equal(
      decide({ ...finalDay, usageLimits: { ...finalDay.usageLimits, usageAllowed: false } }, T0_MS)
        .kind,
      "defer",
    );
    assert.equal(
      decide(
        {
          ...finalDay,
          usageLimits: {
            ...finalDay.usageLimits,
            windows: [
              ...finalDay.usageLimits.windows,
              { ...finalDay.usageLimits.windows[0]!, id: "session", kind: "session" },
            ],
          },
        },
        T0_MS,
      ).kind,
      "defer",
    );
    assert.deepEqual(decide(low, T0_MS + 10 * 60_000), {
      kind: "defer",
      reason: "low_remaining_headroom",
      remainingPercent: 12,
    });
    assert.equal(decide(low, T0_MS + 10 * 60_000 + 1).kind, "allow");
    const spent = weeklyStream(0);
    assert.deepEqual(decide(spent, fourDaysLater), {
      kind: "defer",
      reason: "low_remaining_headroom",
      remainingPercent: 0,
    });
    assert.equal(
      decide(spent, DateTime.toEpochMillis(DateTime.add(T0, { days: 7 }))).kind,
      "allow",
    );
    assert.equal(
      decide(
        {
          ...spent,
          usageLimits: { ...spent.usageLimits!, usageAllowed: true },
        },
        T0_MS,
      ).kind,
      "allow",
    );
    const { resetsAt: _reset, ...withoutReset } = spent.usageLimits!.windows[0]!;
    const bounded = {
      ...spent,
      usageLimits: { ...spent.usageLimits!, windows: [withoutReset] },
    };
    const holdEnd = T0_MS + 5 * 60 * 60_000;
    assert.equal(decide(bounded, holdEnd - 1).kind, "defer");
    assert.equal(decide(bounded, holdEnd).kind, "allow");
  });

  it("requires actual exhaustion on a peer before deferring recovery spillover", () => {
    const now = DateTime.add(T0, { days: 4 });
    const target = makeProvider({
      instanceId: CODEX_A,
      driver: CODEX_DRIVER,
      model: "gpt-5.4",
      remainingPercent: 25,
      now,
    });
    const decide = (peer: ServerProvider) =>
      evaluateRecoveryScarcity({
        planOnly: undefined,
        providers: [peer, target],
        targetInstanceId: CODEX_A,
        targetModel: "gpt-5.4",
        sourceDriver: CLAUDE_DRIVER,
        startedByUser: false,
        nowMs: DateTime.toEpochMillis(now),
        recordedLimits: new Map(),
      });
    assert.equal(decide(weeklyStream(50)).kind, "allow");
    const spent = weeklyStream(0);
    assert.deepEqual(decide(spent), {
      kind: "defer",
      reason: "lockout_spillover_headroom",
      remainingPercent: 25,
    });
    assert.equal(
      decide({
        ...spent,
        usageLimits: { ...spent.usageLimits!, usageAllowed: true },
      }).kind,
      "allow",
    );
    assert.equal(
      decide({
        ...spent,
        usageLimits: {
          ...spent.usageLimits!,
          windows: [
            { ...spent.usageLimits!.windows[0]!, id: "monthly_spend", scope: "spending-cap" },
          ],
        },
      }).kind,
      "allow",
    );
  });

  it("defers unattended resumes under scarcity and exempts chats started by the user", () => {
    const scarceTarget = makeProvider({
      instanceId: ANTIGRAVITY_A,
      driver: ANTIGRAVITY_DRIVER,
      model: "gemini-4-neon",
      remainingPercent: SCARCITY_REMAINING_PERCENT_THRESHOLD,
    });
    const spilloverTarget = makeProvider({
      instanceId: ANTIGRAVITY_A,
      driver: ANTIGRAVITY_DRIVER,
      model: "gemini-4-neon",
      remainingPercent: LOCKOUT_SPILLOVER_REMAINING_PERCENT_THRESHOLD,
    });
    const limitedClaude = makeProvider({
      instanceId: CLAUDE_A,
      driver: CLAUDE_DRIVER,
      model: "claude-opus-4-6",
      remainingPercent: 0,
      usageAllowed: false,
    });

    assert.equal(
      evaluateRecoveryScarcity({
        planOnly: undefined,
        providers: [scarceTarget],
        targetInstanceId: ANTIGRAVITY_A,
        targetModel: "gemini-4-neon",
        sourceDriver: CLAUDE_DRIVER,
        startedByUser: false,
        nowMs: T0_MS,
        recordedLimits: new Map(),
      }).kind,
      "defer",
    );
    assert.deepEqual(
      evaluateRecoveryScarcity({
        planOnly: undefined,
        providers: [scarceTarget],
        targetInstanceId: ANTIGRAVITY_A,
        targetModel: "gemini-4-neon",
        sourceDriver: CLAUDE_DRIVER,
        startedByUser: true,
        nowMs: T0_MS,
        recordedLimits: new Map(),
      }),
      { kind: "allow", reason: "user_started_exempt" },
    );
    assert.deepEqual(
      evaluateRecoveryScarcity({
        planOnly: undefined,
        providers: [limitedClaude, spilloverTarget],
        targetInstanceId: ANTIGRAVITY_A,
        targetModel: "gemini-4-neon",
        sourceDriver: CLAUDE_DRIVER,
        startedByUser: false,
        nowMs: T0_MS,
        recordedLimits: new Map(),
      }),
      {
        kind: "defer",
        reason: "lockout_spillover_headroom",
        remainingPercent: LOCKOUT_SPILLOVER_REMAINING_PERCENT_THRESHOLD,
      },
    );

    const rootThread = makeStubThread();
    const userMessage = {
      id: MessageId.make("m:user"),
      createdBy: "user",
      creationSource: "web",
    } as OrchestrationV2ConversationMessage;
    const scheduledMessage = {
      id: MessageId.make("m:sched"),
      createdBy: "agent",
      creationSource: "server",
      scheduledTaskId: ScheduledTaskId.make("task:1"),
    } as OrchestrationV2ConversationMessage;
    assert.isTrue(threadStartedByUser({ thread: rootThread, runs: [], messages: [userMessage] }));
    assert.isFalse(
      threadStartedByUser({ thread: rootThread, runs: [], messages: [scheduledMessage] }),
    );
    assert.isFalse(
      threadStartedByUser({
        thread: makeStubThread({
          lineage: {
            parentThreadId: ThreadId.make("thread:p"),
            rootThreadId: ThreadId.make("thread:p"),
            relationshipToParent: "subagent",
          },
        }),
        runs: [],
        messages: [userMessage],
      }),
    );
  });

  it.effect(
    "prepareCompactRecoverySummary omits raw assistant transcript and delivers 0 historical messages",
    () =>
      Effect.gen(function* () {
        const service = yield* ContextHandoffService.ContextHandoffServiceV2;
        const threadId = ThreadId.make("thread:compact-summary");
        const toProviderThreadId = ProviderThreadId.make("provider-thread:target");
        const base = {
          threadId,
          runId: RunId.make("run:1"),
          nodeId: null,
          providerThreadId: ProviderThreadId.make("provider-thread:old"),
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          status: "completed" as const,
          title: null,
          startedAt: T0,
          completedAt: T0,
          updatedAt: T0,
        };
        const items: ReadonlyArray<OrchestrationV2TurnItem> = [
          {
            ...base,
            id: TurnItemId.make("item:1"),
            ordinal: 1,
            type: "user_message",
            messageId: MessageId.make("msg:1"),
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            text: "Implement the compact cross-provider recovery summary.",
            attachments: [],
          },
          {
            ...base,
            id: TurnItemId.make("item:2"),
            ordinal: 2,
            type: "assistant_message",
            messageId: MessageId.make("msg:2"),
            text: "SECRET_RAW_ASSISTANT_TRANSCRIPT_DO_NOT_REPLAY_ACROSS_PROVIDERS",
            streaming: false,
          },
          {
            ...base,
            id: TurnItemId.make("item:3"),
            ordinal: 3,
            type: "proposed_plan",
            planId: PlanId.make("plan:1"),
            streaming: false,
            markdown: "Plan: add RecoveryResumeGuard and wire compact handoff into Orchestrator.",
          },
          {
            ...base,
            id: TurnItemId.make("item:4"),
            ordinal: 4,
            type: "file_change",
            fileName: "apps/server/src/orchestration-v2/RecoveryResumeGuard.ts",
            changes: [
              {
                path: "apps/server/src/orchestration-v2/RecoveryResumeGuard.ts",
                operation: "create",
              },
              { path: "apps/server/src/orchestration-v2/Orchestrator.ts", operation: "edit" },
            ],
          },
          {
            ...base,
            id: TurnItemId.make("item:5"),
            ordinal: 5,
            type: "error",
            status: "failed",
            failure: {
              class: "usage_limit",
              code: "rate_limit",
              message: "You hit your weekly usage limit.",
              retryable: true,
              resetAt: DateTime.formatIso(DateTime.add(T0, { hours: 4 })),
            },
          },
        ];
        const handoff = yield* service.prepareCompactRecoverySummary({
          threadId,
          targetRunId: RunId.make("run:2"),
          transferId: ContextTransferId.make("transfer:1"),
          fromProviderThreadIds: [ProviderThreadId.make("provider-thread:old")],
          toProviderThreadId,
          fromProviderInstanceId: CLAUDE_A,
          toProviderInstanceId: ANTIGRAVITY_A,
          coveredRunOrdinals: { from: 1, to: 1 },
          items,
          createdAt: T0,
        });

        assert.equal(handoff.strategy, "checkpoint_summary");
        assert.isUndefined(handoff.history);
        assert.isAtMost(handoff.summaryText.length, 4_000);
        assert.include(
          handoff.summaryText,
          "Implement the compact cross-provider recovery summary.",
        );
        assert.include(handoff.summaryText, "add RecoveryResumeGuard and wire compact handoff");
        assert.include(handoff.summaryText, "RecoveryResumeGuard.ts");
        assert.include(handoff.summaryText, "You hit your weekly usage limit.");
        assert.notInclude(
          handoff.summaryText,
          "SECRET_RAW_ASSISTANT_TRANSCRIPT_DO_NOT_REPLAY_ACROSS_PROVIDERS",
        );

        const delivered = yield* deliverContextHandoffs({
          handoffs: [handoff],
          providerThread: {
            id: toProviderThreadId,
            driver: ANTIGRAVITY_DRIVER,
            providerInstanceId: ANTIGRAVITY_A,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver: ANTIGRAVITY_DRIVER,
              nativeId: "native:fresh",
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 2,
            lastRunOrdinal: 2,
            handoffIds: [handoff.id],
            forkedFrom: null,
            createdAt: T0,
            updatedAt: T0,
          },
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          persist: () => Effect.void,
        });
        assert.include(delivered.context, "Cross-provider recovery summary");
        assert.include(delivered.context, "RecoveryResumeGuard.ts");
        assert.notInclude(
          delivered.context,
          "SECRET_RAW_ASSISTANT_TRANSCRIPT_DO_NOT_REPLAY_ACROSS_PROVIDERS",
        );
        assert.notInclude(delivered.context, "[Historical assistant;");
      }).pipe(Effect.provide(ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer)))),
  );
});

describe("Orchestrator recovery guards end-to-end", () => {
  const guardHarness = (name: string, options?: Parameters<typeof makeMultiProviderHarness>[2]) =>
    makeMultiProviderHarness(
      name,
      [
        makeProvider({
          instanceId: CLAUDE_A,
          driver: CLAUDE_DRIVER,
          model: "claude-opus-4-6",
          remainingPercent: 80,
        }),
      ],
      options,
    );

  const guardFixture = (cwd: string, siblings: ReadonlyArray<ThreadId> = []) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const events = yield* EventSink.EventSinkV2;
      const launcher = ThreadId.make("thread:launcher");
      const threadId = ThreadId.make("thread:guarded");

      for (const id of [launcher, threadId, ...siblings]) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${id}`),
          projectId: ProjectId.make("project:guarded"),
          threadId: id,
          title: id,
          modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          ...(id === launcher ? {} : { launchedFrom: { threadId: launcher } }),
          createdBy: "agent",
          creationSource: "mcp",
        });
      }
      const send = (key: string) => ({
        type: "message.dispatch" as const,
        commandId: CommandId.make(`send:${key}`),
        messageId: MessageId.make(`message:${key}`),
        threadId,
        senderThreadId: launcher,
        text: "Use a different approach.",
        attachments: [],
        dispatchMode: { type: "start_immediately" as const },
        createdBy: "agent" as const,
        creationSource: "mcp" as const,
      });
      yield* orchestrator.dispatch({ ...send("start"), dispatchMode: { type: "defer_start" } });
      const abort = Effect.fnUntraced(function* (
        run: OrchestrationV2Run,
        extra: Pick<OrchestrationV2Run, "interruptedAtToolLimit"> = {},
      ) {
        const now = yield* DateTime.now;
        const cause = {
          kind: "loop_guard",
          code: "thrash_circuit_breaker",
          role: "interactive",
          observedCount: 3,
          limit: 3,
        } as const;
        yield* events.writeWithEffects({
          effects: [abortNotification(run)],
          events: [
            {
              id: EventId.make(`abort:${run.id}`),
              type: "run.updated",
              threadId: run.threadId,
              occurredAt: now,
              payload: {
                ...run,
                ...extra,
                status: "interrupted",
                startedAt: now,
                completedAt: now,
                abort: {
                  cause,
                  ...abortDisposition(run, cause, DateTime.toEpochMillis(now), false),
                  inFlightAtAbort: 0,
                },
              },
            },
          ],
        });
      });

      const first = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      return {
        orchestrator,
        launcher,
        threadId,
        first,
        send,
        abort,
        worker: yield* EffectWorker.OrchestrationEffectWorkerV2,
      };
    });

  it.effect(
    "reads a committed guard request for adoption and cold recovery until the run ends",
    () =>
      Effect.gen(function* () {
        const harness = yield* guardHarness("guard-persist");
        yield* Effect.gen(function* () {
          const { threadId, first, abort } = yield* guardFixture(harness.cwd);
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const guardAbort = {
            cause: {
              kind: "loop_guard",
              code: "thrash_circuit_breaker",
              role: "interactive",
              observedCount: 3,
              limit: 3,
            },
            calls: [{ tool: "command_execution", input: "npm test" }],
            inFlightAtAbort: 1,
          } as const;
          yield* store.apply({
            id: EventId.make("event:guard-stop"),
            type: "turn-item.updated",
            threadId,
            runId: first.id,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item:guard-stop"),
              threadId,
              runId: first.id,
              nodeId: first.rootNodeId,
              providerThreadId: first.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 77,
              status: "completed",
              title: "Interrupt requested",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "run_interrupt_request",
              message: "Repeated errors",
              guardAbort,
            },
          });
          const adoption = yield* store.getTurnStartContext(threadId, first.id);
          const cold = yield* store.getRuntimeRecoveryProjection(threadId);
          assert.deepEqual(storedGuardRequest(adoption.turnItems, first)?.guardAbort, guardAbort);
          assert.deepEqual(storedGuardRequest(cold.turnItems, first)?.guardAbort, guardAbort);
          yield* abort(first);
          const after = yield* store.getRuntimeRecoveryProjection(threadId);
          assert.isUndefined(storedGuardRequest(after.turnItems, first));
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("wakes a launcher once per abort, combining reports queued while it works", () =>
    Effect.gen(function* () {
      const harness = yield* guardHarness("guard-abort-wake");
      yield* Effect.gen(function* () {
        const siblings = [
          ThreadId.make("thread:second-child"),
          ThreadId.make("thread:third-child"),
        ];
        const { orchestrator, launcher, threadId, first, worker, send, abort } =
          yield* guardFixture(harness.cwd, siblings);
        const runId = first.id;
        yield* abort(first);
        yield* worker.drain();
        assert.lengthOf((yield* orchestrator.getThreadProjection(launcher)).runs, 1);
        yield* orchestrator.deliverRunAbort(threadId, runId);
        const woke = yield* orchestrator.getThreadProjection(launcher);
        assert.lengthOf(woke.runs, 1);
        assert.include(woke.messages[0]!.text, "thrash_circuit_breaker");
        assert.include(woke.messages[0]!.text, "t3_thread_send");
        assert.include(woke.messages[0]!.text, runId);
        assert.lengthOf(harness.turns, 1);
        assert.include(harness.turns[0]!.turn.message.text, runId);
        for (const id of siblings) {
          yield* orchestrator.dispatch({
            ...send(id),
            threadId: id,
            dispatchMode: { type: "defer_start" },
          });
          const run = (yield* orchestrator.getThreadProjection(id)).runs[0]!;
          yield* abort(run);
        }
        yield* worker.drain();
        const burst = yield* orchestrator.getThreadProjection(launcher);
        const queued = burst.runs.filter((run) => run.status === "queued");
        assert.lengthOf(queued, 1);
        const combined = burst.messages.find((message) => message.id === queued[0]!.userMessageId);
        assert.lengthOf(combined?.notification?.wakeEventIds ?? [], 2);
        for (const id of siblings) assert.include(combined?.text, id);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("marks the child for attention once when its launcher was archived", () =>
    Effect.gen(function* () {
      const harness = yield* guardHarness("guard-abort-archived");
      yield* Effect.gen(function* () {
        const { orchestrator, launcher, threadId, first, worker, abort } = yield* guardFixture(
          harness.cwd,
        );
        const runId = first.id;
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("archive:launcher"),
          threadId: launcher,
        });
        yield* abort(first);
        yield* worker.drain();
        yield* orchestrator.deliverRunAbort(threadId, runId);
        assert.isEmpty((yield* orchestrator.getThreadProjection(launcher)).runs);
        const escalated = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(
          escalated.turnItems.filter(
            (item) => item.type === "system_notice" && item.needsAttention,
          ),
          1,
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect.each([{ from: "another environment" }, { from: "this environment" }] as const)(
    "marks the child for attention when its launcher is a finished pinned review from $from",
    ({ from }) =>
      Effect.gen(function* () {
        const harness = yield* guardHarness("guard-abort-pinned-review");
        yield* Effect.gen(function* () {
          const reviewed = ThreadId.make("thread:reviewed");
          const { orchestrator, launcher, threadId, first, send, worker, abort } =
            yield* guardFixture(harness.cwd, [reviewed]);
          const events = yield* EventSink.EventSinkV2;
          const now = yield* DateTime.now;
          yield* orchestrator.dispatch({
            ...send("review"),
            threadId: launcher,
            senderThreadId: undefined,
            dispatchMode: { type: "defer_start" },
          });
          const { thread, runs } = yield* orchestrator.getThreadProjection(launcher);
          const head = "a".repeat(40);
          const taskId = NodeId.make("node:review");
          yield* events.write({
            events: [
              {
                id: EventId.make("event:pinned-review"),
                type: "thread.metadata-updated",
                threadId: launcher,
                occurredAt: now,
                payload:
                  from === "another environment"
                    ? {
                        ...thread,
                        delegatedFrom: {
                          environmentId: EnvironmentId.make("environment:upstream"),
                          threadId: ThreadId.make("thread:upstream"),
                          title: "upstream",
                          reviewHead: head,
                        },
                      }
                    : {
                        ...thread,
                        lineage: {
                          parentThreadId: reviewed,
                          relationshipToParent: "subagent",
                          rootThreadId: reviewed,
                        },
                        forkedFrom: { type: "node", nodeId: taskId },
                      },
              },
              {
                id: EventId.make("event:review-task"),
                type: "subagent.updated",
                threadId: reviewed,
                occurredAt: now,
                payload: {
                  id: taskId,
                  threadId: reviewed,
                  runId: null,
                  parentNodeId: NodeId.make("node:reviewed"),
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: CLAUDE_A,
                  providerThreadId: null,
                  childThreadId: launcher,
                  nativeTaskRef: null,
                  prompt: "Review the change.",
                  title: null,
                  model: null,
                  review: { part: 1, round: 1, subject: { head } },
                  status: "completed",
                  result: "Approved.",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("event:review-finished"),
                type: "run.updated",
                threadId: launcher,
                runId: runs[0]!.id,
                occurredAt: now,
                payload: { ...runs[0]!, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
          yield* abort(first);
          yield* worker.drain();
          yield* orchestrator.deliverRunAbort(threadId, first.id);
          const review = yield* orchestrator.getThreadProjection(launcher);
          assert.lengthOf(review.runs, 1);
          assert.lengthOf(review.messages, 1);
          const child = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(
            child.turnItems.filter((item) => item.type === "system_notice" && item.needsAttention),
            1,
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  const queueFixture = (cwd: string) =>
    Effect.gen(function* () {
      const other = ThreadId.make("thread:other-sender");
      const fixture = yield* guardFixture(cwd, [other]);
      const { orchestrator, threadId, send } = fixture;
      const drain = yield* UpdateDrain.UpdateDrain;
      const runOf = Effect.fnUntraced(function* (key: string) {
        const { runs } = yield* orchestrator.getThreadProjection(threadId);
        const run = runs.find(({ userMessageId }) => userMessageId === `message:${key}`);
        return run ?? assert.fail(`No run for ${key}`);
      });
      return {
        ...fixture,
        runOf,
        setDrain: (holders: number) =>
          SubscriptionRef.set(drain, { holders, peopleHolders: holders, admitting: 0 }),
        queueUnrelated: orchestrator.dispatch({
          ...send("unrelated"),
          senderThreadId: other,
          dispatchMode: { type: "queue_after_active" },
        }),
        moveBefore: Effect.fnUntraced(function* (moved: string, before: string) {
          yield* orchestrator.dispatch({
            type: "queued-run.reorder",
            commandId: CommandId.make(`command:move-${moved}`),
            threadId,
            runId: (yield* runOf(moved)).id,
            beforeRunId: (yield* runOf(before)).id,
          });
        }),
      };
    });

  it.effect.each<{
    readonly wait: string;
    readonly drainFrom?: "before the stop" | "after the stop";
    readonly movedFirst?: true;
    readonly repoCap?: true;
  }>([
    { wait: "an update drain", drainFrom: "before the stop" },
    {
      wait: "an update drain that began after the queue was held",
      drainFrom: "after the stop",
    },
    {
      wait: "an update drain in which it moved to the front",
      drainFrom: "before the stop",
      movedFirst: true,
    },
    { wait: "a repository slot", repoCap: true },
  ])("starts the launcher's retry of a run stopped at its tool limit after $wait", (c) =>
    Effect.gen(function* () {
      const harness = yield* guardHarness("guard-tool-limit-retry");
      yield* Effect.gen(function* () {
        const {
          orchestrator,
          threadId,
          first,
          send,
          abort,
          runOf,
          setDrain,
          queueUnrelated,
          moveBefore,
        } = yield* queueFixture(harness.cwd);
        yield* queueUnrelated;

        if (c.drainFrom === "before the stop") yield* setDrain(1);
        yield* abort(first, { interruptedAtToolLimit: true });
        yield* orchestrator.resumeQueuedRuns;
        if (c.drainFrom === "after the stop") yield* setDrain(1);
        yield* orchestrator.dispatch({
          ...send("retry"),
          ...(c.repoCap ? { holdForRepoCap: true } : {}),
        });
        const waiting = yield* runOf("retry");
        assert.equal(waiting.status, "queued");
        assert.equal(waiting.abortRecovery?.runId, first.id);

        if (c.movedFirst) yield* moveBefore("retry", "unrelated");

        yield* setDrain(0);
        yield* c.repoCap
          ? orchestrator.dispatch({
              type: "run.repo-cap-admit",
              commandId: CommandId.make("command:admit-retry"),
              threadId,
              runId: waiting.id,
            })
          : orchestrator.resumeQueuedRuns;
        assert.equal((yield* runOf("retry")).status, "starting");
        const unrelated = yield* runOf("unrelated");
        assert.equal(unrelated.status, "queued");
        assert.isTrue(unrelated.queueHeld);
      }).pipe(Effect.provide(harness.layer.pipe(Layer.provideMerge(UpdateDrain.layer))));
    }),
  );

  it.effect("holds the queue when a retry naming the run it continues starts at once", () =>
    Effect.gen(function* () {
      const harness = yield* guardHarness("guard-tool-limit-direct-retry");
      yield* Effect.gen(function* () {
        const { orchestrator, first, send, abort, runOf, setDrain, queueUnrelated } =
          yield* queueFixture(harness.cwd);
        yield* queueUnrelated;
        // A drain stops the queue pass that would have held the rest at the stop.
        yield* setDrain(1);
        yield* abort(first, { interruptedAtToolLimit: true });
        assert.isNotTrue((yield* runOf("unrelated")).queueHeld);
        yield* setDrain(0);
        yield* orchestrator.dispatch({ ...send("retry"), manualContinuationOfRunId: first.id });
        assert.equal((yield* runOf("retry")).status, "starting");
        const unrelated = yield* runOf("unrelated");
        assert.equal(unrelated.status, "queued");
        assert.isTrue(unrelated.queueHeld);
      }).pipe(Effect.provide(harness.layer.pipe(Layer.provideMerge(UpdateDrain.layer))));
    }),
  );

  it.effect.each([
    { starts: "retry", waits: "follow-up" },
    { starts: "follow-up", waits: "retry" },
  ] as const)(
    "keeps a queue released during an update drain moving when the $starts starts first",
    ({ starts, waits }) =>
      Effect.gen(function* () {
        const harness = yield* guardHarness("guard-tool-limit-released");
        yield* Effect.gen(function* () {
          const { orchestrator, threadId, first, send, abort, runOf, setDrain, moveBefore } =
            yield* queueFixture(harness.cwd);
          yield* setDrain(1);
          yield* abort(first, { interruptedAtToolLimit: true });
          yield* orchestrator.dispatch(send("retry"));
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("command:release"),
            threadId,
          });
          yield* orchestrator.dispatch({
            ...send("follow-up"),
            senderThreadId: undefined,
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          if (starts === "follow-up") yield* moveBefore("follow-up", "retry");

          yield* setDrain(0);
          yield* orchestrator.resumeQueuedRuns;
          assert.equal((yield* runOf(starts)).status, "starting");
          const waiting = yield* runOf(waits);
          assert.equal(waiting.status, "queued");
          assert.isNotTrue(waiting.queueHeld);
        }).pipe(Effect.provide(harness.layer.pipe(Layer.provideMerge(UpdateDrain.layer))));
      }),
  );

  it.effect("starts the retry that is first in the queue when a later one was moved ahead", () =>
    Effect.gen(function* () {
      const harness = yield* guardHarness("guard-tool-limit-two-retries");
      yield* Effect.gen(function* () {
        const { orchestrator, first, send, abort, runOf, setDrain, queueUnrelated, moveBefore } =
          yield* queueFixture(harness.cwd);
        yield* queueUnrelated;
        yield* setDrain(1);
        yield* abort(first, { interruptedAtToolLimit: true });
        yield* orchestrator.dispatch(send("retry"));
        yield* TestClock.adjust(ABORT_RECOVERY_WINDOW_MS);
        yield* orchestrator.dispatch(send("second-retry"));
        yield* moveBefore("second-retry", "retry");

        yield* setDrain(0);
        yield* orchestrator.resumeQueuedRuns;
        assert.equal((yield* runOf("second-retry")).status, "starting");
        assert.isTrue((yield* runOf("retry")).queueHeld);
        assert.isTrue((yield* runOf("unrelated")).queueHeld);
      }).pipe(Effect.provide(harness.layer.pipe(Layer.provideMerge(UpdateDrain.layer))));
    }),
  );

  it.effect("carries the guard retry budget through a server restart mid-retry", () =>
    Effect.gen(function* () {
      const harness = yield* guardHarness("guard-retry-restart");
      yield* Effect.gen(function* () {
        const { orchestrator, threadId, first, send, abort } = yield* guardFixture(harness.cwd);
        yield* abort(first);
        yield* orchestrator.dispatch(send("owner"));
        const retry = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
        assert.isDefined(retry.abortRecovery);
        const now = yield* DateTime.now;
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.writeWithEffects({
          events: [
            {
              type: "run.updated",
              threadId,
              runId: retry.id,
              id: EventId.make("event:cut-retry"),
              occurredAt: now,
              payload: { ...retry, status: "cancelled", startedAt: now, completedAt: now },
            },
          ],
          effects: [],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:restart-retry"),
          messageId: MessageId.make("message:restart-retry"),
          threadId,
          text: "Continue the interrupted work.",
          attachments: [],
          notification: {
            source: { kind: "system" },
            outcome: "updated",
            summary: "Resumed after restart",
          },
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "server",
          restartContinuationOfRunId: retry.id,
        });
        const resumed = (yield* orchestrator.getThreadProjection(threadId)).runs[2]!;
        assert.equal(resumed.restartContinuationOfRunId, retry.id);
        assert.deepEqual(resumed.abortRecovery, retry.abortRecovery);
        assert.isUndefined(resumed.recoveryOrigin);
        yield* abort(resumed);
        const stopped = (yield* orchestrator.getThreadProjection(threadId)).runs[2]!;
        assert.isTrue(stopped.abort?.resumeBlocked);
        const refusal = yield* orchestrator.dispatch(send("again")).pipe(Effect.flip);
        assert.equal(refusal._tag, "OrchestratorRecoveryLimitReachedError");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps an escalated guard abort blocked after its lease expires", () =>
    Effect.gen(function* () {
      const harness = yield* guardHarness("guard-escalation");
      yield* Effect.gen(function* () {
        const { orchestrator, threadId, first, send, abort } = yield* guardFixture(harness.cwd);
        yield* abort(first);
        yield* orchestrator.dispatch(send("owner"));
        const retry = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
        yield* abort(retry);
        const stopped = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
        assert.isTrue(stopped.abort?.needsAttention);
        assert.isTrue(stopped.abort?.resumeBlocked);
        for (const key of ["now", "later"]) {
          const refusal = yield* orchestrator.dispatch(send(key)).pipe(Effect.flip);
          assert.equal(refusal._tag, "OrchestratorRecoveryLimitReachedError");
          yield* TestClock.adjust("31 minutes");
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("allows ordinary follow-ups while an abort retry is working", () =>
    Effect.gen(function* () {
      const harness = yield* guardHarness("guard-follow-ups");
      yield* Effect.gen(function* () {
        const { orchestrator, threadId, first, send, abort } = yield* guardFixture(harness.cwd);
        yield* abort(first);
        yield* orchestrator.dispatch(send("owner"));
        yield* orchestrator.dispatch({
          ...send("detail"),
          dispatchMode: { type: "queue_after_active" },
        });
        yield* orchestrator.dispatch({
          ...send("other"),
          senderThreadId: ThreadId.make("unrelated"),
          dispatchMode: { type: "queue_after_active" },
        });
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(
          projection.runs.filter((run) => run.status === "queued"),
          2,
        );
        assert.lengthOf(
          projection.runs.filter((run) => run.abortRecovery),
          1,
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "admits one owner for a guard abort even when the launcher sends fresh instructions",
    () =>
      Effect.gen(function* () {
        const harness = yield* guardHarness("guard-abort-owners");
        yield* Effect.gen(function* () {
          const { orchestrator, threadId, first, send, abort } = yield* guardFixture(harness.cwd);
          yield* abort(first);
          const attempts = yield* Effect.all(
            [
              Effect.result(orchestrator.dispatch(send("launcher"))),
              Effect.result(
                orchestrator.dispatch({
                  ...send("doctor"),
                  senderThreadId: ThreadId.make("thread:doctor"),
                  agentRecovery: true,
                }),
              ),
            ],
            { concurrency: "unbounded" },
          );
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(after.runs, 2);
          const loser = attempts.find((attempt) => attempt._tag === "Failure");
          assert.isDefined(loser);
          assert.match(loser.failure.message, /already handled by/i);
          yield* TestClock.adjust("31 minutes");
          yield* abort(after.runs[1]!);
          yield* orchestrator.dispatch({
            ...send("after-window"),
            manualContinuationOfRunId: after.runs[1]!.id,
          });
          const third = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(third.runs, 3);
          assert.equal(
            third.messages.find((message) => message.id === third.runs[2]?.userMessageId)?.text,
            "Use a different approach.",
          );
          yield* TestClock.adjust("31 minutes");
          yield* abort(third.runs[2]!);
          const blocked = yield* orchestrator.dispatch(send("third-retry")).pipe(Effect.flip);
          assert.equal(blocked._tag, "OrchestratorRecoveryLimitReachedError");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect.each(["failed", "interrupted"] as const)(
    "delivers a new MCP demand after a capped %s run without reopening recovery",
    (status) =>
      Effect.gen(function* () {
        const harness = yield* makeMultiProviderHarness(`mcp-demand-${status}`, [
          makeProvider({
            instanceId: CLAUDE_A,
            driver: CLAUDE_DRIVER,
            model: "claude-opus-4-6",
            remainingPercent: 80,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const events = yield* EventSink.EventSinkV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make("thread:stopped-demand");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:stopped-demand"),
            projectId: ProjectId.make("project:stopped-demand"),
            threadId,
            title: "Stopped demand",
            modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: harness.cwd,
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("task:a"),
            messageId: MessageId.make("message:a"),
            threadId,
            demandId: `demand:${"a".repeat(64)}`,
            text: "Task A",
            attachments: [],
            dispatchMode: { type: "defer_start" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          const prior = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          const now = yield* DateTime.now;
          yield* events.write({
            events: [
              {
                id: EventId.make("stopped:task:a"),
                type: "run.updated",
                threadId,
                occurredAt: now,
                payload: {
                  ...prior,
                  status,
                  recoveryOrigin: true,
                  startedAt: now,
                  completedAt: now,
                },
              },
            ],
          });
          const next = {
            type: "message.dispatch" as const,
            commandId: CommandId.make("task:b"),
            messageId: MessageId.make("message:b"),
            threadId,
            senderThreadId: ThreadId.make("thread:coordinator"),
            demandId: `demand:${"b".repeat(64)}`,
            text: "New task B: write the release note.",
            attachments: [],
            dispatchMode: { type: "start_immediately" as const },
            createdBy: "agent" as const,
            creationSource: "mcp" as const,
          };
          const blocked = yield* orchestrator
            .dispatch({
              ...next,
              commandId: CommandId.make("doctor:resume"),
              messageId: MessageId.make("message:doctor"),
              text: "Automatic resume by Chat Doctor. Continue the stopped run.",
            })
            .pipe(Effect.flip);
          assert.equal(blocked._tag, "OrchestratorRecoveryLimitReachedError");
          const retry = yield* orchestrator
            .dispatch({
              ...next,
              commandId: CommandId.make("doctor:silent"),
              messageId: MessageId.make("message:silent"),
              agentRecovery: true,
              text: "Retry the last operation.",
            })
            .pipe(Effect.flip);
          assert.equal(retry._tag, "OrchestratorRecoveryLimitReachedError");
          yield* orchestrator.dispatch(next);
          yield* orchestrator.dispatch(next);
          yield* worker.drain();
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(after.runs, 2);
          assert.equal(after.runs[1]!.demandId, next.demandId);
          assert.notStrictEqual(after.runs[1]!.recoveryOrigin, true);
          assert.lengthOf(harness.turns, 1);
          assert.equal(harness.turns[0]!.turn.runId, after.runs[1]!.id);
          assert.include(harness.turns[0]!.turn.message.text, next.text);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "allows a later limit-failover in the same demand after an earlier recovery completed, and still caps consecutive unrecovered failures",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeMultiProviderHarness("post-completion-failover", [
          makeProvider({
            instanceId: CLAUDE_A,
            driver: CLAUDE_DRIVER,
            model: "claude-opus-4-6",
            remainingPercent: 80,
          }),
          makeProvider({
            instanceId: CODEX_A,
            driver: CODEX_DRIVER,
            model: "gpt-5.4",
            remainingPercent: 80,
          }),
          makeProvider({
            instanceId: ANTIGRAVITY_A,
            driver: ANTIGRAVITY_DRIVER,
            model: "gemini-4-neon",
            remainingPercent: 80,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const events = yield* EventSink.EventSinkV2;
          const projectId = ProjectId.make("project:post-completion-failover");
          const threadId = ThreadId.make("thread:post-completion-failover");
          const demandId = `demand:${"c".repeat(64)}`;
          const now = yield* DateTime.now;

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:post-completion"),
            projectId,
            threadId,
            title: "Multi-turn failover",
            modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: harness.cwd,
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("turn:1"),
            messageId: MessageId.make("msg:turn:1"),
            threadId,
            demandId,
            text: "Start long work item",
            attachments: [],
            dispatchMode: { type: "defer_start" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          yield* events.write({
            events: [
              {
                id: EventId.make("ev:run1:failed"),
                type: "run.updated",
                threadId,
                occurredAt: now,
                payload: { ...run1, status: "failed", startedAt: now, completedAt: now },
              },
            ],
          });

          // First automatic failover recovers run 1 and completes.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("failover:1"),
            messageId: MessageId.make("limit-failover:1"),
            threadId,
            automaticContinuationOfRunId: run1.id,
            modelSelection: { instanceId: CODEX_A, model: "gpt-5.4" },
            text: "Continue where you left off.",
            attachments: [],
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "server",
          });
          const run2 = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
          assert.isTrue(run2.recoveryOrigin);
          yield* events.write({
            events: [
              {
                id: EventId.make("ev:run2:completed"),
                type: "run.updated",
                threadId,
                occurredAt: now,
                payload: { ...run2, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });

          // Later turn in the same demand fails with a usage limit.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("turn:3"),
            messageId: MessageId.make("msg:turn:3"),
            threadId,
            demandId,
            text: "Command finished; continue step 2.",
            attachments: [],
            dispatchMode: { type: "defer_start" },
            createdBy: "agent",
            creationSource: "server",
          });
          const run3 = (yield* orchestrator.getThreadProjection(threadId)).runs[2]!;
          yield* events.write({
            events: [
              {
                id: EventId.make("ev:run3:failed"),
                type: "run.updated",
                threadId,
                occurredAt: now,
                payload: { ...run3, status: "failed", startedAt: now, completedAt: now },
              },
            ],
          });

          // Second automatic failover in the same demand must succeed because run 2 completed.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("failover:2"),
            messageId: MessageId.make("limit-failover:2"),
            threadId,
            automaticContinuationOfRunId: run3.id,
            modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
            text: "Continue where you left off.",
            attachments: [],
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "server",
          });
          yield* worker.drain();
          const afterSecondFailover = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(afterSecondFailover.runs, 4);
          const run4 = afterSecondFailover.runs[3]!;
          assert.isTrue(run4.recoveryOrigin);

          // Failing run 4 without completing must still cap a consecutive recovery at 1/1.
          yield* events.write({
            events: [
              {
                id: EventId.make("ev:run4:failed"),
                type: "run.updated",
                threadId,
                occurredAt: now,
                payload: { ...run4, status: "failed", startedAt: now, completedAt: now },
              },
            ],
          });
          const consecutiveCap = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("failover:3"),
              messageId: MessageId.make("limit-failover:3"),
              threadId,
              automaticContinuationOfRunId: run4.id,
              modelSelection: { instanceId: ANTIGRAVITY_A, model: "gemini-4-neon" },
              text: "Continue where you left off.",
              attachments: [],
              dispatchMode: { type: "defer_start" },
              createdBy: "user",
              creationSource: "server",
            })
            .pipe(Effect.flip);
          assert.equal(consecutiveCap._tag, "OrchestratorRecoveryLimitReachedError");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "enforces cap=1 per (threadId, demandId), backoff, scarcity deferral with user exemption, and compact fresh-session cross-provider handoffs",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0_MS);
        const initialProviders = [
          makeProvider({
            instanceId: CLAUDE_A,
            driver: CLAUDE_DRIVER,
            model: "claude-opus-4-6",
            remainingPercent: 0,
            usageAllowed: false,
            resetAt: DateTime.formatIso(DateTime.add(T0, { hours: 4 })),
          }),
          makeProvider({
            instanceId: ANTIGRAVITY_A,
            driver: ANTIGRAVITY_DRIVER,
            model: "gemini-4-neon",
            remainingPercent: 10,
          }),
        ];
        const harness = yield* makeMultiProviderHarness("recovery-guard-e2e", initialProviders);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const events = yield* EventSink.EventSinkV2;
          const sql = yield* SqlClient.SqlClient;
          const projectId = ProjectId.make("project:recovery-e2e");

          const failTurnWithUsageLimit = (input: {
            readonly turn: (typeof harness.turns)[number];
            readonly message: string;
            readonly resetAt: string;
            readonly failureItemOrdinal: number;
          }) =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              const failed = yield* orchestrator.streamDomainEvents.pipe(
                Stream.filter(
                  (event) =>
                    event.type === "run.updated" &&
                    event.payload.id === input.turn.turn.runId &&
                    event.payload.status === "failed",
                ),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              );
              const providerTurnId = ProviderTurnId.make(
                `provider-turn:${input.turn.turn.attemptId}`,
              );
              yield* Queue.offer(input.turn.events, {
                type: "provider_turn.updated",
                driver: input.turn.driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: input.turn.turn.providerThread.id,
                  nodeId: input.turn.turn.rootNodeId,
                  runAttemptId: input.turn.turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: input.turn.turn.providerTurnOrdinal,
                  status: "failed",
                  startedAt: now,
                  completedAt: now,
                },
              });
              yield* Queue.offer(input.turn.events, {
                type: "turn.terminal",
                driver: input.turn.driver,
                providerThreadId: input.turn.turn.providerThread.id,
                providerTurnId,
                runOrdinal: input.turn.turn.runOrdinal,
                failureItemOrdinal: input.failureItemOrdinal,
                status: "failed",
                threadDisposition: "reusable",
                failure: {
                  class: "usage_limit",
                  code: "usage_limit",
                  message: input.message,
                  retryable: true,
                  resetAt: input.resetAt,
                },
              });
              yield* Fiber.join(failed);
              yield* worker.drain();
            });

          const createAndFailThread = (input: {
            readonly threadId: ThreadId;
            readonly createdBy: "user" | "agent";
            readonly creationSource: "web" | "server";
            readonly scheduledTaskId?: ScheduledTaskId;
            readonly resetAt: string;
            readonly demandId: string;
          }) =>
            Effect.gen(function* () {
              if (input.scheduledTaskId !== undefined) {
                const nowIso = DateTime.formatIso(yield* DateTime.now);
                const nextRunIso = DateTime.formatIso(
                  DateTime.add(yield* DateTime.now, { days: 7 }),
                );
                yield* sql`
                  INSERT OR REPLACE INTO scheduled_tasks (
                    task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
                    model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
                    created_at, updated_at, next_run_at, last_run_at, last_run_status, run_count
                  ) VALUES (
                    ${input.scheduledTaskId}, 'Daily', 'Run daily task', 1, '{"type":"interval","everyMs":604800000}', ${projectId},
                    '{"type":"project"}', ${JSON.stringify({ instanceId: CLAUDE_A, model: "claude-opus-4-6" })}, 'full-access', 'default',
                    'user', 'web', ${nowIso}, ${nowIso}, ${nextRunIso}, ${nowIso}, 'running', 1
                  )
                `;
              }
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create:${input.threadId}`),
                threadId: input.threadId,
                projectId,
                title: input.threadId,
                modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: harness.cwd,
                createdBy: input.createdBy,
                creationSource: input.creationSource,
              });
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`start:${input.threadId}`),
                threadId: input.threadId,
                messageId: MessageId.make(`msg:${input.threadId}:1`),
                demandId: input.demandId,
                ...(input.scheduledTaskId === undefined
                  ? {}
                  : { scheduledTaskId: input.scheduledTaskId }),
                text: `Original goal for ${input.threadId}`,
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: input.createdBy,
                creationSource: input.creationSource,
              });
              yield* worker.drain();
              const active = harness.turns.at(-1)!;
              const now = yield* DateTime.now;
              const proj = yield* orchestrator.getThreadProjection(input.threadId);
              const run = proj.runs[0]!;
              yield* events.write({
                events: [
                  {
                    id: EventId.make(`ev:${input.threadId}:assistant`),
                    type: "turn-item.updated",
                    threadId: input.threadId,
                    runId: run.id,
                    occurredAt: now,
                    payload: {
                      id: TurnItemId.make(`item:${input.threadId}:assistant`),
                      type: "assistant_message",
                      threadId: input.threadId,
                      runId: run.id,
                      nodeId: run.rootNodeId,
                      providerThreadId: run.providerThreadId,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 2,
                      status: "completed",
                      title: null,
                      startedAt: now,
                      completedAt: now,
                      updatedAt: now,
                      messageId: MessageId.make(`msg:${input.threadId}:assistant`),
                      text: `RAW_ASSISTANT_TRANSCRIPT_MARKER_${input.threadId}`,
                      streaming: false,
                    },
                  },
                  {
                    id: EventId.make(`ev:${input.threadId}:plan`),
                    type: "turn-item.updated",
                    threadId: input.threadId,
                    runId: run.id,
                    occurredAt: now,
                    payload: {
                      id: TurnItemId.make(`item:${input.threadId}:plan`),
                      type: "proposed_plan",
                      planId: PlanId.make(`plan:${input.threadId}`),
                      streaming: false,
                      threadId: input.threadId,
                      runId: run.id,
                      nodeId: run.rootNodeId,
                      providerThreadId: run.providerThreadId,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 3,
                      status: "completed",
                      title: null,
                      startedAt: now,
                      completedAt: now,
                      updatedAt: now,
                      markdown: `Plan for ${input.threadId}: step 1 verify guard.`,
                    },
                  },
                  {
                    id: EventId.make(`ev:${input.threadId}:file`),
                    type: "turn-item.updated",
                    threadId: input.threadId,
                    runId: run.id,
                    occurredAt: now,
                    payload: {
                      id: TurnItemId.make(`item:${input.threadId}:file`),
                      type: "file_change",
                      threadId: input.threadId,
                      runId: run.id,
                      nodeId: run.rootNodeId,
                      providerThreadId: run.providerThreadId,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 4,
                      status: "completed",
                      title: null,
                      startedAt: now,
                      completedAt: now,
                      updatedAt: now,
                      fileName: "src/guarded.ts",
                      changes: [{ path: "src/guarded.ts", operation: "edit" }],
                    },
                  },
                ],
              });
              yield* failTurnWithUsageLimit({
                turn: active,
                message: "Weekly usage limit reached.",
                resetAt: input.resetAt,
                failureItemOrdinal: 5,
              });
              return (yield* orchestrator.getThreadProjection(input.threadId)).runs[0]!;
            });

          const resetAt = DateTime.formatIso(DateTime.add(T0, { hours: 4 }));
          const scheduledThread = ThreadId.make("thread:scheduled-scarce");
          const userThread = ThreadId.make("thread:user-exempt");
          const schedRun1 = yield* createAndFailThread({
            threadId: scheduledThread,
            createdBy: "agent",
            creationSource: "server",
            scheduledTaskId: ScheduledTaskId.make("task:nightly"),
            resetAt,
            demandId: `demand:${"1".repeat(64)}`,
          });
          const userRun1 = yield* createAndFailThread({
            threadId: userThread,
            createdBy: "user",
            creationSource: "web",
            resetAt,
            demandId: `demand:${"2".repeat(64)}`,
          });

          // 1. Same-instance external recovery before resetAt defers with backoff.
          const backoffErr = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("doctor:backoff"),
              threadId: userThread,
              messageId: MessageId.make("msg:doctor:backoff"),
              manualContinuationOfRunId: userRun1.id,
              text: "Continue where you left off.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.flip);
          assert.equal(backoffErr._tag, "OrchestratorRecoveryDeferredError");

          // 2. Unattended scheduled thread switched onto scarce Antigravity (10%) is deferred.
          yield* orchestrator.dispatch({
            type: "provider.switch",
            commandId: CommandId.make("switch:sched:ag"),
            threadId: scheduledThread,
            modelSelection: { instanceId: ANTIGRAVITY_A, model: "gemini-4-neon" },
          });
          const scarceErr = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("doctor:sched:scarce"),
              threadId: scheduledThread,
              messageId: MessageId.make("msg:doctor:sched:scarce"),
              manualContinuationOfRunId: schedRun1.id,
              text: "Continue where you left off.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.flip);
          assert.equal(scarceErr._tag, "OrchestratorRecoveryDeferredError");

          // 3. User-started thread is EXEMPT from scarcity deferral AND receives a fresh-session
          //    compact summary (checkpoint_summary, history=undefined, 0 raw transcript messages).
          yield* orchestrator.dispatch({
            type: "provider.switch",
            commandId: CommandId.make("switch:user:ag"),
            threadId: userThread,
            modelSelection: { instanceId: ANTIGRAVITY_A, model: "gemini-4-neon" },
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("doctor:user:cross-provider"),
            threadId: userThread,
            messageId: MessageId.make("msg:doctor:user:cross-provider"),
            manualContinuationOfRunId: userRun1.id,
            text: "Continue where you left off.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          const userAfterCross = yield* orchestrator.getThreadProjection(userThread);
          assert.lengthOf(userAfterCross.runs, 2);
          const userRun2 = userAfterCross.runs[1]!;
          assert.equal(userRun2.recoveryOrigin, true);
          assert.equal(userRun2.demandId, userRun1.demandId);
          const handoff = userAfterCross.contextHandoffs.find(
            (candidate) => candidate.targetRunId === userRun2.id,
          );
          assert.isDefined(handoff);
          assert.equal(handoff!.strategy, "checkpoint_summary");
          assert.isUndefined(handoff!.history);
          assert.include(handoff!.summaryText, `Original goal for ${userThread}`);
          assert.include(handoff!.summaryText, "step 1 verify guard");
          assert.include(handoff!.summaryText, "src/guarded.ts");
          assert.include(handoff!.summaryText, "Weekly usage limit reached.");
          assert.notInclude(handoff!.summaryText, `RAW_ASSISTANT_TRANSCRIPT_MARKER_${userThread}`);
          const agTurn = harness.turns.at(-1)!;
          assert.equal(agTurn.driver, ANTIGRAVITY_DRIVER);
          assert.notInclude(
            agTurn.turn.message.text,
            `RAW_ASSISTANT_TRANSCRIPT_MARKER_${userThread}`,
          );

          // 4. Fail userRun2; a 2nd automatic resume for the same (threadId, demandId) is REFUSED
          //    by cap=1, even if sent untagged without continuationOfRunId, while a user manual
          //    resume still succeeds.
          yield* failTurnWithUsageLimit({
            turn: agTurn,
            message: "Antigravity limit reached.",
            resetAt,
            failureItemOrdinal: 1,
          });

          const capErr = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("doctor:user:second-resume"),
              threadId: userThread,
              messageId: MessageId.make("msg:doctor:user:second-resume"),
              text: "Continue again.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.flip);
          assert.equal(capErr._tag, "OrchestratorRecoveryLimitReachedError");

          // User manual resume still succeeds.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("user:manual-resume"),
            threadId: userThread,
            messageId: MessageId.make("msg:user:manual-resume"),
            manualContinuationOfRunId: userRun2.id,
            text: "Continue where you left off.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf((yield* orchestrator.getThreadProjection(userThread)).runs, 3);

          // 5. Advance past Antigravity's usage-limit reset and restore headroom (> 30%); the
          //    previously deferred scheduled thread's retry succeeds (transient deferral did not
          //    poison its commandId) and gets a compact checkpoint_summary handoff.
          yield* TestClock.adjust("5 hours");
          const afterRecoveryNow = yield* DateTime.now;
          yield* Ref.set(harness.providersRef, [
            makeProvider({
              instanceId: CLAUDE_A,
              driver: CLAUDE_DRIVER,
              model: "claude-opus-4-6",
              remainingPercent: 0,
              usageAllowed: false,
              resetAt: DateTime.formatIso(DateTime.add(afterRecoveryNow, { hours: 4 })),
              now: afterRecoveryNow,
            }),
            makeProvider({
              instanceId: ANTIGRAVITY_A,
              driver: ANTIGRAVITY_DRIVER,
              model: "gemini-4-neon",
              remainingPercent: 80,
              now: afterRecoveryNow,
            }),
          ]);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("doctor:sched:scarce"),
            threadId: scheduledThread,
            messageId: MessageId.make("msg:doctor:sched:scarce"),
            manualContinuationOfRunId: schedRun1.id,
            text: "Continue where you left off.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          const schedAfter = yield* orchestrator.getThreadProjection(scheduledThread);
          assert.lengthOf(schedAfter.runs, 2);
          const schedHandoff = schedAfter.contextHandoffs.find(
            (candidate) => candidate.targetRunId === schedAfter.runs[1]!.id,
          );
          assert.equal(schedHandoff?.strategy, "checkpoint_summary");
          assert.isUndefined(schedHandoff?.history);

          const decisions = yield* sql<{ readonly kind: string; readonly detail_json: string }>`
            SELECT kind, detail_json FROM auto_decision_events WHERE kind = 'recovery_resume'`;
          const actions = decisions.map(
            (row) => (JSON.parse(row.detail_json) as { action: string }).action,
          );
          assert.include(actions, "deferred_backoff");
          assert.include(actions, "deferred_scarcity");
          assert.include(actions, "compact_handoff");
          assert.include(actions, "refused_cap");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "simulated 24-hour lockout replay: 0 superseded delegates resumed and 0 cross-provider raw-transcript resumes",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0_MS);
        const lockoutEnd = DateTime.formatIso(DateTime.add(T0, { hours: 18 }));
        const harness = yield* makeMultiProviderHarness("lockout-24h-replay", [
          makeProvider({
            instanceId: CLAUDE_A,
            driver: CLAUDE_DRIVER,
            model: "claude-opus-4-6",
            remainingPercent: 0,
            usageAllowed: false,
            resetAt: lockoutEnd,
          }),
          makeProvider({
            instanceId: CODEX_A,
            driver: CODEX_DRIVER,
            model: "gpt-5.4",
            remainingPercent: 0,
            usageAllowed: false,
            resetAt: lockoutEnd,
          }),
          makeProvider({
            instanceId: ANTIGRAVITY_A,
            driver: ANTIGRAVITY_DRIVER,
            model: "gemini-4-neon",
            remainingPercent: 60,
          }),
        ]);

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const events = yield* EventSink.EventSinkV2;
          const projectId = ProjectId.make("project:lockout-24h");

          const parentId = ThreadId.make("thread:parent-lockout");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:parent"),
            threadId: parentId,
            projectId,
            title: "Parent Coordinator",
            modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: harness.cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const parentRootNode = NodeId.make("node:parent:root");
          const parentTaskIds = [
            NodeId.make("node:delegate:replaced"),
            NodeId.make("node:delegate:cancelled"),
            NodeId.make("node:delegate:delivered"),
          ] as const;
          const supersededChildren = [
            ThreadId.make("thread:child:replaced"),
            ThreadId.make("thread:child:cancelled"),
            ThreadId.make("thread:child:delivered"),
          ] as const;
          const newerTaskId = NodeId.make("node:delegate:replacement");
          yield* events.write({
            events: [
              {
                id: EventId.make("ev:parent:subagents:1"),
                type: "subagent.updated",
                threadId: parentId,
                occurredAt: T0,
                payload: {
                  id: parentTaskIds[0],
                  threadId: parentId,
                  runId: null,
                  parentNodeId: parentRootNode,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: CLAUDE_A,
                  providerThreadId: null,
                  childThreadId: supersededChildren[0],
                  nativeTaskRef: null,
                  prompt: "Replaced worker",
                  title: "Replaced worker",
                  model: "claude-opus-4-6",
                  scopeKey: SpawnScopeKey.make("work:key-1"),
                  replacedByTaskId: newerTaskId,
                  status: "failed",
                  result: null,
                  startedAt: T0,
                  completedAt: T0,
                  updatedAt: T0,
                },
              },
              {
                id: EventId.make("ev:parent:subagents:2"),
                type: "subagent.updated",
                threadId: parentId,
                occurredAt: T0,
                payload: {
                  id: parentTaskIds[1],
                  threadId: parentId,
                  runId: null,
                  parentNodeId: parentRootNode,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: CLAUDE_A,
                  providerThreadId: null,
                  childThreadId: supersededChildren[1],
                  nativeTaskRef: null,
                  prompt: "Cancelled worker",
                  title: "Cancelled worker",
                  model: "claude-opus-4-6",
                  cancelledRunId: RunId.make("run:cancel"),
                  status: "cancelled",
                  result: null,
                  startedAt: T0,
                  completedAt: T0,
                  updatedAt: T0,
                },
              },
              {
                id: EventId.make("ev:parent:subagents:3"),
                type: "subagent.updated",
                threadId: parentId,
                occurredAt: T0,
                payload: {
                  id: parentTaskIds[2],
                  threadId: parentId,
                  runId: null,
                  parentNodeId: parentRootNode,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: CLAUDE_A,
                  providerThreadId: null,
                  childThreadId: supersededChildren[2],
                  nativeTaskRef: null,
                  prompt: "Delivered worker",
                  title: "Delivered worker",
                  model: "claude-opus-4-6",
                  status: "completed",
                  result: "Already delivered",
                  startedAt: T0,
                  completedAt: T0,
                  updatedAt: T0,
                },
              },
            ],
          });

          const failLockoutTurn = (input: {
            readonly turn: (typeof harness.turns)[number];
            readonly message: string;
            readonly resetAt: string;
          }) =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              const failed = yield* orchestrator.streamDomainEvents.pipe(
                Stream.filter(
                  (event) =>
                    event.type === "run.updated" &&
                    event.payload.id === input.turn.turn.runId &&
                    event.payload.status === "failed",
                ),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              );
              const providerTurnId = ProviderTurnId.make(
                `provider-turn:${input.turn.turn.attemptId}`,
              );
              yield* Queue.offer(input.turn.events, {
                type: "provider_turn.updated",
                driver: input.turn.driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: input.turn.turn.providerThread.id,
                  nodeId: input.turn.turn.rootNodeId,
                  runAttemptId: input.turn.turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: input.turn.turn.providerTurnOrdinal,
                  status: "failed",
                  startedAt: now,
                  completedAt: now,
                },
              });
              yield* Queue.offer(input.turn.events, {
                type: "turn.terminal",
                driver: input.turn.driver,
                providerThreadId: input.turn.turn.providerThread.id,
                providerTurnId,
                runOrdinal: input.turn.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                threadDisposition: "reusable",
                failure: {
                  class: "usage_limit",
                  code: "usage_limit",
                  message: input.message,
                  retryable: true,
                  resetAt: input.resetAt,
                },
              });
              yield* Fiber.join(failed);
              yield* worker.drain();
            });

          const startAndHitLimit = (input: {
            readonly threadId: ThreadId;
            readonly parent?: { readonly threadId: ThreadId; readonly nodeId: NodeId };
            readonly createdBy: "user" | "agent";
            readonly creationSource: "web" | "server";
            readonly scheduledTaskId?: ScheduledTaskId;
            readonly demandId: string;
          }) =>
            Effect.gen(function* () {
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create:${input.threadId}`),
                threadId: input.threadId,
                projectId,
                title: input.threadId,
                modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: harness.cwd,
                createdBy: input.createdBy,
                creationSource: input.creationSource,
              });
              if (input.parent !== undefined) {
                const created = (yield* orchestrator.getThreadProjection(input.threadId)).thread;
                yield* events.write({
                  events: [
                    {
                      id: EventId.make(`ev:lineage:${input.threadId}`),
                      type: "thread.metadata-updated",
                      threadId: input.threadId,
                      occurredAt: yield* DateTime.now,
                      payload: {
                        ...created,
                        lineage: {
                          parentThreadId: input.parent.threadId,
                          rootThreadId: input.parent.threadId,
                          relationshipToParent: "subagent" as const,
                        },
                        forkedFrom: {
                          type: "node" as const,
                          nodeId: input.parent.nodeId,
                        },
                      },
                    },
                  ],
                });
              }
              if (input.scheduledTaskId !== undefined) {
                const sql = yield* SqlClient.SqlClient;
                const nowIso = DateTime.formatIso(yield* DateTime.now);
                const nextRunIso = DateTime.formatIso(
                  DateTime.add(yield* DateTime.now, { days: 7 }),
                );
                yield* sql`
                  INSERT OR REPLACE INTO scheduled_tasks (
                    task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
                    model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
                    created_at, updated_at, next_run_at, last_run_at, last_run_status, run_count
                  ) VALUES (
                    ${input.scheduledTaskId}, ${input.scheduledTaskId}, 'Run scheduled task', 1, '{"type":"interval","everyMs":604800000}', ${projectId},
                    '{"type":"project"}', ${JSON.stringify({ instanceId: CLAUDE_A, model: "claude-opus-4-6" })}, 'full-access', 'default',
                    'user', 'web', ${nowIso}, ${nowIso}, ${nextRunIso}, ${nowIso}, 'running', 1
                  )
                `;
              }
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`run1:${input.threadId}`),
                threadId: input.threadId,
                messageId: MessageId.make(`msg1:${input.threadId}`),
                demandId: input.demandId,
                ...(input.scheduledTaskId === undefined
                  ? {}
                  : { scheduledTaskId: input.scheduledTaskId }),
                text: `Work for ${input.threadId}`,
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: input.createdBy,
                creationSource: input.creationSource,
              });
              yield* worker.drain();
              const active = harness.turns.at(-1)!;
              yield* failLockoutTurn({
                turn: active,
                message: "Claude weekly limit reached.",
                resetAt: lockoutEnd,
              });
              return (yield* orchestrator.getThreadProjection(input.threadId)).runs[0]!;
            });

          for (let i = 0; i < supersededChildren.length; i++) {
            const cid = supersededChildren[i]!;
            yield* startAndHitLimit({
              threadId: cid,
              parent: { threadId: parentId, nodeId: parentTaskIds[i]! },
              createdBy: "agent",
              creationSource: "server",
              demandId: `demand:${String(i + 1).repeat(64)}`,
            });
          }

          const scheduledA = ThreadId.make("thread:sched:a");
          const scheduledB = ThreadId.make("thread:sched:b");
          const userInteractive = ThreadId.make("thread:user:interactive");
          yield* startAndHitLimit({
            threadId: scheduledA,
            createdBy: "agent",
            creationSource: "server",
            scheduledTaskId: ScheduledTaskId.make("task:a"),
            demandId: `demand:${"a".repeat(64)}`,
          });
          yield* startAndHitLimit({
            threadId: scheduledB,
            createdBy: "agent",
            creationSource: "server",
            scheduledTaskId: ScheduledTaskId.make("task:b"),
            demandId: `demand:${"b".repeat(64)}`,
          });
          yield* startAndHitLimit({
            threadId: userInteractive,
            createdBy: "user",
            creationSource: "web",
            demandId: `demand:${"c".repeat(64)}`,
          });

          const allThreads = [...supersededChildren, scheduledA, scheduledB, userInteractive];
          const turnsBeforeLockout = harness.turns.length;

          // Replay 24 hourly ticks of lockout sweeps (UsageLimitRecoveryWorker + external Chat Doctor).
          for (let hour = 1; hour <= 24; hour++) {
            yield* TestClock.adjust("1 hour");
            const now = yield* DateTime.now;
            const nowMs = DateTime.toEpochMillis(now);

            const agRemaining = hour <= 12 ? 12 : 65;
            yield* Ref.set(harness.providersRef, [
              makeProvider({
                instanceId: CLAUDE_A,
                driver: CLAUDE_DRIVER,
                model: "claude-opus-4-6",
                remainingPercent: hour >= 18 ? 80 : 0,
                usageAllowed: hour >= 18,
                resetAt: lockoutEnd,
                now,
              }),
              makeProvider({
                instanceId: CODEX_A,
                driver: CODEX_DRIVER,
                model: "gpt-5.4",
                remainingPercent: hour >= 18 ? 80 : 0,
                usageAllowed: hour >= 18,
                resetAt: lockoutEnd,
                now,
              }),
              makeProvider({
                instanceId: ANTIGRAVITY_A,
                driver: ANTIGRAVITY_DRIVER,
                model: "gemini-4-neon",
                remainingPercent: agRemaining,
                now,
              }),
            ]);

            for (const tid of allThreads) {
              const proj = yield* orchestrator.getThreadProjection(tid);
              const latest = proj.runs.at(-1);
              if (latest === undefined || latest.status !== "failed") continue;

              const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
                (t) => t.id === tid,
              );
              if (shell !== undefined) {
                const cmd = limitRecoveryCommand(
                  {
                    ...shell,
                    latestRunProviderInstanceId: latest.providerInstanceId,
                    latestRunModel: latest.modelSelection.model,
                    latestRunUserMessageId: latest.userMessageId,
                    latestRunWorkDone: true,
                    latestRunStopRequested: false,
                  },
                  true,
                  nowMs,
                );
                if (cmd !== null) {
                  yield* orchestrator.dispatch(cmd).pipe(Effect.ignore);
                }
              }

              yield* orchestrator
                .dispatch({
                  type: "provider.switch",
                  commandId: CommandId.make(`doctor:switch:${tid}:h${hour}`),
                  threadId: tid,
                  modelSelection: { instanceId: ANTIGRAVITY_A, model: "gemini-4-neon" },
                })
                .pipe(Effect.ignore);
              yield* orchestrator
                .dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make(`doctor:resume:${tid}:h${hour}`),
                  threadId: tid,
                  messageId: MessageId.make(`doctor:msg:${tid}:h${hour}`),
                  ...(hour % 2 === 1 ? { manualContinuationOfRunId: latest.id } : {}),
                  text: "Continue on surviving provider.",
                  attachments: [],
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "agent",
                  creationSource: "mcp",
                })
                .pipe(Effect.ignore);
              yield* worker.drain();

              while (harness.turns.length > turnsBeforeLockout) {
                const started = harness.turns.pop()!;
                yield* failLockoutTurn({
                  turn: started,
                  message: "Surviving account limit reached.",
                  resetAt: DateTime.formatIso(DateTime.add(now, { hours: 2 })),
                });
              }
            }
          }

          let supersededDelegatesResumed = 0;
          for (const cid of supersededChildren) {
            const proj = yield* orchestrator.getThreadProjection(cid);
            if (proj.runs.length > 1) supersededDelegatesResumed += proj.runs.length - 1;
            assert.equal(proj.thread.settledOverride, "settled");
          }
          assert.equal(supersededDelegatesResumed, 0, "0 superseded delegates resumed");

          let crossProviderRawTranscriptResumes = 0;
          for (const tid of allThreads) {
            const proj = yield* orchestrator.getThreadProjection(tid);
            const recoveryRuns = proj.runs.filter((run) => run.ordinal > 1);
            assert.isAtMost(
              recoveryRuns.length,
              MAX_AUTOMATIC_RESUMES_PER_DEMAND,
              `at most 1 automatic resume for ${tid}`,
            );
            for (const run of recoveryRuns) {
              const handoff = proj.contextHandoffs.find((h) => h.targetRunId === run.id);
              if (handoff !== undefined) {
                if (handoff.strategy !== "checkpoint_summary" || handoff.history !== undefined) {
                  crossProviderRawTranscriptResumes += 1;
                }
              }
            }
          }
          assert.equal(
            crossProviderRawTranscriptResumes,
            0,
            "0 cross-provider raw-transcript resumes",
          );

          const userProj = yield* orchestrator.getThreadProjection(userInteractive);
          assert.lengthOf(userProj.runs, 2);
          const schedAProj = yield* orchestrator.getThreadProjection(scheduledA);
          assert.lengthOf(schedAProj.runs, 2);
          assert.isAtLeast(
            DateTime.toEpochMillis(schedAProj.runs[1]!.requestedAt),
            T0_MS + 13 * 60 * 60_000,
          );
          assert.isBelow(
            DateTime.toEpochMillis(userProj.runs[1]!.requestedAt),
            T0_MS + 2 * 60 * 60_000,
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it("enforces queued resume counting, threadStartedByUser fallbacks, Antigravity meter refusals, and multi-turn compact summary", () => {
    const now = DateTime.makeUnsafe(T0_MS);
    const threadId = ThreadId.make("thread:r2-policy");
    const baseRun: OrchestrationV2Run = {
      id: RunId.make("run:1"),
      threadId,
      ordinal: 1,
      providerInstanceId: CLAUDE_A,
      modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
      providerThreadId: null,
      userMessageId: MessageId.make("msg:1"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "failed",
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
      demandId: "demand:queued-cap" as never,
    };
    const queuedRecoveryRun: OrchestrationV2Run = {
      ...baseRun,
      id: RunId.make("run:2"),
      ordinal: 2,
      status: "queued",
      userMessageId: MessageId.make("msg:2"),
      startedAt: null,
      completedAt: null,
      recoveryOrigin: true,
    };
    const thread = makeStubThread({ id: threadId, createdBy: "agent" });
    assert.equal(
      countRecoveryResumesForDemand(
        { thread, runs: [baseRun, queuedRecoveryRun], messages: [] },
        "demand:queued-cap",
      ),
      1,
    );
    const capDecision = evaluateRecoveryResumeGuard({
      projection: { thread, runs: [baseRun, queuedRecoveryRun], messages: [] },
      targetRun: baseRun,
      targetInstanceId: CLAUDE_A,
      targetFailureClass: "usage_limit",
      targetResetAt: null,
      nowMs: T0_MS,
    });
    assert.equal(capDecision.kind, "cap_reached");

    // Missing firstMessage falls back to thread.createdBy === "user" (never unconditional true).
    assert.isFalse(
      threadStartedByUser({
        thread: makeStubThread({ id: threadId, createdBy: "agent" }),
        runs: [baseRun],
        messages: [],
      }),
    );
    assert.isTrue(
      threadStartedByUser({
        thread: makeStubThread({ id: threadId, createdBy: "user" }),
        runs: [baseRun],
        messages: [],
      }),
    );
    // A person typing in an agent-launched chat promotes it to user-participated.
    const humanMessage: OrchestrationV2ConversationMessage = {
      id: MessageId.make("msg:human"),
      threadId,
      runId: RunId.make("run:2"),
      nodeId: null,
      role: "user",
      text: "Please continue.",
      attachments: [],
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      createdAt: now,
      updatedAt: now,
    };
    assert.isTrue(
      threadStartedByUser({
        thread: makeStubThread({
          id: threadId,
          createdBy: "agent",
          launchedFrom: { threadId: ThreadId.make("t:p") },
        }),
        runs: [baseRun],
        messages: [humanMessage],
      }),
    );

    // Antigravity meter-scoped refusals ("gemini-default", "third-party") must defer matching models.
    const agProvider = makeProvider({
      instanceId: ANTIGRAVITY_A,
      driver: ANTIGRAVITY_DRIVER,
      model: "gemini-4-neon",
      remainingPercent: 80,
      now: DateTime.makeUnsafe(T0_MS - 120_000),
    });
    const agRefusals = new Map([
      [
        ANTIGRAVITY_A,
        [
          {
            refusedAt: DateTime.formatIso(DateTime.makeUnsafe(T0_MS - 60_000)),
            resetAt: DateTime.formatIso(DateTime.makeUnsafe(T0_MS + 3_600_000)),
            modelScope: "gemini-default",
          },
          {
            refusedAt: DateTime.formatIso(DateTime.makeUnsafe(T0_MS - 60_000)),
            resetAt: DateTime.formatIso(DateTime.makeUnsafe(T0_MS + 3_600_000)),
            modelScope: "third-party",
          },
        ],
      ],
    ]);
    assert.deepEqual(
      evaluateRecoveryScarcity({
        planOnly: undefined,
        providers: [agProvider],
        targetInstanceId: ANTIGRAVITY_A,
        targetModel: "gemini-4-neon",
        sourceDriver: CLAUDE_DRIVER,
        startedByUser: false,
        nowMs: T0_MS,
        recordedLimits: agRefusals,
      }),
      { kind: "defer", reason: "target_usage_limited" },
    );
    assert.deepEqual(
      evaluateRecoveryScarcity({
        planOnly: undefined,
        providers: [agProvider],
        targetInstanceId: ANTIGRAVITY_A,
        targetModel: "claude-opus-4-6",
        sourceDriver: CLAUDE_DRIVER,
        startedByUser: false,
        nowMs: T0_MS,
        recordedLimits: agRefusals,
      }),
      { kind: "defer", reason: "target_usage_limited" },
    );
    // Once a fresher meter reading proves room (after METER_REFUSAL_MIN_HOLD_MS),
    // the lifted refusal must not trigger spillover deferral.
    const agRefreshedBase = makeProvider({
      instanceId: ANTIGRAVITY_A,
      driver: ANTIGRAVITY_DRIVER,
      model: "gemini-4-neon",
      remainingPercent: 80,
      now,
    });
    const agRefreshed: ServerProvider = {
      ...agRefreshedBase,
      usageLimits: {
        ...agRefreshedBase.usageLimits!,
        windows: [
          {
            id: "gemini-default",
            kind: "session",
            scope: "gemini-default",
            label: "Gemini Default",
            usedPercent: 20,
            resetsAt: DateTime.formatIso(DateTime.add(now, { hours: 4 })),
            observedAt: DateTime.formatIso(now),
          },
        ],
      },
    };
    const codexSpillover = makeProvider({
      instanceId: CODEX_A,
      driver: CODEX_DRIVER,
      model: "gpt-5.4",
      remainingPercent: 25,
      now,
    });
    const liftedRefusals = new Map([
      [
        ANTIGRAVITY_A,
        [
          {
            refusedAt: DateTime.formatIso(DateTime.makeUnsafe(T0_MS - 65 * 60_000)),
            resetAt: DateTime.formatIso(DateTime.makeUnsafe(T0_MS + 3_600_000)),
            modelScope: "gemini-default",
          },
        ],
      ],
    ]);
    assert.deepEqual(
      evaluateRecoveryScarcity({
        planOnly: undefined,
        providers: [agRefreshed, codexSpillover],
        targetInstanceId: CODEX_A,
        targetModel: "gpt-5.4",
        sourceDriver: ANTIGRAVITY_DRIVER,
        startedByUser: false,
        nowMs: T0_MS,
        recordedLimits: liftedRefusals,
      }),
      { kind: "allow", reason: "sufficient_headroom" },
    );

    // Multi-turn compact recovery summary includes both Original goal and Latest request.
    const multiBase = {
      threadId: ThreadId.make("thread:multi-turn-summary"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    const summary = ContextHandoffService.makeCompactRecoverySummary({
      threadId: ThreadId.make("thread:multi-turn-summary"),
      fromProviderInstanceId: CLAUDE_A,
      toProviderInstanceId: ANTIGRAVITY_A,
      coveredRunOrdinals: { from: 1, to: 3 },
      items: [
        {
          ...multiBase,
          id: TurnItemId.make("item:u1"),
          runId: RunId.make("run:1"),
          nodeId: NodeId.make("node:u1"),
          ordinal: 1,
          type: "user_message",
          messageId: MessageId.make("msg:1"),
          inputIntent: "turn_start",
          text: "First goal: set up the auth layer.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
        {
          ...multiBase,
          id: TurnItemId.make("item:u3"),
          runId: RunId.make("run:3"),
          nodeId: NodeId.make("node:u3"),
          ordinal: 5,
          type: "user_message",
          messageId: MessageId.make("msg:3"),
          inputIntent: "turn_start",
          text: "Latest task: add refresh token rotation tests.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      ],
    });
    assert.include(summary, "Original goal: First goal: set up the auth layer.");
    assert.include(summary, "Latest request: Latest task: add refresh token rotation tests.");
  });

  it.effect(
    "persists recoveryOrigin on restart_active, skips queued-run.start on superseded delegates, keeps compact cross-provider handoffs, and preserves queued same-instance context",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0_MS);
        const now = yield* DateTime.now;
        const harness = yield* makeMultiProviderHarness(
          "r2-regressions",
          [
            makeProvider({
              instanceId: CODEX_A,
              driver: CODEX_DRIVER,
              model: "gpt-5.4",
              remainingPercent: 80,
              now,
            }),
            makeProvider({
              instanceId: CLAUDE_A,
              driver: CLAUDE_DRIVER,
              model: "claude-opus-4-6",
              remainingPercent: 80,
              now,
            }),
            makeProvider({
              instanceId: ANTIGRAVITY_A,
              driver: ANTIGRAVITY_DRIVER,
              model: "gemini-4-neon",
              remainingPercent: 80,
              now,
            }),
            makeProvider({
              instanceId: ANTIGRAVITY_B,
              driver: ANTIGRAVITY_DRIVER,
              model: "gemini-4-neon",
              remainingPercent: 80,
              now,
            }),
          ],
          { supportsSteeringByInterruptRestart: true },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const events = yield* EventSink.EventSinkV2;
          const projectId = ProjectId.make("project:r2-regressions");

          const takeTurn = (threadId: ThreadId, instanceId: ProviderInstanceId) => {
            const matching = harness.turns.filter(({ turn }) => turn.threadId === threadId);
            assert.lengthOf(matching, 1);
            const started = matching[0]!;
            assert.equal(started.instanceId, instanceId);
            harness.turns.splice(harness.turns.indexOf(started), 1);
            return started;
          };

          const finishTurn = (input: {
            readonly started: (typeof harness.turns)[number];
            readonly outcome: "completed" | "failed";
            readonly assistantText?: string;
            readonly errorMessage?: string;
            readonly networkFailure?: boolean;
          }) =>
            Effect.gen(function* () {
              const { started } = input;
              const waiter = yield* orchestrator.streamDomainEvents.pipe(
                Stream.filter(
                  (event) =>
                    event.type === "run.updated" &&
                    event.threadId === started.turn.threadId &&
                    event.payload.id === started.turn.runId &&
                    event.payload.status === input.outcome,
                ),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              );
              yield* Effect.yieldNow;
              const ts = yield* DateTime.now;
              const providerTurnId = ProviderTurnId.make(`provider-turn:${started.turn.attemptId}`);
              if (input.outcome === "completed") {
                if (input.assistantText !== undefined) {
                  yield* Queue.offer(started.events, {
                    type: "turn_item.updated",
                    driver: started.driver,
                    turnItem: {
                      id: TurnItemId.make(`item:a:${started.turn.runId}`),
                      threadId: started.turn.threadId,
                      runId: started.turn.runId,
                      nodeId: started.turn.rootNodeId,
                      providerThreadId: started.turn.providerThread.id,
                      providerTurnId,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 2,
                      type: "assistant_message",
                      messageId: MessageId.make(`msg:a:${started.turn.runId}`),
                      text: input.assistantText,
                      streaming: false,
                      title: null,
                      status: "completed",
                      startedAt: ts,
                      completedAt: ts,
                      updatedAt: ts,
                    },
                  });
                }
                yield* Queue.offer(started.events, {
                  type: "provider_turn.updated",
                  driver: started.driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: started.turn.providerThread.id,
                    nodeId: started.turn.rootNodeId,
                    runAttemptId: started.turn.attemptId,
                    nativeTurnRef: null,
                    ordinal: started.turn.providerTurnOrdinal,
                    status: "completed",
                    startedAt: ts,
                    completedAt: ts,
                  },
                });
                yield* Queue.offer(started.events, {
                  type: "turn.terminal",
                  driver: started.driver,
                  providerThreadId: started.turn.providerThread.id,
                  providerTurnId,
                  runOrdinal: started.turn.runOrdinal,
                  status: "completed",
                  failure: null,
                  threadDisposition: "reusable",
                });
              } else {
                const failure = input.networkFailure
                  ? {
                      class: "transport_error" as const,
                      code: "network",
                      message: "Network dropped",
                      retryable: true,
                    }
                  : {
                      class: "usage_limit" as const,
                      code: "usage_limit",
                      message: input.errorMessage ?? "Limit reached",
                      retryable: true,
                      resetAt: DateTime.formatIso(DateTime.add(ts, { hours: 2 })),
                    };
                yield* Queue.offer(started.events, {
                  type: "provider_turn.updated",
                  driver: started.driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: started.turn.providerThread.id,
                    nodeId: started.turn.rootNodeId,
                    runAttemptId: started.turn.attemptId,
                    nativeTurnRef: null,
                    ordinal: started.turn.providerTurnOrdinal,
                    status: "failed",
                    startedAt: ts,
                    completedAt: ts,
                  },
                });
                yield* Queue.offer(started.events, {
                  type: "turn.terminal",
                  driver: started.driver,
                  providerThreadId: started.turn.providerThread.id,
                  providerTurnId,
                  runOrdinal: started.turn.runOrdinal,
                  failureItemOrdinal: 3,
                  status: "failed",
                  failure,
                  threadDisposition: "reusable",
                });
              }
              yield* Fiber.join(waiter);
              yield* worker.drain();
            });

          // 1. In-place restart_active recovery persists recoveryOrigin: true so a second recovery is blocked.
          const restartThread = ThreadId.make("thread:restart-active-cap");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:restart-active-cap"),
            projectId,
            threadId: restartThread,
            title: "Restart active cap test",
            modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: harness.cwd,
            createdBy: "agent",
            creationSource: "server",
          });
          const runningTurnWaiter = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" &&
                event.threadId === restartThread &&
                event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* Effect.yieldNow;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("msg:restart-active:1"),
            threadId: restartThread,
            messageId: MessageId.make("m:restart-active:1"),
            text: "Start work that gets held on usage limit.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          });
          yield* worker.drain();
          yield* Fiber.join(runningTurnWaiter);
          assert.lengthOf(harness.turns, 1);
          harness.turns.shift();
          const beforeRestart = yield* orchestrator.getThreadProjection(restartThread);
          const run1 = beforeRestart.runs[0]!;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("recovery:restart-active:1"),
            threadId: restartThread,
            messageId: MessageId.make("m:recovery:restart-active:1"),
            automaticContinuationOfRunId: run1.id,
            modelSelection: { instanceId: ANTIGRAVITY_A, model: "gemini-4-neon" },
            text: "Continue after usage limit.",
            attachments: [],
            dispatchMode: { type: "restart_active", targetRunId: run1.id },
            createdBy: "user",
            creationSource: "server",
          });
          yield* worker.drain();
          const afterRestart = yield* orchestrator.getThreadProjection(restartThread);
          assert.isTrue(afterRestart.runs[0]!.recoveryOrigin);
          assert.equal(afterRestart.runs[0]!.providerInstanceId, ANTIGRAVITY_A);
          const restartHandoff = afterRestart.contextHandoffs.find(
            (h) => h.targetRunId === run1.id,
          );
          assert.isDefined(restartHandoff);
          assert.equal(restartHandoff!.strategy, "checkpoint_summary");
          assert.isUndefined(restartHandoff!.history);
          // Second recovery attempt on the same demand must hit the cap=1 guard.
          const secondRestartErr = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("recovery:restart-active:2"),
              threadId: restartThread,
              messageId: MessageId.make("m:recovery:restart-active:2"),
              automaticContinuationOfRunId: run1.id,
              modelSelection: { instanceId: ANTIGRAVITY_B, model: "gemini-4-neon" },
              text: "Second recovery attempt must be blocked.",
              attachments: [],
              dispatchMode: { type: "restart_active", targetRunId: run1.id },
              createdBy: "user",
              creationSource: "server",
            })
            .pipe(Effect.flip);
          assert.equal(secondRestartErr._tag, "OrchestratorRecoveryLimitReachedError");

          // 2. queued-run.start with respectRepoCapHold: true skips a superseded delegate.
          const parentId = ThreadId.make("thread:parent-qrs");
          const childId = ThreadId.make("thread:child-qrs");
          const scopeKey = SpawnScopeKey.make("scope:qrs-epoch");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:parent-qrs"),
            projectId,
            threadId: parentId,
            title: "Parent QRS",
            modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: harness.cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:child-qrs"),
            projectId,
            threadId: childId,
            title: "Child QRS",
            modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: harness.cwd,
            createdBy: "agent",
            creationSource: "mcp",
          });
          const childMeta = (yield* orchestrator.getThreadProjection(childId)).thread;
          yield* events.write({
            events: [
              {
                id: EventId.make("ev:lineage:child-qrs"),
                type: "thread.metadata-updated",
                threadId: childId,
                occurredAt: now,
                payload: {
                  ...childMeta,
                  lineage: {
                    parentThreadId: parentId,
                    rootThreadId: parentId,
                    relationshipToParent: "subagent" as const,
                  },
                  forkedFrom: {
                    type: "node" as const,
                    nodeId: NodeId.make("node:qrs:old"),
                  },
                },
              },
              {
                id: EventId.make("ev:subagent:qrs-old"),
                type: "subagent.updated",
                threadId: parentId,
                occurredAt: now,
                payload: {
                  id: NodeId.make("node:qrs:old"),
                  threadId: parentId,
                  runId: null,
                  parentNodeId: NodeId.make("node:parent-qrs:root"),
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: CLAUDE_A,
                  providerThreadId: null,
                  childThreadId: childId,
                  scopeKey,
                  replacedByTaskId: NodeId.make("node:qrs:new"),
                  nativeTaskRef: null,
                  prompt: "Old delegate",
                  title: "Old delegate",
                  model: "claude-opus-4-6",
                  status: "failed",
                  result: null,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("msg:child-qrs:1"),
            threadId: childId,
            messageId: MessageId.make("m:child-qrs:1"),
            text: "First delegate run.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          });
          yield* worker.drain();
          const qrsTurn1 = takeTurn(childId, CLAUDE_A);
          // Queue a follow-up run while run 1 is active, then fail run 1 so the queue stays held.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("msg:child-qrs:queued"),
            threadId: childId,
            messageId: MessageId.make("m:child-qrs:queued"),
            text: "Queued work.",
            attachments: [],
            explicitQueue: true,
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* finishTurn({ started: qrsTurn1, outcome: "failed" });
          const qrsProj = yield* orchestrator.getThreadProjection(childId);
          const queuedRun = qrsProj.runs.find((r) => r.status === "queued")!;
          assert.isDefined(queuedRun);
          const staleStart = {
            type: "queued-run.start",
            commandId: CommandId.make("qrs:superseded"),
            threadId: childId,
            runId: queuedRun.id,
            respectRepoCapHold: true,
          } as const;
          const skipped = yield* orchestrator.dispatch(staleStart);
          assert.isTrue(
            skipped.storedEvents.some(
              ({ event }) =>
                event.type === "turn-item.updated" &&
                event.payload.type === "system_notice" &&
                event.payload.message.includes("newer task"),
            ),
          );
          const replay = yield* orchestrator.dispatch(staleStart);
          assert.isTrue(replay.replayed);
          yield* worker.drain();
          assert.isFalse(harness.turns.some(({ turn }) => turn.threadId === childId));
          const qrsAfter = yield* orchestrator.getThreadProjection(childId);
          assert.equal(qrsAfter.runs.find((run) => run.id === queuedRun.id)?.status, "queued");
          assert.isNull(qrsAfter.thread.settledOverride);

          // 3. Multi-step cross-provider recovery: run 1 on Claude -> run 2 on Antigravity A ->
          // recovery onto Antigravity B (same driver as activeProviderThread, but covered runs include Claude)
          // must still produce a compact checkpoint_summary with 0 raw transcript messages.
          const multiStepThread = ThreadId.make("thread:multi-step-cross-provider");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:multi-step"),
            projectId,
            threadId: multiStepThread,
            title: "Multi-step cross-provider",
            modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: harness.cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("msg:multi-step:1"),
            threadId: multiStepThread,
            messageId: MessageId.make("m:multi-step:1"),
            text: "Run 1 on Claude produces raw Claude transcript.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* finishTurn({
            started: takeTurn(multiStepThread, CLAUDE_A),
            outcome: "completed",
            assistantText: "RAW_CLAUDE_TRANSCRIPT_SECRET",
          });
          // Run 2 (normal user turn) switches to Antigravity A and fails.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("msg:multi-step:2"),
            threadId: multiStepThread,
            messageId: MessageId.make("m:multi-step:2"),
            modelSelection: { instanceId: ANTIGRAVITY_A, model: "gemini-4-neon" },
            text: "Run 2 on Antigravity A fails on usage limit.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* finishTurn({
            started: takeTurn(multiStepThread, ANTIGRAVITY_A),
            outcome: "failed",
            errorMessage: "Antigravity A limit reached",
          });
          const msProjBefore = yield* orchestrator.getThreadProjection(multiStepThread);
          const msRun2 = msProjBefore.runs[1]!;
          assert.equal(msRun2.providerInstanceId, ANTIGRAVITY_A);
          assert.equal(msRun2.status, "failed");
          // Recovery fails over from Antigravity A to Antigravity B (same driver, different instance,
          // coveredRuns still includes run 1 on claudeAgent).
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("recovery:multi-step:3"),
            threadId: multiStepThread,
            messageId: MessageId.make("m:recovery:multi-step:3"),
            automaticContinuationOfRunId: msRun2.id,
            modelSelection: { instanceId: ANTIGRAVITY_B, model: "gemini-4-neon" },
            text: "Continue on Antigravity B.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "server",
          });
          const pending = (yield* orchestrator.getThreadProjection(multiStepThread)).runs[2]!;
          assert.isDefined(pending.memoryAdmission);
          assert.isUndefined(pending.memoryAdmission?.admittedAt);
          yield* orchestrator.dispatch({
            type: "run.memory-admit",
            commandId: CommandId.make("admit:multi-step:3"),
            threadId: multiStepThread,
            runId: pending.id,
          });
          yield* worker.drain();
          const msTurn3 = takeTurn(multiStepThread, ANTIGRAVITY_B);
          assert.equal(msTurn3.turn.runId, pending.id);
          assert.notInclude(msTurn3.turn.message.text, "RAW_CLAUDE_TRANSCRIPT_SECRET");
          const msProjAfter = yield* orchestrator.getThreadProjection(multiStepThread);
          const msRun3 = msProjAfter.runs[2]!;
          const msHandoff = msProjAfter.contextHandoffs.find((h) => h.targetRunId === msRun3.id);
          assert.isDefined(msHandoff);
          assert.equal(msHandoff!.strategy, "checkpoint_summary");
          assert.isUndefined(msHandoff!.history);
          assert.notInclude(msHandoff!.summaryText, "RAW_CLAUDE_TRANSCRIPT_SECRET");
          assert.include(msHandoff!.summaryText, "Original goal:");
          assert.include(msHandoff!.summaryText, "Latest request: Run 2 on Antigravity A");

          const threadId = ThreadId.make("thread:queued-same-instance");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:queued-same"),
            projectId,
            threadId,
            title: "Queued recovery after a provider switch",
            modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: harness.cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const startUserTurn = (index: number, instanceId: ProviderInstanceId) =>
            Effect.gen(function* () {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`msg:queued-same:${index}`),
                threadId,
                messageId: MessageId.make(`m:queued-same:${index}`),
                modelSelection: {
                  instanceId,
                  model: instanceId === CLAUDE_A ? "claude-opus-4-6" : "gpt-5.4",
                },
                text: `User request ${index}`,
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: "user",
                creationSource: "web",
              });
              yield* worker.drain();
              return takeTurn(threadId, instanceId);
            });
          yield* finishTurn({
            started: yield* startUserTurn(1, CLAUDE_A),
            outcome: "completed",
            assistantText: "Claude answer",
          });
          const failed = yield* startUserTurn(2, CODEX_A);
          yield* finishTurn({ started: failed, outcome: "failed", networkFailure: true });
          const active = yield* startUserTurn(3, CODEX_A);
          assert.equal(active.turn.providerThread.id, failed.turn.providerThread.id);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("recovery:queued-same"),
            threadId,
            messageId: MessageId.make("m:recovery:queued-same"),
            automaticContinuationOfRunId: failed.turn.runId,
            text: "Continue.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "server",
          });
          const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          assert.equal(queued.status, "queued");
          assert.equal(queued.providerInstanceId, CODEX_A);
          yield* finishTurn({
            started: active,
            outcome: "completed",
            assistantText: "Codex answer",
          });
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          const resumed = takeTurn(threadId, CODEX_A);
          assert.equal(resumed.turn.runId, queued.id);
          assert.equal(resumed.turn.providerThread.id, active.turn.providerThread.id);
          assert.deepEqual(
            resumed.turn.providerThread.nativeThreadRef,
            active.turn.providerThread.nativeThreadRef,
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  describe("one gate before any stopped run resumes", () => {
    const projectId = ProjectId.make("project:resume-gate");
    const doctor = ThreadId.make("thread:chat-doctor");
    const T0_S = Math.floor(T0_MS / 1000);
    const HELD_ATTEMPT = RunAttemptId.make("attempt:held-for-usage");
    const resumers = ["network recovery", "Chat Doctor"] as const;
    type Resumer = (typeof resumers)[number];

    const resumeCommand = (resumer: Resumer, threadId: ThreadId, runId: RunId, key: string) =>
      resumer === "network recovery"
        ? ({
            type: "message.dispatch",
            commandId: CommandId.make(`network-resume:${key}`),
            messageId: MessageId.make(`network-resume:${key}`),
            threadId,
            manualContinuationOfRunId: runId,
            automaticContinuationOfRunId: runId,
            text: "Continue.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "server",
          } as const)
        : ({
            type: "message.dispatch",
            commandId: CommandId.make(`doctor-resume:${key}`),
            messageId: MessageId.make(`doctor-resume:${key}`),
            threadId,
            senderThreadId: doctor,
            manualContinuationOfRunId: runId,
            text: "Continue from where you stopped.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "mcp",
          } as const);

    /** Stops `run` the way `stoppedRun` describes. */
    const stopRun = Effect.fnUntraced(function* (
      run: OrchestrationV2Run,
      stoppedBy: "network" | "person" | "usage-limit" | "usage-hold",
    ) {
      const sink = yield* EventSink.EventSinkV2;
      const { threadId } = run;
      const now = yield* DateTime.now;
      const item = {
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      } as const;
      yield* sink.write({
        commandId: CommandId.make(`stop:${run.id}`),
        events: [
          {
            id: EventId.make(`stop-item:${run.id}`),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload:
              stoppedBy === "usage-hold"
                ? {
                    ...item,
                    id: TurnItemId.make(`stop-item:${run.id}`),
                    type: "error",
                    status: "running",
                    completedAt: null,
                    title: "Usage limit",
                    failure: {
                      class: "usage_limit",
                      code: "usage_limit",
                      message: "Usage limit reached",
                      retryable: true,
                      resetAt: DateTime.formatIso(DateTime.add(now, { hours: 4 })),
                    },
                  }
                : stoppedBy === "usage-limit"
                  ? {
                      ...item,
                      id: TurnItemId.make(`stop-item:${run.id}`),
                      type: "error",
                      status: "failed",
                      title: "Usage limit",
                      failure: {
                        class: "usage_limit",
                        code: "usage_limit",
                        message: "Usage limit reached",
                        retryable: true,
                        resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
                      },
                    }
                  : stoppedBy === "person"
                    ? {
                        ...item,
                        id: TurnItemId.make(`stop-item:${run.id}`),
                        type: "run_interrupt_request",
                        status: "completed",
                        title: "Interrupt requested",
                        message: "Stopped by its person",
                      }
                    : {
                        ...item,
                        id: TurnItemId.make(`stop-item:${run.id}`),
                        type: "error",
                        status: "failed",
                        title: "Network dropped",
                        failure: {
                          class: "transport_error",
                          code: "network",
                          message: "Network dropped",
                          retryable: true,
                        },
                      },
          },
          {
            id: EventId.make(`stop-run:${run.id}`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload:
              stoppedBy === "usage-hold"
                ? {
                    ...run,
                    status: "running",
                    activeAttemptId: HELD_ATTEMPT,
                    startedAt: now,
                    completedAt: null,
                  }
                : {
                    ...run,
                    status: stoppedBy === "person" ? "interrupted" : "failed",
                    startedAt: now,
                    completedAt: now,
                  },
          },
        ],
      });
    });

    /**
     * A thread whose only run failed on the network at T0, failed on a usage limit that resets an
     * hour later, was stopped by its person then, or has been held by its provider on a usage limit
     * since then.
     */
    const stoppedRun = Effect.fnUntraced(function* (input: {
      readonly threadId: ThreadId;
      readonly worktreePath: string;
      readonly branch?: string;
      readonly scopeKey?: SpawnScopeKey;
      readonly stoppedBy?: "person" | "usage-limit" | "usage-hold";
      readonly modelSelection?: { readonly instanceId: ProviderInstanceId; readonly model: string };
      readonly scheduledTaskId?: ScheduledTaskId;
      /** An agent's messages queued behind the run before it stopped. */
      readonly queuedBehind?: ReadonlyArray<string>;
    }) {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId } = input;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        projectId,
        threadId,
        title: threadId,
        modelSelection: input.modelSelection ?? { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: input.branch ?? null,
        worktreePath: input.worktreePath,
        ...(input.scopeKey === undefined ? {} : { scopeKey: input.scopeKey }),
        createdBy: "agent",
        creationSource: "mcp",
      });
      if (input.scheduledTaskId !== undefined) {
        const sql = yield* SqlClient.SqlClient;
        const startedIso = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: -1 }));
        yield* sql`
          INSERT OR REPLACE INTO scheduled_tasks (
            task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
            model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
            created_at, updated_at, next_run_at, last_run_at, last_run_status, run_count
          ) VALUES (
            ${input.scheduledTaskId}, 'Governance', 'Do the work.', 1, '{"type":"interval","everyMs":604800000}', ${projectId},
            '{"type":"project"}', ${JSON.stringify({ instanceId: CLAUDE_A, model: "claude-opus-4-6" })}, 'full-access', 'default',
            'user', 'web', ${startedIso}, ${startedIso}, ${startedIso}, ${startedIso}, 'running', 1
          )
        `;
      }
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`start:${threadId}`),
        messageId: MessageId.make(`start:${threadId}`),
        threadId,
        ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
        text: "Do the work.",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      for (const key of input.queuedBehind ?? []) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(key),
          messageId: MessageId.make(key),
          threadId,
          text: `Then ${key}.`,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        });
      }
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      yield* stopRun(run, input.stoppedBy ?? "network");
      return run;
    });

    /** CLI starts on the thread once held automatic starts are admitted, as with memory to spare. */
    const cliStartsFor = (
      turns: ReadonlyArray<{ readonly turn: { readonly threadId: ThreadId } }>,
      threadId: ThreadId,
    ) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* worker.drain();
        for (const run of (yield* orchestrator.getThreadProjection(threadId)).runs) {
          if (run.memoryAdmission === undefined || run.memoryAdmission.admittedAt !== undefined)
            continue;
          yield* orchestrator.dispatch({
            type: "run.memory-admit",
            commandId: CommandId.make(`admit:${run.id}`),
            threadId,
            runId: run.id,
          });
        }
        yield* worker.drain();
        return turns.filter(({ turn }) => turn.threadId === threadId).length;
      });

    /**
     * A project checkout with `main` pushed to its origin, and the thread's own worktree on
     * `feature/gate`, all made an hour before T0.
     */
    const gitWorktree = Effect.fnUntraced(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const root = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-resume-gate-" }),
      );
      const checkout = path.join(root, "project");
      const worktree = path.join(root, "worktree");
      const git = (cwd: string, args: ReadonlyArray<string>, at = T0_S - 3600) =>
        driver.execute({
          operation: "test.resumeGate",
          cwd,
          args,
          env: {
            ...process.env,
            GIT_AUTHOR_DATE: `@${at} +0000`,
            GIT_COMMITTER_DATE: `@${at} +0000`,
          },
        });
      const commit = Effect.fnUntraced(function* (cwd: string, file: string, at: number) {
        yield* fileSystem.writeFileString(path.join(cwd, file), `${file}\n`);
        yield* git(cwd, ["add", "."], at);
        yield* git(cwd, ["commit", "-q", "-m", file], at);
      });
      yield* fileSystem.makeDirectory(checkout, { recursive: true });
      yield* git(checkout, ["init", "-q", "-b", "main"]);
      yield* git(checkout, ["config", "user.name", "Test"]);
      yield* git(checkout, ["config", "user.email", "test@example.test"]);
      yield* commit(checkout, "README.md", T0_S - 3600);
      const origin = path.join(root, "origin.git");
      yield* git(root, ["init", "-q", "--bare", "-b", "main", origin]);
      yield* git(checkout, ["remote", "add", "origin", origin]);
      yield* git(checkout, ["push", "-q", "origin", "main"]);
      yield* git(checkout, ["worktree", "add", "-q", "-b", "feature/gate", worktree]);
      return { root, checkout, worktree, commit, git };
    });

    /**
     * A task folder laid out with no repository, in which its agent later checked out the project's
     * repository on `feature/repo-a`. The thread works in the folder itself.
     */
    const laterTaskFolderCheckout = Effect.fnUntraced(function* (
      fixture: Effect.Success<ReturnType<typeof gitWorktree>>,
    ) {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const projects = yield* ProjectStore.ProjectStoreV2.pipe(Effect.provide(ProjectStore.layer));
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      yield* projects.apply({
        sequence: 0,
        eventId: EventId.make(`created:${projectId}`),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "Resume gate",
          workspaceRoot: fixture.root,
          defaultModelSelection: null,
          scripts: [],
          createdAt,
          updatedAt: createdAt,
        },
      });
      const taskFolders = yield* TaskFolderStore.TaskFolderStore.pipe(
        Effect.provide(TaskFolderStore.layer),
      );
      const folderRoot = path.join(fixture.root, "task");
      yield* fileSystem.makeDirectory(folderRoot, { recursive: true });
      yield* taskFolders.put({
        root: folderRoot,
        projectId,
        projectRoot: fixture.root,
        anchor: fixture.root,
        projectPath: folderRoot,
        projectIsWorktree: false,
        repositories: [],
      });
      const repository = path.join(folderRoot, "project");
      yield* fixture.git(fixture.checkout, [
        "worktree",
        "add",
        "-q",
        "-b",
        "feature/repo-a",
        repository,
      ]);
      return { folderRoot, repository };
    });

    /** Makes `childId` a delegate of `parentId` as delegation records it, or its fork. */
    const delegateOf = Effect.fnUntraced(function* (
      childId: ThreadId,
      parentId: ThreadId,
      relationshipToParent: "subagent" | "fork" = "subagent",
      reviewAssignment?: OrchestrationV2AppThread["reviewAssignment"],
    ) {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const child = (yield* orchestrator.getThreadProjection(childId)).thread;
      yield* sink.write({
        commandId: CommandId.make(`lineage:${childId}`),
        events: [
          {
            id: EventId.make(`lineage:${childId}`),
            type: "thread.metadata-updated",
            threadId: childId,
            occurredAt: yield* DateTime.now,
            payload: {
              ...child,
              ...(reviewAssignment && { reviewAssignment }),
              lineage: {
                parentThreadId: parentId,
                rootThreadId: parentId,
                relationshipToParent,
              },
            },
          },
        ],
      });
    });

    /** A thread with no run, as `thread.create` leaves it. */
    const createThread = (input: {
      readonly threadId: ThreadId;
      readonly worktreePath: string;
      readonly branch?: string;
      readonly scopeKey?: SpawnScopeKey;
      readonly projectId?: ProjectId;
    }) =>
      Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
        orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${input.threadId}`),
          projectId: input.projectId ?? projectId,
          threadId: input.threadId,
          title: input.threadId,
          modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: input.branch ?? null,
          worktreePath: input.worktreePath,
          ...(input.scopeKey === undefined ? {} : { scopeKey: input.scopeKey }),
          createdBy: "agent",
          creationSource: "mcp",
        }),
      );

    const refusalOf = (error: { readonly _tag: string }) => ({
      tag: error._tag,
      reason: "reason" in error ? error.reason : undefined,
    });

    const gateHarness = (name: string, options?: Parameters<typeof guardHarness>[1]) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0_MS);
        return yield* guardHarness(name, options);
      });

    it.effect.each([true, false])(
      "checks expiring credits at a delegated plan reset with planOnly=%s",
      (planOnly) =>
        Effect.gen(function* () {
          const harness = yield* gateHarness("resume-gate-plan-reset");
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const parentId = ThreadId.make("thread:plan-parent");
            const threadId = ThreadId.make("thread:plan-child");
            yield* createThread({ threadId: parentId, worktreePath: harness.cwd });
            const run = yield* stoppedRun({
              threadId,
              worktreePath: harness.cwd,
              stoppedBy: "usage-limit",
            });
            yield* delegateOf(threadId, parentId, "subagent", {
              handle: "review_scoped",
              ...(planOnly && { planOnly: true as const }),
            });
            const now = DateTime.add(T0, { hours: 2 });
            yield* TestClock.setTime(DateTime.toEpochMillis(now));
            const cycleEnd = DateTime.formatIso(DateTime.add(now, { days: 5 }));
            yield* Ref.set(harness.providersRef, [
              {
                ...makeProvider({
                  instanceId: CLAUDE_A,
                  driver: CLAUDE_DRIVER,
                  model: run.modelSelection.model,
                  now,
                  remainingPercent: 98,
                  resetAt: DateTime.formatIso(DateTime.add(now, { days: 7 })),
                }),
                auth: { status: "authenticated", funding: "included" },
                payPerUse: {
                  linkedPlanInstanceId: CLAUDE_A,
                  grantUsd: 50,
                  cycleStart: DateTime.formatIso(T0),
                  cycleEnd,
                  billingConfirmedUntil: cycleEnd,
                  balanceState: "available",
                  checkedAt: DateTime.formatIso(now),
                  spendUsd: 0,
                  estimatedRemainingUsd: 50,
                  spendSource: "metered",
                  meteringStartedAt: DateTime.formatIso(T0),
                  unpricedUsage: false,
                },
              },
            ]);
            const resume = orchestrator.dispatch(
              resumeCommand("network recovery", threadId, run.id, "plan-reset"),
            );
            if (planOnly) {
              yield* resume;
              const { runs } = yield* orchestrator.getThreadProjection(threadId);
              assert.lengthOf(runs, 2);
              assert.isTrue(runs[1]!.recoveryOrigin);
            } else {
              assert.deepEqual(refusalOf(yield* resume.pipe(Effect.flip)), {
                tag: "OrchestratorRecoveryDeferredError",
                reason: "target_would_spend_credits",
              });
            }
          }).pipe(Effect.provide(harness.layer));
        }),
    );

    it.effect.each(resumers)(
      "refuses %s for a run its person stopped, without starting a CLI",
      (resumer) =>
        Effect.gen(function* () {
          const harness = yield* gateHarness(`resume-gate-stopped-${resumer}`);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const threadId = ThreadId.make("thread:stopped-by-person");
            const run = yield* stoppedRun({
              threadId,
              worktreePath: harness.cwd,
              stoppedBy: "person",
            });
            const refusal = yield* orchestrator
              .dispatch(resumeCommand(resumer, threadId, run.id, "stopped"))
              .pipe(Effect.flip);
            assert.deepEqual(
              {
                tag: refusal._tag,
                reason: "reason" in refusal ? refusal.reason : undefined,
                cliStarts: yield* cliStartsFor(harness.turns, threadId),
              },
              { tag: "OrchestratorResumeRefusedError", reason: "stopped", cliStarts: 0 },
            );
          }).pipe(Effect.provide(harness.layer));
        }),
    );

    it.effect("lets only the first of two resumers continue a failed run", () =>
      Effect.gen(function* () {
        const harness = yield* gateHarness("resume-gate-double");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const threadId = ThreadId.make("thread:double-resume");
          const run = yield* stoppedRun({ threadId, worktreePath: harness.cwd });
          yield* orchestrator.dispatch(
            resumeCommand("network recovery", threadId, run.id, "first"),
          );
          const second = yield* orchestrator
            .dispatch(resumeCommand("Chat Doctor", threadId, run.id, "second"))
            .pipe(Effect.flip);
          assert.deepEqual(
            {
              refused: second._tag === "OrchestratorDispatchError" ? second.cause : second._tag,
              cliStarts: yield* cliStartsFor(harness.turns, threadId),
            },
            { refused: "This thread can no longer be resumed from that run.", cliStarts: 1 },
          );
        }).pipe(Effect.provide(harness.layer));
      }),
    );

    it.effect.each(resumers)(
      "refuses %s once a later thread holds the run's scope key, without starting a CLI",
      (resumer) =>
        Effect.gen(function* () {
          const harness = yield* gateHarness(`resume-gate-claim-${resumer}`);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const scopeKey = SpawnScopeKey.make("ado:10774:1");
            const threadId = ThreadId.make("thread:claim-moved");
            const run = yield* stoppedRun({ threadId, worktreePath: harness.cwd, scopeKey });
            yield* TestClock.adjust("1 minute");
            yield* stoppedRun({
              threadId: ThreadId.make("thread:claim-holder"),
              worktreePath: harness.cwd,
              scopeKey,
            });
            const refusal = yield* orchestrator
              .dispatch(resumeCommand(resumer, threadId, run.id, "claim"))
              .pipe(Effect.flip);
            assert.deepEqual(
              {
                tag: refusal._tag,
                reason: "reason" in refusal ? refusal.reason : undefined,
                cliStarts: yield* cliStartsFor(harness.turns, threadId),
              },
              { tag: "OrchestratorResumeRefusedError", reason: "scope_taken", cliStarts: 0 },
            );
          }).pipe(Effect.provide(harness.layer));
        }),
    );

    it.effect("refuses a resumer whose abort-recovery lease another owner holds", () =>
      Effect.gen(function* () {
        const harness = yield* gateHarness("resume-gate-lease");
        yield* Effect.gen(function* () {
          const { orchestrator, threadId, first, send, abort } = yield* guardFixture(harness.cwd);
          yield* abort(first);
          yield* orchestrator.dispatch(send("lease-owner"));
          const before = yield* cliStartsFor(harness.turns, threadId);
          const refusal = yield* orchestrator
            .dispatch({
              ...send("stale-lease"),
              senderThreadId: doctor,
              manualContinuationOfRunId: first.id,
            })
            .pipe(Effect.flip);
          assert.deepEqual(
            {
              tag: refusal._tag,
              newCliStarts: (yield* cliStartsFor(harness.turns, threadId)) - before,
            },
            { tag: "OrchestratorRecoveryDeferredError", newCliStarts: 0 },
          );
        }).pipe(Effect.provide(harness.layer));
      }),
    );

    it.effect.each(resumers)(
      "refuses %s when the run's own worktree branch moved after it stopped",
      (resumer) =>
        Effect.gen(function* () {
          const harness = yield* gateHarness(`resume-gate-branch-${resumer}`);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const { worktree, commit } = yield* gitWorktree();
            const threadId = ThreadId.make("thread:branch-moved");
            const run = yield* stoppedRun({
              threadId,
              worktreePath: worktree,
              branch: "feature/gate",
            });
            yield* commit(worktree, "someone-else.txt", T0_S + 60);
            const refusal = yield* orchestrator
              .dispatch(resumeCommand(resumer, threadId, run.id, "branch"))
              .pipe(Effect.flip);
            assert.deepEqual(
              {
                tag: refusal._tag,
                reason: "reason" in refusal ? refusal.reason : undefined,
                cliStarts: yield* cliStartsFor(harness.turns, threadId),
              },
              { tag: "OrchestratorResumeRefusedError", reason: "branch_moved", cliStarts: 0 },
            );
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
    );

    it.effect(
      "defers a task folder thread's resume while its project cannot be read, then resumes it",
      () =>
        Effect.gen(function* () {
          const unreadable = yield* Ref.make(false);
          const harness = yield* gateHarness("resume-gate-task-folder-project-unreadable", {
            wrapWorkspaceFoldersProjectStore: (store) => ({
              ...store,
              get: (id) =>
                Effect.flatMap(Ref.get(unreadable), (failing) =>
                  failing
                    ? Effect.fail(
                        new ProjectStore.ProjectStoreV2Error({ operation: "get", cause: "locked" }),
                      )
                    : store.get(id),
                ),
            }),
          });
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const fixture = yield* gitWorktree();
            const { folderRoot } = yield* laterTaskFolderCheckout(fixture);
            const threadId = ThreadId.make("thread:task-folder-project-unreadable");
            const run = yield* stoppedRun({
              threadId,
              worktreePath: folderRoot,
              branch: "feature/repo-a",
            });
            const resume = resumeCommand(
              "network recovery",
              threadId,
              run.id,
              "project-unreadable",
            );
            yield* Ref.set(unreadable, true);
            const held = yield* orchestrator.dispatch(resume).pipe(Effect.flip);
            const heldStarts = yield* cliStartsFor(harness.turns, threadId);
            yield* Ref.set(unreadable, false);
            const again = yield* orchestrator.dispatch(resume).pipe(Effect.result);
            assert.deepEqual(
              {
                held: held._tag,
                heldStarts,
                again: Result.isSuccess(again),
                cliStarts: yield* cliStartsFor(harness.turns, threadId),
              },
              {
                held: "OrchestratorRecoveryDeferredError",
                heldStarts: 0,
                again: true,
                cliStarts: 1,
              },
            );
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
    );

    it.effect(
      "refuses a resume once a repository checked out into its task folder later moved its branch",
      () =>
        Effect.gen(function* () {
          const harness = yield* gateHarness("resume-gate-later-task-folder-checkout");
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const fixture = yield* gitWorktree();
            const { folderRoot, repository } = yield* laterTaskFolderCheckout(fixture);
            const threadId = ThreadId.make("thread:later-checkout-moved");
            const run = yield* stoppedRun({
              threadId,
              worktreePath: folderRoot,
              branch: "feature/repo-a",
            });
            yield* fixture.commit(repository, "someone-else.txt", T0_S + 60);
            const refusal = yield* orchestrator
              .dispatch(resumeCommand("network recovery", threadId, run.id, "later-checkout"))
              .pipe(Effect.flip);
            assert.deepEqual(
              {
                ...refusalOf(refusal),
                cliStarts: yield* cliStartsFor(harness.turns, threadId),
              },
              { tag: "OrchestratorResumeRefusedError", reason: "branch_moved", cliStarts: 0 },
            );
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
    );

    it.effect.each(resumers)("lets %s resume a failed run although main moved", (resumer) =>
      Effect.gen(function* () {
        const harness = yield* gateHarness(`resume-gate-valid-${resumer}`);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const { checkout, worktree, commit } = yield* gitWorktree();
          const threadId = ThreadId.make("thread:main-moved");
          const run = yield* stoppedRun({
            threadId,
            worktreePath: worktree,
            branch: "feature/gate",
          });
          yield* commit(checkout, "landed-on-main.txt", T0_S + 60);
          yield* orchestrator.dispatch(resumeCommand(resumer, threadId, run.id, "valid"));
          assert.equal(yield* cliStartsFor(harness.turns, threadId), 1);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
    );

    it.effect("refuses the chat's delegator continuing a run its person stopped", () =>
      Effect.gen(function* () {
        const harness = yield* gateHarness("resume-gate-delegator");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const delegator = ThreadId.make("thread:delegator");
          const threadId = ThreadId.make("thread:delegated-stopped");
          yield* createThread({ threadId: delegator, worktreePath: harness.cwd });
          const run = yield* stoppedRun({
            threadId,
            worktreePath: harness.cwd,
            stoppedBy: "person",
          });
          yield* delegateOf(threadId, delegator);
          const refusal = yield* orchestrator
            .dispatch({
              ...resumeCommand("Chat Doctor", threadId, run.id, "delegator"),
              senderThreadId: delegator,
            })
            .pipe(Effect.flip);
          assert.deepEqual(
            { ...refusalOf(refusal), cliStarts: yield* cliStartsFor(harness.turns, threadId) },
            { tag: "OrchestratorResumeRefusedError", reason: "stopped", cliStarts: 0 },
          );
        }).pipe(Effect.provide(harness.layer));
      }),
    );

    it.effect("refuses Chat Doctor once a person stopped the run a guard had aborted", () =>
      Effect.gen(function* () {
        const harness = yield* gateHarness("resume-gate-guard-then-stop");
        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const { orchestrator, threadId, first, abort } = yield* guardFixture(harness.cwd);
          yield* abort(first);
          const now = yield* DateTime.now;
          const interrupted = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          yield* sink.write({
            commandId: CommandId.make("guard-interrupt-request"),
            events: [
              {
                id: EventId.make("guard-interrupt-request"),
                type: "turn-item.updated",
                threadId,
                runId: first.id,
                occurredAt: now,
                payload: {
                  id: IdAllocator.derive.runSignalTurnItem({
                    runId: first.id,
                    signal: "interrupt-request",
                  }),
                  type: "run_interrupt_request",
                  threadId,
                  runId: first.id,
                  nodeId: first.rootNodeId,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  status: "completed",
                  title: "Interrupt requested",
                  message: "The run looped.",
                  guardAbort: interrupted.abort!,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("person-stop-after-guard"),
            threadId,
          });
          const refusal = yield* orchestrator
            .dispatch(resumeCommand("Chat Doctor", threadId, first.id, "guard-then-stop"))
            .pipe(Effect.flip);
          assert.deepEqual(
            { ...refusalOf(refusal), cliStarts: yield* cliStartsFor(harness.turns, threadId) },
            { tag: "OrchestratorResumeRefusedError", reason: "stopped", cliStarts: 0 },
          );
        }).pipe(Effect.provide(harness.layer));
      }),
    );

    it.effect.each(resumers)(
      "holds %s for a later pass when its worktree is no repository Git can read",
      (resumer) =>
        Effect.gen(function* () {
          const harness = yield* gateHarness(`resume-gate-unreadable-${resumer}`);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const { checkout } = yield* gitWorktree();
            const pruned = path.join(path.dirname(checkout), "pruned");
            yield* fileSystem.makeDirectory(pruned, { recursive: true });
            yield* fileSystem.writeFileString(
              path.join(pruned, ".git"),
              `gitdir: ${path.join(pruned, "missing-admin-dir")}\n`,
            );
            const threadId = ThreadId.make("thread:unreadable-worktree");
            const run = yield* stoppedRun({
              threadId,
              worktreePath: pruned,
              branch: "feature/pruned",
            });
            const deferral = yield* orchestrator
              .dispatch(resumeCommand(resumer, threadId, run.id, "unreadable"))
              .pipe(Effect.flip);
            assert.deepEqual(
              { tag: deferral._tag, cliStarts: yield* cliStartsFor(harness.turns, threadId) },
              { tag: "OrchestratorRecoveryDeferredError", cliStarts: 0 },
            );
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
    );

    it.effect.each(resumers)(
      "lets %s resume when a reflog entry after the stop left the branch where it was",
      (resumer) =>
        Effect.gen(function* () {
          const harness = yield* gateHarness(`resume-gate-same-commit-${resumer}`);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const { worktree, git } = yield* gitWorktree();
            const threadId = ThreadId.make("thread:same-commit");
            const run = yield* stoppedRun({
              threadId,
              worktreePath: worktree,
              branch: "feature/gate",
            });
            yield* git(worktree, ["reset", "-q", "--hard", "HEAD"], T0_S + 60);
            yield* orchestrator.dispatch(resumeCommand(resumer, threadId, run.id, "same-commit"));
            assert.equal(yield* cliStartsFor(harness.turns, threadId), 1);
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
    );

    it.effect("counts a move while the run's background work still ran as the run's own", () =>
      Effect.gen(function* () {
        const harness = yield* gateHarness("resume-gate-background-work");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sink = yield* EventSink.EventSinkV2;
          const { worktree, commit } = yield* gitWorktree();
          const threadId = ThreadId.make("thread:background-work");
          const run = yield* stoppedRun({
            threadId,
            worktreePath: worktree,
            branch: "feature/gate",
          });
          const stopped = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          const workStoppedAt = DateTime.add(yield* DateTime.now, { minutes: 2 });
          yield* sink.write({
            commandId: CommandId.make("background-work-stopped"),
            events: [
              {
                id: EventId.make("background-work-run"),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: workStoppedAt,
                payload: {
                  ...stopped,
                  restartCancelledBackgroundWork: [{ kind: "shell", label: "vp run build" }],
                },
              },
              {
                id: EventId.make("background-work-notice"),
                type: "turn-item.updated",
                threadId,
                runId: run.id,
                occurredAt: workStoppedAt,
                payload: {
                  id: backgroundWorkStoppedNoticeId(run.id),
                  type: "system_notice",
                  threadId,
                  runId: run.id,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 2,
                  status: "completed",
                  title: "Background work stopped",
                  message: "Background work stopped before it finished.",
                  startedAt: workStoppedAt,
                  completedAt: workStoppedAt,
                  updatedAt: workStoppedAt,
                },
              },
            ],
          });
          yield* commit(worktree, "build-output.txt", T0_S + 60);
          yield* orchestrator.dispatch(
            resumeCommand("network recovery", threadId, run.id, "background-work"),
          );
          assert.equal(yield* cliStartsFor(harness.turns, threadId), 1);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
    );

    it.effect.each(resumers)(
      "refuses %s when the branch moved although a chat settled before the stop shared it",
      (resumer) =>
        Effect.gen(function* () {
          const harness = yield* gateHarness(`resume-gate-settled-sharer-${resumer}`);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const { worktree, commit } = yield* gitWorktree();
            const sharer = ThreadId.make("thread:settled-sharer");
            yield* createThread({
              threadId: sharer,
              worktreePath: worktree,
              branch: "feature/gate",
            });
            yield* orchestrator.dispatch({
              type: "thread.settle",
              commandId: CommandId.make("settle-sharer"),
              threadId: sharer,
            });
            yield* TestClock.adjust("1 second");
            const threadId = ThreadId.make("thread:shared-branch-moved");
            const run = yield* stoppedRun({
              threadId,
              worktreePath: worktree,
              branch: "feature/gate",
            });
            yield* commit(worktree, "someone-else.txt", T0_S + 60);
            const refusal = yield* orchestrator
              .dispatch(resumeCommand(resumer, threadId, run.id, "settled-sharer"))
              .pipe(Effect.flip);
            assert.deepEqual(
              { ...refusalOf(refusal), cliStarts: yield* cliStartsFor(harness.turns, threadId) },
              { tag: "OrchestratorResumeRefusedError", reason: "branch_moved", cliStarts: 0 },
            );
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
    );

    it.effect("refuses to restart a usage-held turn once its branch moved during the hold", () =>
      Effect.gen(function* () {
        const harness = yield* gateHarness("resume-gate-usage-hold");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const { worktree, commit } = yield* gitWorktree();
          const threadId = ThreadId.make("thread:usage-held");
          const run = yield* stoppedRun({
            threadId,
            worktreePath: worktree,
            branch: "feature/gate",
            stoppedBy: "usage-hold",
          });
          yield* commit(worktree, "someone-else.txt", T0_S + 60);
          const refusal = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("held-resume"),
              messageId: MessageId.make("held-resume"),
              threadId,
              automaticContinuationOfRunId: run.id,
              expectedHeldAttemptId: HELD_ATTEMPT,
              text: "Continue where you left off.",
              attachments: [],
              dispatchMode: { type: "restart_active", targetRunId: run.id },
              createdBy: "user",
              creationSource: "server",
            })
            .pipe(Effect.flip);
          assert.deepEqual(refusalOf(refusal), {
            tag: "OrchestratorResumeRefusedError",
            reason: "branch_moved",
          });
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
    );

    it.effect("turns a usage-limit recovery's auto-resume off once the gate refuses it", () =>
      Effect.gen(function* () {
        const harness = yield* gateHarness("resume-gate-usage-retire");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const scopeKey = SpawnScopeKey.make("ado:10774:usage");
          const threadId = ThreadId.make("thread:usage-claim-moved");
          const run = yield* stoppedRun({
            threadId,
            worktreePath: harness.cwd,
            scopeKey,
            stoppedBy: "usage-limit",
          });
          const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
          yield* orchestrator.dispatch({
            type: "thread.limit-recovery.arm",
            commandId: CommandId.make("usage-arm"),
            threadId,
            limitRecovery: { runId: run.id, resetAt, autoResume: true },
          });
          yield* TestClock.adjust("1 minute");
          yield* createThread({
            threadId: ThreadId.make("thread:usage-claim-holder"),
            worktreePath: harness.cwd,
            scopeKey,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("usage-resume"),
            messageId: MessageId.make("usage-resume"),
            threadId,
            usageLimitContinuationOfRunId: run.id,
            text: "Continue where you left off.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "server",
          });
          const { thread } = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            {
              autoResume: thread.limitRecovery?.autoResume,
              cliStarts: yield* cliStartsFor(harness.turns, threadId),
            },
            { autoResume: false, cliStarts: 0 },
          );
        }).pipe(Effect.provide(harness.layer));
      }),
    );

    it.effect("records why it leaves a settled thread's stopped run alone", () =>
      Effect.gen(function* () {
        const harness = yield* gateHarness("resume-gate-closed");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sql = yield* SqlClient.SqlClient;
          const threadId = ThreadId.make("thread:settled-stopped");
          const run = yield* stoppedRun({ threadId, worktreePath: harness.cwd });
          yield* orchestrator.dispatch({
            type: "thread.settle",
            commandId: CommandId.make("settle-stopped"),
            threadId,
          });
          yield* orchestrator.dispatch(
            resumeCommand("network recovery", threadId, run.id, "closed"),
          );
          const decisions = yield* sql<{ readonly detail_json: string }>`
            SELECT detail_json FROM auto_decision_events WHERE kind = 'recovery_resume'`;
          assert.deepEqual(
            {
              actions: decisions.map(
                (row) => (JSON.parse(row.detail_json) as { action: string }).action,
              ),
              cliStarts: yield* cliStartsFor(harness.turns, threadId),
            },
            { actions: ["refused_closed"], cliStarts: 0 },
          );
        }).pipe(Effect.provide(harness.layer));
      }),
    );

    it.effect("leaves a settled fork's stopped run alone when the chat it forked from asks", () =>
      Effect.gen(function* () {
        const harness = yield* gateHarness("resume-gate-fork-source");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const source = ThreadId.make("thread:fork-source");
          const threadId = ThreadId.make("thread:settled-fork");
          yield* createThread({ threadId: source, worktreePath: harness.cwd });
          const run = yield* stoppedRun({ threadId, worktreePath: harness.cwd });
          yield* delegateOf(threadId, source, "fork");
          yield* orchestrator.dispatch({
            type: "thread.settle",
            commandId: CommandId.make("settle-fork"),
            threadId,
          });
          yield* orchestrator.dispatch({
            ...resumeCommand("Chat Doctor", threadId, run.id, "fork-source"),
            senderThreadId: source,
          });
          const { thread } = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            {
              settled: thread.settledOverride,
              cliStarts: yield* cliStartsFor(harness.turns, threadId),
            },
            { settled: "settled", cliStarts: 0 },
          );
        }).pipe(Effect.provide(harness.layer));
      }),
    );

    it.effect.each(resumers)(
      "refuses %s when a repository of its task folder moved after the run stopped",
      (resumer) =>
        Effect.gen(function* () {
          const harness = yield* gateHarness(`resume-gate-task-folder-${resumer}`);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const taskFolders = yield* TaskFolderStore.TaskFolderStore.pipe(
              Effect.provide(TaskFolderStore.layer),
            );
            const { root, checkout, commit, git } = yield* gitWorktree();
            const repository = path.join(root, "repo-a");
            yield* git(checkout, ["worktree", "add", "-q", "-b", "feature/repo-a", repository]);
            const folderRoot = path.join(root, "task");
            const projectPath = path.join(folderRoot, "project");
            yield* fileSystem.makeDirectory(projectPath, { recursive: true });
            yield* taskFolders.put({
              root: folderRoot,
              projectId,
              projectRoot: checkout,
              anchor: root,
              projectPath,
              projectIsWorktree: false,
              repositories: [
                { repositoryPath: checkout, worktreePath: repository, name: "repo-a" },
              ],
            });
            const threadId = ThreadId.make("thread:task-folder-moved");
            const run = yield* stoppedRun({
              threadId,
              worktreePath: projectPath,
              branch: "feature/repo-a",
            });
            yield* commit(repository, "someone-else.txt", T0_S + 60);
            const refusal = yield* orchestrator
              .dispatch(resumeCommand(resumer, threadId, run.id, "task-folder"))
              .pipe(Effect.flip);
            assert.deepEqual(
              { ...refusalOf(refusal), cliStarts: yield* cliStartsFor(harness.turns, threadId) },
              { tag: "OrchestratorResumeRefusedError", reason: "branch_moved", cliStarts: 0 },
            );
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
    );

    it.effect(
      "turns a usage-limit recovery's auto-resume off once the gate refuses its failover",
      () =>
        Effect.gen(function* () {
          const harness = yield* gateHarness("resume-gate-failover-retire");
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const { worktree, commit } = yield* gitWorktree();
            const threadId = ThreadId.make("thread:failover-branch-moved");
            const run = yield* stoppedRun({
              threadId,
              worktreePath: worktree,
              branch: "feature/gate",
              stoppedBy: "usage-limit",
            });
            const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
            yield* orchestrator.dispatch({
              type: "thread.limit-recovery.arm",
              commandId: CommandId.make("failover-arm"),
              threadId,
              limitRecovery: { runId: run.id, resetAt, autoResume: true },
            });
            yield* commit(worktree, "someone-else.txt", T0_S + 60);
            // As the usage-limit worker sends a failover or a reset-credit resume.
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("failover-resume"),
              messageId: MessageId.make("failover-resume"),
              threadId,
              automaticContinuationOfRunId: run.id,
              manualContinuationOfRunId: run.id,
              text: "Continue where you left off.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "server",
            });
            const { thread } = yield* orchestrator.getThreadProjection(threadId);
            assert.deepEqual(
              {
                autoResume: thread.limitRecovery?.autoResume,
                cliStarts: yield* cliStartsFor(harness.turns, threadId),
              },
              { autoResume: false, cliStarts: 0 },
            );
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
    );

    /** A scheduler that keeps each worker's sweep under its name, for the test to run tick by tick. */
    const capturingScheduler = (sweeps: Map<string, Effect.Effect<void>>) =>
      Layer.succeed(Scheduler.Scheduler, {
        register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
          Effect.gen(function* () {
            const context = yield* Effect.context<R>();
            sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
          }),
      });

    /**
     * The usage-limit recovery worker over the harness, failing over to a second Claude account
     * with room. Each run of `sweep` is one tick; `dispatched` lists the continuations it sent.
     */
    const limitSweeper = Effect.fnUntraced(function* () {
      const sweeps = new Map<string, Effect.Effect<void>>();
      const dispatched: Array<string> = [];
      /** The recoveries the worker armed, as `threadId:runId@resetAt`. */
      const armed: Array<string> = [];
      const layerArmSpy = Layer.effect(
        Orchestrator.OrchestratorV2,
        Effect.map(Orchestrator.OrchestratorV2, (orchestrator) => ({
          ...orchestrator,
          autoArmLimitRecovery: (input) =>
            Effect.suspend(() => {
              const { runId, resetAt } = input.limitRecovery;
              armed.push(`${input.threadId}:${runId}@${resetAt}`);
              return orchestrator.autoArmLimitRecovery(input);
            }),
        })),
      );
      const settings = ServerSettings.layerTest({
        autoResumeLimitedThreads: true,
        failoverLimitedThreads: true,
        redeemUsageResets: false,
        providerInstances: { [CLAUDE_B]: { driver: CLAUDE_DRIVER } },
      });
      const layerThreads = Layer.effect(
        ThreadManagementService.ThreadManagementService,
        Effect.map(ThreadManagementService.ThreadManagementService, (threads) => ({
          ...threads,
          dispatch: ((command, recorder) =>
            Effect.suspend(() => {
              dispatched.push(command.commandId);
              return recorder === undefined
                ? threads.dispatch(command)
                : threads.dispatch(command, recorder);
            })) as typeof threads.dispatch,
        })),
      ).pipe(
        Layer.provide(ThreadManagementService.layer),
        Layer.provide(settings),
        Layer.provide(CommandReceiptStore.layer),
      );
      yield* Layer.build(
        UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerThreads,
              layerArmSpy,
              settings,
              capturingScheduler(sweeps),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  makeProvider({
                    instanceId: CLAUDE_A,
                    driver: CLAUDE_DRIVER,
                    model: "claude-opus-4-6",
                    remainingPercent: 0,
                  }),
                  makeProvider({
                    instanceId: CLAUDE_B,
                    driver: CLAUDE_DRIVER,
                    model: "claude-opus-4-6",
                    remainingPercent: 80,
                  }),
                  makeProvider({ instanceId: CODEX_A, driver: CODEX_DRIVER, model: "gpt-5.4" }),
                ]),
                streamChanges: Stream.never,
              }),
              Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
              Layer.mock(AccountRouting.AccountRouting)({
                workspaceFundingForThreads: () => Effect.succeed(new Map()),
                releaseAllowedHolds: Effect.succeed(false),
                creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
              }),
            ),
          ),
        ),
      );
      return {
        sweep: Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
        dispatched,
        armed,
      };
    });

    /** The network recovery worker's sweep, online, over the harness's own store and orchestrator. */
    const networkSweeper = Effect.fnUntraced(function* () {
      const sweeps = new Map<string, Effect.Effect<void>>();
      const settings = ServerSettings.layerTest({ retryThreadsAfterNetworkErrors: true });
      yield* Layer.build(
        NetworkRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ThreadManagementService.layer.pipe(
                Layer.provide(settings),
                Layer.provide(CommandReceiptStore.layer),
              ),
              settings,
              Layer.succeed(NetworkProbe, Effect.succeed(true)),
              Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
              capturingScheduler(sweeps),
            ),
          ),
        ),
      );
      return Effect.suspend(() => sweeps.get("network-recovery")!);
    });

    it.effect.each([
      { state: "no recovery record", arm: null, recordOf: "source" },
      { state: "an arm that left auto-resume unset", arm: { snooze: false }, recordOf: "source" },
      { state: "an armed auto-resume", arm: { autoResume: true }, recordOf: "source" },
      {
        state: "a recovery record of an earlier run",
        arm: { autoResume: true },
        recordOf: "earlier",
      },
    ] as const)(
      "declines a usage-limit recovery the gate refuses its failover, with $state",
      ({ arm, recordOf }) =>
        Effect.gen(function* () {
          const harness = yield* gateHarness("resume-gate-failover-decline");
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const scopeKey = SpawnScopeKey.make("ado:10774:failover");
            const threadId = ThreadId.make("thread:failover-scope-taken");
            const first = yield* stoppedRun({
              threadId,
              worktreePath: harness.cwd,
              scopeKey,
              stoppedBy: "usage-limit",
            });
            const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
            if (arm !== null)
              yield* orchestrator.dispatch({
                type: "thread.limit-recovery.arm",
                commandId: CommandId.make("failover-decline-arm"),
                threadId,
                limitRecovery: { runId: first.id, resetAt, ...arm },
              });
            let run = first;
            if (recordOf === "earlier") {
              // The refused run's reset differs from the earlier record's, so a re-arm would show.
              yield* TestClock.adjust("10 minutes");
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("failover-decline:later"),
                messageId: MessageId.make("failover-decline:later"),
                threadId,
                text: "Then the next step.",
                attachments: [],
                dispatchMode: { type: "defer_start" },
                createdBy: "agent",
                creationSource: "mcp",
              });
              run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
              yield* stopRun(run, "usage-limit");
            }
            const bystanderId = ThreadId.make("thread:failover-bystander");
            const bystanderRun = yield* stoppedRun({
              threadId: bystanderId,
              worktreePath: harness.cwd,
              stoppedBy: "usage-limit",
              modelSelection: { instanceId: CODEX_A, model: "gpt-5.4" },
            });
            yield* orchestrator.dispatch({
              type: "thread.limit-recovery.arm",
              commandId: CommandId.make("failover-bystander-arm"),
              threadId: bystanderId,
              limitRecovery: {
                runId: bystanderRun.id,
                resetAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 })),
                autoResume: true,
              },
            });
            yield* TestClock.adjust("1 minute");
            yield* createThread({
              threadId: ThreadId.make("thread:failover-scope-holder"),
              worktreePath: harness.cwd,
              scopeKey,
            });
            const { sweep, dispatched, armed } = yield* limitSweeper();
            yield* sweep;
            yield* TestClock.adjust("1 minute");
            yield* sweep;
            const recoveryOf = Effect.fnUntraced(function* (id: ThreadId) {
              const { thread } = yield* orchestrator.getThreadProjection(id);
              return thread.limitRecovery;
            });
            // A reset-time arm would turn the recovery back on, so a declined one shows none ran.
            const recovery = yield* recoveryOf(threadId);
            assert.deepEqual(
              {
                failovers: dispatched.filter((id) => id.startsWith("limit-failover:")).length,
                declined: limitRecoveryDeclined(recovery, run.id),
                bystander: (yield* recoveryOf(bystanderId))?.autoResume,
                cliStarts: yield* cliStartsFor(harness.turns, threadId),
                arms: armed.filter((arm) => arm.startsWith(`${threadId}:${run.id}@`)),
              },
              { failovers: 1, declined: true, bystander: true, cliStarts: 0, arms: [] },
            );
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
    );

    it.effect.each(["network recovery", "its person"] as const)(
      "lets %s continue again after a store read failed the send's first projection load unless a person sent it",
      (sender) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread:store-read-failed");
          const failures = yield* Ref.make(0);
          const harness = yield* gateHarness("resume-gate-store-read-failed", {
            wrapProjectionStore: (store) => ({
              ...store,
              getThreadRecords: (id, fields, filter) =>
                Ref.modify(failures, (left) => [
                  left > 0 && id === threadId,
                  Math.max(0, left - 1),
                ]).pipe(
                  Effect.flatMap((failing) =>
                    failing
                      ? Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId: id }))
                      : store.getThreadRecords(id, fields, filter),
                  ),
                ),
            }),
          });
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const run = yield* stoppedRun({ threadId, worktreePath: harness.cwd });
            const send =
              sender === "network recovery"
                ? resumeCommand("network recovery", threadId, run.id, "store-read-failed")
                : ({
                    type: "message.dispatch",
                    commandId: CommandId.make("person-send:store-read-failed"),
                    messageId: MessageId.make("person-send:store-read-failed"),
                    threadId,
                    manualContinuationOfRunId: run.id,
                    text: "Carry on.",
                    attachments: [],
                    dispatchMode: { type: "start_immediately" },
                    createdBy: "user",
                    creationSource: "web",
                  } as const);
            yield* Ref.set(failures, 1);
            const first = yield* orchestrator.dispatch(send).pipe(Effect.flip);
            const again = yield* orchestrator.dispatch(send).pipe(Effect.result);
            assert.deepEqual(
              {
                deferred: first._tag === "OrchestratorRecoveryDeferredError",
                again: Result.isSuccess(again),
                cliStarts: yield* cliStartsFor(harness.turns, threadId),
              },
              sender === "network recovery"
                ? { deferred: true, again: true, cliStarts: 1 }
                : { deferred: false, again: false, cliStarts: 0 },
            );
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
    );

    it.effect(
      "lets network recovery continue a delegate again after its delegator's read failed",
      () =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread:delegate-parent-read-failed");
          const parentId = ThreadId.make("thread:delegator-read-failed");
          const failures = yield* Ref.make(0);
          const harness = yield* gateHarness("resume-gate-parent-read-failed", {
            wrapProjectionStore: (store) => ({
              ...store,
              getThreadRecords: (id, fields, filter) =>
                Ref.modify(failures, (left) => {
                  const failing =
                    left > 0 && id === parentId && fields.some((field) => field === "subagents");
                  return [failing, failing ? left - 1 : left];
                }).pipe(
                  Effect.flatMap((failing) =>
                    failing
                      ? Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId: id }))
                      : store.getThreadRecords(id, fields, filter),
                  ),
                ),
            }),
          });
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            yield* createThread({ threadId: parentId, worktreePath: harness.cwd });
            const run = yield* stoppedRun({ threadId, worktreePath: harness.cwd });
            yield* delegateOf(threadId, parentId);
            const send = resumeCommand("network recovery", threadId, run.id, "parent-read-failed");
            yield* Ref.set(failures, 1);
            const first = yield* orchestrator.dispatch(send).pipe(Effect.flip);
            const again = yield* orchestrator.dispatch(send).pipe(Effect.result);
            assert.deepEqual(
              {
                deferred: first._tag,
                again: Result.isSuccess(again),
                cliStarts: yield* cliStartsFor(harness.turns, threadId),
              },
              { deferred: "OrchestratorRecoveryDeferredError", again: true, cliStarts: 1 },
            );
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
    );

    it.effect.each(["after the run stopped", "while the run worked"] as const)(
      "has the network sweep resume a dropped run before the wake of a snooze set %s only if set while it worked",
      (when) =>
        Effect.gen(function* () {
          const harness = yield* gateHarness("resume-gate-network-sweep-snooze");
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const sink = yield* EventSink.EventSinkV2;
            const threadId = ThreadId.make("thread:network-sweep-snoozed");
            yield* stoppedRun({ threadId, worktreePath: harness.cwd });
            const now = yield* DateTime.now;
            const { thread } = yield* orchestrator.getThreadProjection(threadId);
            yield* sink.write({
              commandId: CommandId.make("network-sweep-snooze"),
              events: [
                {
                  id: EventId.make("network-sweep-snooze"),
                  type: "thread.metadata-updated",
                  threadId,
                  occurredAt: now,
                  payload: {
                    ...thread,
                    snoozedUntil: DateTime.add(now, { hours: 1 }),
                    snoozedAt: DateTime.add(now, {
                      minutes: when === "while the run worked" ? -5 : 1,
                    }),
                  },
                },
              ],
            });
            const sweep = yield* networkSweeper();
            // Five passes over five minutes, well before the snooze's wake an hour out.
            for (let pass = 0; pass < 5; pass++) {
              yield* sweep;
              yield* TestClock.adjust("1 minute");
            }
            assert.equal(
              yield* cliStartsFor(harness.turns, threadId),
              when === "while the run worked" ? 1 : 0,
            );
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
    );

    it.effect.each(["after the run stopped", "while the run worked"] as const)(
      "lets network recovery resume a dropped run only after the wake of a snooze set %s",
      (when) =>
        Effect.gen(function* () {
          const harness = yield* gateHarness("resume-gate-network-snooze");
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const sink = yield* EventSink.EventSinkV2;
            const threadId = ThreadId.make("thread:network-snoozed");
            const run = yield* stoppedRun({ threadId, worktreePath: harness.cwd });
            const now = yield* DateTime.now;
            const snoozedUntil = DateTime.add(now, { hours: 1 });
            if (when === "after the run stopped")
              yield* orchestrator.dispatch({
                type: "thread.snooze",
                commandId: CommandId.make("network-snooze"),
                threadId,
                snoozedUntil: DateTime.formatIso(snoozedUntil),
              });
            else {
              const { thread } = yield* orchestrator.getThreadProjection(threadId);
              yield* sink.write({
                commandId: CommandId.make("network-snooze"),
                events: [
                  {
                    id: EventId.make("network-snooze"),
                    type: "thread.metadata-updated",
                    threadId,
                    occurredAt: now,
                    payload: {
                      ...thread,
                      snoozedUntil,
                      snoozedAt: DateTime.add(now, { minutes: -5 }),
                    },
                  },
                ],
              });
            }
            const resume = resumeCommand("network recovery", threadId, run.id, "snoozed");
            const held = yield* orchestrator.dispatch(resume).pipe(Effect.result);
            const heldStarts = yield* cliStartsFor(harness.turns, threadId);
            yield* TestClock.adjust("2 hours");
            if (Result.isFailure(held)) yield* orchestrator.dispatch(resume);
            assert.deepEqual(
              {
                held: Result.isFailure(held) ? held.failure._tag : null,
                heldStarts,
                cliStarts: yield* cliStartsFor(harness.turns, threadId),
              },
              {
                held:
                  when === "after the run stopped" ? "OrchestratorContinuationSnoozedError" : null,
                heldStarts: when === "after the run stopped" ? 0 : 1,
                cliStarts: 1,
              },
            );
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
    );

    describe("a scheduled run a newer run overtook", () => {
      const taskId = ScheduledTaskId.make("task:governance");
      const threadId = ThreadId.make("thread:overtaken");

      /** The task's next occurrence starts a minute after the run stopped at T0. */
      const overtake = Effect.fnUntraced(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* TestClock.adjust("1 minute");
        const newerIso = DateTime.formatIso(yield* DateTime.now);
        yield* sql`UPDATE scheduled_tasks SET last_run_at = ${newerIso} WHERE task_id = ${taskId}`;
      });

      const outcome = (cliStarts: number) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const { thread, turnItems } = yield* orchestrator.getThreadProjection(threadId);
          return {
            settled: thread.settledOverride === "settled" ? thread.settledReason : null,
            skipped: turnItems.some(
              (item) => item.type === "system_notice" && item.message.startsWith("Skipped:"),
            ),
            cliStarts,
          };
        });

      it.effect.each(resumers)(
        "resumes it for %s while its worktree holds commits main lacks, instead of settling it",
        (resumer) =>
          Effect.gen(function* () {
            const harness = yield* gateHarness(`stale-held-commit-${resumer}`);
            yield* Effect.gen(function* () {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const { worktree, commit } = yield* gitWorktree();
              yield* commit(worktree, "fix-round.txt", T0_S - 60);
              const run = yield* stoppedRun({
                threadId,
                worktreePath: worktree,
                branch: "feature/gate",
                scheduledTaskId: taskId,
              });
              yield* overtake();
              yield* orchestrator.dispatch(resumeCommand(resumer, threadId, run.id, "held"));
              assert.deepEqual(yield* outcome(yield* cliStartsFor(harness.turns, threadId)), {
                settled: null,
                skipped: false,
                cliStarts: 1,
              });
            }).pipe(Effect.provide(harness.layer), Effect.scoped);
          }),
      );

      it.effect("resumes it while its worktree holds an uncommitted file", () =>
        Effect.gen(function* () {
          const harness = yield* gateHarness("stale-held-file");
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const { worktree } = yield* gitWorktree();
            yield* fileSystem.writeFileString(path.join(worktree, "draft.txt"), "draft\n");
            const run = yield* stoppedRun({
              threadId,
              worktreePath: worktree,
              branch: "feature/gate",
              scheduledTaskId: taskId,
            });
            yield* overtake();
            yield* orchestrator.dispatch(
              resumeCommand("network recovery", threadId, run.id, "held-file"),
            );
            assert.deepEqual(yield* outcome(yield* cliStartsFor(harness.turns, threadId)), {
              settled: null,
              skipped: false,
              cliStarts: 1,
            });
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
      );

      it.effect("resumes it while a delegate's worktree holds commits main lacks", () =>
        Effect.gen(function* () {
          const harness = yield* gateHarness("stale-held-delegate");
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const path = yield* Path.Path;
            const { checkout, worktree, commit, git } = yield* gitWorktree();
            const delegateWorktree = path.join(path.dirname(checkout), "delegate");
            yield* git(checkout, [
              "worktree",
              "add",
              "-q",
              "-b",
              "feature/delegate",
              delegateWorktree,
            ]);
            yield* commit(delegateWorktree, "delegate-fix.txt", T0_S - 60);
            const run = yield* stoppedRun({
              threadId,
              worktreePath: worktree,
              branch: "feature/gate",
              scheduledTaskId: taskId,
            });
            const delegateId = ThreadId.make("thread:overtaken:delegate");
            yield* createThread({
              threadId: delegateId,
              worktreePath: delegateWorktree,
              branch: "feature/delegate",
            });
            yield* delegateOf(delegateId, threadId);
            yield* overtake();
            yield* orchestrator.dispatch(
              resumeCommand("network recovery", threadId, run.id, "held-delegate"),
            );
            assert.deepEqual(yield* outcome(yield* cliStartsFor(harness.turns, threadId)), {
              settled: null,
              skipped: false,
              cliStarts: 1,
            });
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
      );

      it.effect("neither settles nor resumes it when its worktree's .git cannot be read", () =>
        Effect.gen(function* () {
          const harness = yield* gateHarness("stale-held-unreadable");
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const { checkout } = yield* gitWorktree();
            const pruned = path.join(path.dirname(checkout), "pruned");
            yield* fileSystem.makeDirectory(pruned, { recursive: true });
            yield* fileSystem.writeFileString(
              path.join(pruned, ".git"),
              `gitdir: ${path.join(pruned, "missing-admin-dir")}\n`,
            );
            const run = yield* stoppedRun({
              threadId,
              worktreePath: pruned,
              branch: "feature/pruned",
              scheduledTaskId: taskId,
            });
            yield* overtake();
            const deferral = yield* orchestrator
              .dispatch(resumeCommand("network recovery", threadId, run.id, "unreadable"))
              .pipe(Effect.flip);
            assert.deepEqual(
              {
                deferred: deferral._tag,
                ...(yield* outcome(yield* cliStartsFor(harness.turns, threadId))),
              },
              {
                deferred: "OrchestratorRecoveryDeferredError",
                settled: null,
                skipped: false,
                cliStarts: 0,
              },
            );
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
      );

      /** A second worktree of the project checkout on `branch`, with one commit main lacks. */
      const committedWorktree = Effect.fnUntraced(function* (
        fixture: Effect.Success<ReturnType<typeof gitWorktree>>,
        name: string,
      ) {
        const path = yield* Path.Path;
        const worktree = path.join(fixture.root, name);
        yield* fixture.git(fixture.checkout, [
          "worktree",
          "add",
          "-q",
          "-b",
          `feature/${name}`,
          worktree,
        ]);
        yield* fixture.commit(worktree, `${name}-fix.txt`, T0_S - 60);
        return worktree;
      });

      it.effect("resumes it while a delegate in another project holds commits main lacks", () =>
        Effect.gen(function* () {
          const harness = yield* gateHarness("stale-held-cross-project");
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const fixture = yield* gitWorktree();
            const delegateWorktree = yield* committedWorktree(fixture, "elsewhere");
            const run = yield* stoppedRun({
              threadId,
              worktreePath: fixture.worktree,
              branch: "feature/gate",
              scheduledTaskId: taskId,
            });
            const delegateId = ThreadId.make("thread:overtaken:elsewhere");
            yield* createThread({
              threadId: delegateId,
              worktreePath: delegateWorktree,
              branch: "feature/elsewhere",
              projectId: ProjectId.make("project:resume-gate-elsewhere"),
            });
            yield* delegateOf(delegateId, threadId);
            yield* overtake();
            yield* orchestrator.dispatch(
              resumeCommand("network recovery", threadId, run.id, "held-elsewhere"),
            );
            assert.deepEqual(yield* outcome(yield* cliStartsFor(harness.turns, threadId)), {
              settled: null,
              skipped: false,
              cliStarts: 1,
            });
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
      );

      it.effect("still skips and settles it when only a fork of it holds work", () =>
        Effect.gen(function* () {
          const harness = yield* gateHarness("stale-fork-work");
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const fixture = yield* gitWorktree();
            const forkWorktree = yield* committedWorktree(fixture, "fork");
            const run = yield* stoppedRun({
              threadId,
              worktreePath: fixture.worktree,
              branch: "feature/gate",
              scheduledTaskId: taskId,
            });
            const forkId = ThreadId.make("thread:overtaken:fork");
            yield* createThread({
              threadId: forkId,
              worktreePath: forkWorktree,
              branch: "feature/fork",
            });
            yield* delegateOf(forkId, threadId, "fork");
            yield* overtake();
            yield* orchestrator.dispatch(
              resumeCommand("network recovery", threadId, run.id, "fork-work"),
            );
            assert.deepEqual(yield* outcome(yield* cliStartsFor(harness.turns, threadId)), {
              settled: "agent_started_complete",
              skipped: true,
              cliStarts: 0,
            });
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
      );

      it.effect("resumes it while it is stacked on an unlanded branch that has its commits", () =>
        Effect.gen(function* () {
          const harness = yield* gateHarness("stale-held-stacked");
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const { checkout, worktree, commit, git } = yield* gitWorktree();
            yield* commit(worktree, "fix-round.txt", T0_S - 60);
            yield* git(checkout, ["branch", "feature/stack", "feature/gate"]);
            yield* git(checkout, ["config", "branch.feature/gate.t3-merge-base", "feature/stack"]);
            const run = yield* stoppedRun({
              threadId,
              worktreePath: worktree,
              branch: "feature/gate",
              scheduledTaskId: taskId,
            });
            yield* overtake();
            yield* orchestrator.dispatch(
              resumeCommand("network recovery", threadId, run.id, "held-stacked"),
            );
            assert.deepEqual(yield* outcome(yield* cliStartsFor(harness.turns, threadId)), {
              settled: null,
              skipped: false,
              cliStarts: 1,
            });
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
      );

      it.effect("resumes it while a repository of its task folder holds commits main lacks", () =>
        Effect.gen(function* () {
          const harness = yield* gateHarness("stale-held-task-folder");
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            // The store is stateless over the harness database, so the orchestrator reads this row.
            const taskFolders = yield* TaskFolderStore.TaskFolderStore.pipe(
              Effect.provide(TaskFolderStore.layer),
            );
            const fixture = yield* gitWorktree();
            const repository = yield* committedWorktree(fixture, "repo-a");
            const folderRoot = path.join(fixture.root, "task");
            const projectPath = path.join(folderRoot, "project");
            yield* fileSystem.makeDirectory(projectPath, { recursive: true });
            yield* taskFolders.put({
              root: folderRoot,
              projectId,
              projectRoot: fixture.checkout,
              anchor: fixture.root,
              projectPath,
              projectIsWorktree: false,
              repositories: [
                { repositoryPath: fixture.checkout, worktreePath: repository, name: "repo-a" },
              ],
            });
            const run = yield* stoppedRun({
              threadId,
              worktreePath: projectPath,
              branch: "feature/repo-a",
              scheduledTaskId: taskId,
            });
            yield* overtake();
            yield* orchestrator.dispatch(
              resumeCommand("network recovery", threadId, run.id, "held-task-folder"),
            );
            assert.deepEqual(yield* outcome(yield* cliStartsFor(harness.turns, threadId)), {
              settled: null,
              skipped: false,
              cliStarts: 1,
            });
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
      );

      it.effect(
        "resumes it while a repository checked out into its task folder later holds commits main lacks",
        () =>
          Effect.gen(function* () {
            const harness = yield* gateHarness("stale-held-later-task-folder-checkout");
            yield* Effect.gen(function* () {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const fixture = yield* gitWorktree();
              const { folderRoot, repository } = yield* laterTaskFolderCheckout(fixture);
              yield* fixture.commit(repository, "repo-a-fix.txt", T0_S - 60);
              const run = yield* stoppedRun({
                threadId,
                worktreePath: folderRoot,
                branch: "feature/repo-a",
                scheduledTaskId: taskId,
              });
              yield* overtake();
              yield* orchestrator.dispatch(
                resumeCommand("network recovery", threadId, run.id, "held-later-checkout"),
              );
              assert.deepEqual(yield* outcome(yield* cliStartsFor(harness.turns, threadId)), {
                settled: null,
                skipped: false,
                cliStarts: 1,
              });
            }).pipe(Effect.provide(harness.layer), Effect.scoped);
          }),
      );

      it.effect("refuses an agent's queue resume while the run holds work, settling nothing", () =>
        Effect.gen(function* () {
          const harness = yield* gateHarness("stale-held-queue-resume");
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const { worktree, commit } = yield* gitWorktree();
            yield* commit(worktree, "fix-round.txt", T0_S - 60);
            const run = yield* stoppedRun({
              threadId,
              worktreePath: worktree,
              branch: "feature/gate",
              scheduledTaskId: taskId,
            });
            yield* overtake();
            const refusal = yield* orchestrator
              .dispatch({
                type: "queue.resume",
                commandId: CommandId.make("queue-resume:held"),
                threadId,
                respectRepoCapHold: true,
              })
              .pipe(Effect.flip);
            assert.deepEqual(
              {
                tag: refusal._tag,
                namesRun: String("cause" in refusal ? refusal.cause : "").includes(run.id),
                ...(yield* outcome(yield* cliStartsFor(harness.turns, threadId))),
              },
              {
                tag: "OrchestratorDispatchError",
                namesRun: true,
                settled: null,
                skipped: false,
                cliStarts: 0,
              },
            );
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
      );

      it.effect("still skips and settles it when main took its commit and later changed it", () =>
        Effect.gen(function* () {
          const harness = yield* gateHarness("stale-overlapped-landing");
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const { checkout, worktree, commit, git } = yield* gitWorktree();
            yield* commit(worktree, "fix.txt", T0_S - 60);
            yield* commit(checkout, "other.txt", T0_S - 60);
            yield* git(checkout, ["cherry-pick", "feature/gate"]);
            yield* fileSystem.writeFileString(path.join(checkout, "fix.txt"), "changed later\n");
            yield* git(checkout, ["commit", "-q", "-am", "change it"]);
            yield* git(checkout, ["push", "-q", "origin", "main"]);
            const run = yield* stoppedRun({
              threadId,
              worktreePath: worktree,
              branch: "feature/gate",
              scheduledTaskId: taskId,
            });
            yield* overtake();
            yield* orchestrator.dispatch(
              resumeCommand("network recovery", threadId, run.id, "overlapped-landing"),
            );
            assert.deepEqual(yield* outcome(yield* cliStartsFor(harness.turns, threadId)), {
              settled: "agent_started_complete",
              skipped: true,
              cliStarts: 0,
            });
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
      );

      it.effect("still skips and settles it when no worktree holds work", () =>
        Effect.gen(function* () {
          const harness = yield* gateHarness("stale-clean");
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const { worktree } = yield* gitWorktree();
            const run = yield* stoppedRun({
              threadId,
              worktreePath: worktree,
              branch: "feature/gate",
              scheduledTaskId: taskId,
            });
            yield* overtake();
            yield* orchestrator.dispatch(
              resumeCommand("network recovery", threadId, run.id, "clean"),
            );
            assert.deepEqual(yield* outcome(yield* cliStartsFor(harness.turns, threadId)), {
              settled: "agent_started_complete",
              skipped: true,
              cliStarts: 0,
            });
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
      );

      it.effect(
        "defers while its scheduled task cannot be read, then skips it on the same command",
        () =>
          Effect.gen(function* () {
            const harness = yield* gateHarness("stale-unreadable-task");
            yield* Effect.gen(function* () {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const sql = yield* SqlClient.SqlClient;
              const { worktree } = yield* gitWorktree();
              const run = yield* stoppedRun({
                threadId,
                worktreePath: worktree,
                branch: "feature/gate",
                scheduledTaskId: taskId,
              });
              yield* overtake();
              const resume = resumeCommand("network recovery", threadId, run.id, "unreadable-task");
              yield* sql`ALTER TABLE scheduled_tasks RENAME TO scheduled_tasks_unreadable`;
              const deferral = yield* orchestrator.dispatch(resume).pipe(Effect.flip);
              yield* sql`ALTER TABLE scheduled_tasks_unreadable RENAME TO scheduled_tasks`;
              yield* orchestrator.dispatch(resume);
              assert.deepEqual(
                {
                  deferred: deferral._tag,
                  ...(yield* outcome(yield* cliStartsFor(harness.turns, threadId))),
                },
                {
                  deferred: "OrchestratorRecoveryDeferredError",
                  settled: "agent_started_complete",
                  skipped: true,
                  cliStarts: 0,
                },
              );
            }).pipe(Effect.provide(harness.layer), Effect.scoped);
          }),
      );

      it.effect(
        "defers while its Stop markers cannot be read, then skips it on the same command",
        () =>
          Effect.gen(function* () {
            const unreadable = yield* Ref.make(false);
            const harness = yield* gateHarness("stale-unreadable-stop-markers", {
              wrapProjectionStore: (store) => ({
                ...store,
                getThreadRecords: (threadId, fields, filter) =>
                  Effect.flatMap(Ref.get(unreadable), (failing) =>
                    failing && filter?.turnItemTypes?.includes("run_interrupt_request") === true
                      ? Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }))
                      : store.getThreadRecords(threadId, fields, filter),
                  ),
              }),
            });
            yield* Effect.gen(function* () {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const { worktree } = yield* gitWorktree();
              const run = yield* stoppedRun({
                threadId,
                worktreePath: worktree,
                branch: "feature/gate",
                scheduledTaskId: taskId,
              });
              yield* overtake();
              const resume = resumeCommand("network recovery", threadId, run.id, "unreadable-stop");
              yield* Ref.set(unreadable, true);
              const deferral = yield* orchestrator.dispatch(resume).pipe(Effect.flip);
              yield* Ref.set(unreadable, false);
              yield* orchestrator.dispatch(resume);
              assert.deepEqual(
                {
                  deferred: deferral._tag,
                  ...(yield* outcome(yield* cliStartsFor(harness.turns, threadId))),
                },
                {
                  deferred: "OrchestratorRecoveryDeferredError",
                  settled: "agent_started_complete",
                  skipped: true,
                  cliStarts: 0,
                },
              );
            }).pipe(Effect.provide(harness.layer), Effect.scoped);
          }),
      );

      it.effect(
        "defers while the stale skip's Stop cannot read the effect outbox, then skips it on the same command",
        () =>
          Effect.gen(function* () {
            const unreadable = yield* Ref.make(false);
            const harness = yield* gateHarness("stale-unreadable-outbox", {
              wrapEffectOutbox: (outbox) => ({
                ...outbox,
                get: (effectId) =>
                  Effect.flatMap(Ref.get(unreadable), (failing) =>
                    failing
                      ? Effect.fail(
                          new EffectOutbox.EffectOutboxError({ operation: "get", effectId }),
                        )
                      : outbox.get(effectId),
                  ),
              }),
            });
            yield* Effect.gen(function* () {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const { worktree } = yield* gitWorktree();
              const run = yield* stoppedRun({
                threadId,
                worktreePath: worktree,
                branch: "feature/gate",
                scheduledTaskId: taskId,
              });
              yield* overtake();
              const resume = resumeCommand(
                "network recovery",
                threadId,
                run.id,
                "unreadable-outbox",
              );
              yield* Ref.set(unreadable, true);
              const deferral = yield* orchestrator.dispatch(resume).pipe(Effect.flip);
              yield* Ref.set(unreadable, false);
              yield* orchestrator.dispatch(resume);
              assert.deepEqual(
                {
                  deferred: deferral._tag,
                  ...(yield* outcome(yield* cliStartsFor(harness.turns, threadId))),
                },
                {
                  deferred: "OrchestratorRecoveryDeferredError",
                  settled: "agent_started_complete",
                  skipped: true,
                  cliStarts: 0,
                },
              );
            }).pipe(Effect.provide(harness.layer), Effect.scoped);
          }),
      );

      it.effect(
        "skips it without settling the chat while a restart still owes its newer run a start",
        () =>
          Effect.gen(function* () {
            const harness = yield* gateHarness("stale-skip-before-restart-retry");
            yield* Effect.gen(function* () {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
              const { worktree } = yield* gitWorktree();
              const run = yield* stoppedRun({
                threadId,
                worktreePath: worktree,
                branch: "feature/gate",
                scheduledTaskId: taskId,
              });
              // The stopped run's workspace preparation had ended, so the restart stops none of its work.
              const sink = yield* EventSink.EventSinkV2;
              const preparation = (yield* orchestrator.getThreadProjection(
                threadId,
              )).turnItems.find(
                (item) => item.runId === run.id && item.type === "command_execution",
              )!;
              yield* sink.write({
                commandId: CommandId.make("prepared:older"),
                events: [
                  {
                    id: EventId.make("prepared:older"),
                    type: "turn-item.updated",
                    threadId,
                    runId: run.id,
                    occurredAt: yield* DateTime.now,
                    payload: {
                      ...preparation,
                      status: "completed",
                      completedAt: yield* DateTime.now,
                    },
                  },
                ],
              });
              yield* overtake();
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("start:next-occurrence"),
                messageId: MessageId.make("start:next-occurrence"),
                threadId,
                scheduledTaskId: taskId,
                text: "Do the work.",
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: "agent",
                creationSource: "mcp",
              });
              yield* recovery.reconcile("startup");
              const newer = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
                (candidate) => candidate.id !== run.id,
              )!;
              yield* TestClock.adjust("1 second");
              yield* orchestrator.dispatch(
                resumeCommand("network recovery", threadId, run.id, "before-restart-retry"),
              );
              yield* continueRestartedRun({ threadId, sourceRunId: newer.id }).pipe(
                Effect.provide(
                  Layer.merge(
                    Layer.mock(ThreadManagementService.ThreadManagementService)({
                      dispatch: orchestrator.dispatch,
                      getThreadRecords: orchestrator.getThreadRecords,
                      recoverDelegatedTask: orchestrator.recoverDelegatedTask,
                    }),
                    ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
                  ),
                ),
              );
              const cliStarts = yield* cliStartsFor(harness.turns, threadId);
              const { runs } = yield* orchestrator.getThreadProjection(threadId);
              assert.deepEqual(
                {
                  cutBefore: newer.status,
                  statuses: runs.map((candidate) => candidate.status),
                  ...(yield* outcome(cliStarts)),
                },
                {
                  cutBefore: "cancelled",
                  statuses: ["cancelled", "running"],
                  settled: null,
                  skipped: true,
                  cliStarts: 1,
                },
              );
            }).pipe(Effect.provide(harness.layer), Effect.scoped);
          }),
      );

      it.effect(
        "keeps the newer run's restart delivery when the stale skip cancels its obsolete run's",
        () =>
          Effect.gen(function* () {
            const harness = yield* gateHarness("stale-skip-keeps-newer-delivery", {
              continueThreadsAfterServerUpdate: true,
            });
            yield* Effect.gen(function* () {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
              const outbox = yield* EffectOutbox.EffectOutboxV2;
              const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
              const sink = yield* EventSink.EventSinkV2;
              const { worktree } = yield* gitWorktree();
              const run = yield* stoppedRun({
                threadId,
                worktreePath: worktree,
                branch: "feature/gate",
                scheduledTaskId: taskId,
              });
              const preparation = (yield* orchestrator.getThreadProjection(
                threadId,
              )).turnItems.find(
                (item) => item.runId === run.id && item.type === "command_execution",
              )!;
              yield* sink.write({
                commandId: CommandId.make("prepared:obsolete"),
                events: [
                  {
                    id: EventId.make("prepared:obsolete"),
                    type: "turn-item.updated",
                    threadId,
                    runId: run.id,
                    occurredAt: yield* DateTime.now,
                    payload: {
                      ...preparation,
                      status: "completed",
                      completedAt: yield* DateTime.now,
                    },
                  },
                ],
              });
              yield* overtake();
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("start:kept-delivery"),
                messageId: MessageId.make("start:kept-delivery"),
                threadId,
                scheduledTaskId: taskId,
                text: "Do the work.",
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: "agent",
                creationSource: "mcp",
              });
              yield* recovery.reconcile("startup");
              const newer = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
                (candidate) => candidate.id !== run.id,
              )!;
              const obsoleteDelivery = CommandId.make("restart-prepare:obsolete");
              yield* sink.writeWithEffects({
                commandId: obsoleteDelivery,
                events: [],
                effects: [
                  EffectOutbox.restartContinuationEffect({
                    commandId: obsoleteDelivery,
                    threadId,
                    sourceRunId: run.id,
                  }),
                ],
              });
              yield* TestClock.adjust("1 second");
              yield* orchestrator.dispatch(
                resumeCommand("network recovery", threadId, run.id, "kept-delivery"),
              );
              yield* worker.drain();
              const status = (sourceRunId: RunId) =>
                outbox
                  .get(EffectOutbox.restartContinuationEffectId(sourceRunId))
                  .pipe(
                    Effect.map((effect) => (effect._tag === "Some" ? effect.value.status : null)),
                  );
              assert.deepEqual(
                {
                  obsolete: yield* status(run.id),
                  newer: yield* status(newer.id),
                  ...(yield* outcome(yield* cliStartsFor(harness.turns, threadId))),
                },
                {
                  obsolete: "cancelled",
                  newer: "succeeded",
                  settled: null,
                  skipped: true,
                  cliStarts: 1,
                },
              );
            }).pipe(Effect.provide(harness.layer), Effect.scoped);
          }),
      );

      it.effect(
        "refuses an agent's queue resume while the run holds work although a later queued message was removed",
        () =>
          Effect.gen(function* () {
            const harness = yield* gateHarness("stale-held-removed-follow-up");
            yield* Effect.gen(function* () {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const { worktree, commit } = yield* gitWorktree();
              yield* commit(worktree, "fix-round.txt", T0_S - 60);
              const run = yield* stoppedRun({
                threadId,
                worktreePath: worktree,
                branch: "feature/gate",
                scheduledTaskId: taskId,
                queuedBehind: ["follow-up:first", "follow-up:second"],
              });
              yield* overtake();
              const removed = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
                (candidate) => candidate.userMessageId === MessageId.make("follow-up:first"),
              )!;
              yield* orchestrator.dispatch({
                type: "queued-run.cancel",
                commandId: CommandId.make("follow-up:remove"),
                threadId,
                runId: removed.id,
              });
              const refusal = yield* orchestrator
                .dispatch({
                  type: "queue.resume",
                  commandId: CommandId.make("queue-resume:held-removed"),
                  threadId,
                  respectRepoCapHold: true,
                })
                .pipe(Effect.flip);
              assert.deepEqual(
                {
                  tag: refusal._tag,
                  namesRun: String("cause" in refusal ? refusal.cause : "").includes(run.id),
                  ...(yield* outcome(yield* cliStartsFor(harness.turns, threadId))),
                },
                {
                  tag: "OrchestratorDispatchError",
                  namesRun: true,
                  settled: null,
                  skipped: false,
                  cliStarts: 0,
                },
              );
            }).pipe(Effect.provide(harness.layer), Effect.scoped);
          }),
      );

      it.effect.each(["only the skip stopped it", "its person stopped it after the skip"] as const)(
        "lets the chat's delegator resume a run the stale skip settled unless a person stopped it: %s",
        (scenario) =>
          Effect.gen(function* () {
            const harness = yield* gateHarness(
              `stale-skip-delegator-${scenario === "only the skip stopped it" ? "skip" : "person"}`,
            );
            yield* Effect.gen(function* () {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const { worktree } = yield* gitWorktree();
              const delegator = ThreadId.make("thread:overtaken:delegator");
              yield* createThread({ threadId: delegator, worktreePath: harness.cwd });
              const run = yield* stoppedRun({
                threadId,
                worktreePath: worktree,
                branch: "feature/gate",
                scheduledTaskId: taskId,
              });
              assert.isNotNull(run.rootNodeId);
              yield* delegateOf(threadId, delegator);
              yield* overtake();
              yield* orchestrator.dispatch(resumeCommand("Chat Doctor", threadId, run.id, "skip"));
              const skipped = yield* outcome(0);
              if (scenario === "its person stopped it after the skip")
                yield* orchestrator.dispatch({
                  type: "thread.stop",
                  commandId: CommandId.make("person-stop-after-skip"),
                  threadId,
                });
              const delegatorResume = yield* orchestrator
                .dispatch({
                  ...resumeCommand("Chat Doctor", threadId, run.id, "delegator"),
                  senderThreadId: delegator,
                })
                .pipe(Effect.result);
              const actual = {
                skipped,
                refusal: Result.isFailure(delegatorResume)
                  ? refusalOf(delegatorResume.failure)
                  : null,
                cliStarts: yield* cliStartsFor(harness.turns, threadId),
              };
              assert.deepEqual<typeof actual>(actual, {
                skipped: { settled: "agent_started_complete", skipped: true, cliStarts: 0 },
                ...(scenario === "only the skip stopped it"
                  ? { refusal: null, cliStarts: 1 }
                  : {
                      refusal: { tag: "OrchestratorResumeRefusedError", reason: "stopped" },
                      cliStarts: 0,
                    }),
              });
            }).pipe(Effect.provide(harness.layer), Effect.scoped);
          }),
      );

      it.effect(
        "refuses the chat's delegator a run its person stopped while the run's background work was still ending",
        () =>
          Effect.gen(function* () {
            const harness = yield* gateHarness("stale-skip-person-stop-ending");
            yield* Effect.gen(function* () {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const sink = yield* EventSink.EventSinkV2;
              const { worktree } = yield* gitWorktree();
              const delegator = ThreadId.make("thread:overtaken:delegator");
              yield* createThread({ threadId: delegator, worktreePath: harness.cwd });
              const run = yield* stoppedRun({
                threadId,
                worktreePath: worktree,
                branch: "feature/gate",
                scheduledTaskId: taskId,
              });
              const now = yield* DateTime.now;
              const item = {
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerThreadId: run.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                startedAt: now,
                updatedAt: now,
              } as const;
              // The run ran a turn, and the person's Stop is recorded, but the provider has not
              // ended the turn's shell yet.
              yield* sink.write({
                commandId: CommandId.make("person-stop-ending"),
                events: [
                  {
                    id: EventId.make("person-stop-ending:turn"),
                    type: "provider-turn.updated",
                    threadId,
                    runId: run.id,
                    occurredAt: now,
                    payload: {
                      id: ProviderTurnId.make("provider-turn:still-ending"),
                      runAttemptId: run.activeAttemptId,
                      providerThreadId: run.providerThreadId!,
                      nodeId: run.rootNodeId!,
                      nativeTurnRef: null,
                      ordinal: 1,
                      status: "interrupted",
                      startedAt: now,
                      completedAt: now,
                    },
                  },
                  {
                    id: EventId.make("person-stop-ending:shell"),
                    type: "turn-item.updated",
                    threadId,
                    runId: run.id,
                    occurredAt: now,
                    payload: {
                      ...item,
                      id: TurnItemId.make("turn-item:still-ending-shell"),
                      type: "command_execution",
                      status: "running",
                      title: null,
                      ordinal: 2,
                      completedAt: null,
                      input: "vp run build",
                    },
                  },
                  {
                    id: EventId.make("person-stop-ending:marker"),
                    type: "turn-item.updated",
                    threadId,
                    runId: run.id,
                    occurredAt: now,
                    payload: {
                      ...item,
                      id: IdAllocator.derive.runSignalTurnItem({
                        runId: run.id,
                        signal: "interrupt-request",
                      }),
                      type: "run_interrupt_request",
                      status: "completed",
                      title: "Interrupt requested",
                      ordinal: 3,
                      completedAt: now,
                      message: "Stopped by its person",
                    },
                  },
                ],
              });
              yield* delegateOf(threadId, delegator);
              yield* overtake();
              yield* orchestrator.dispatch(
                resumeCommand("Chat Doctor", threadId, run.id, "skip-while-ending"),
              );
              const skipped = yield* outcome(0);
              const delegatorResume = yield* orchestrator
                .dispatch({
                  ...resumeCommand("Chat Doctor", threadId, run.id, "delegator-while-ending"),
                  senderThreadId: delegator,
                })
                .pipe(Effect.result);
              const { turnItems: markers } =
                yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(
                  threadId,
                  ["turnItems"],
                  {
                    turnItemTypes: ["run_interrupt_request"],
                    turnItemRunIds: [run.id],
                  },
                );
              const actual = {
                skipped,
                refusal: Result.isFailure(delegatorResume)
                  ? refusalOf(delegatorResume.failure)
                  : null,
                cliStarts: yield* cliStartsFor(harness.turns, threadId),
                // The skip leaves the person's Stop as they made it.
                markers: markers.map((marker) => ({
                  message: marker.type === "run_interrupt_request" ? marker.message : null,
                  updatedAt: DateTime.formatIso(marker.updatedAt),
                })),
              };
              assert.deepEqual<typeof actual>(actual, {
                skipped: { settled: "agent_started_complete", skipped: true, cliStarts: 0 },
                refusal: { tag: "OrchestratorResumeRefusedError", reason: "stopped" },
                cliStarts: 0,
                markers: [{ message: "Stopped by its person", updatedAt: DateTime.formatIso(now) }],
              });
            }).pipe(Effect.provide(harness.layer), Effect.scoped);
          }),
      );
    });
  });
});
