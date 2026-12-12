import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderSkillsTestkit from "../provider/ProviderSkills.testkit.ts";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;
function makeProjection(input: {
  readonly now: DateTime.Utc;
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerTurnId: ProviderTurnId;
  readonly attemptId: RunAttemptId;
}): OrchestrationV2ThreadProjection {
  const runId = RunId.make("run:restart-session");
  const nodeId = NodeId.make("node:restart-session");
  return {
    thread: {
      createdBy: "user",
      creationSource: "web",
      id: input.threadId,
      projectId: ProjectId.make("project:restart-session"),
      title: "Restart session",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: "/workspace",
      activeProviderThreadId: input.providerThread.id,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: input.threadId,
      },
      forkedFrom: null,
      createdAt: input.now,
      updatedAt: input.now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: [],
    attempts: [
      {
        id: input.attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        providerInstanceId,
        providerThreadId: input.providerThread.id,
        providerTurnId: input.providerTurnId,
        reason: "initial",
        status: "superseded",
        startedAt: input.now,
        completedAt: input.now,
      },
    ],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [input.providerThread],
    providerTurns: [
      {
        id: input.providerTurnId,
        providerThreadId: input.providerThread.id,
        nodeId,
        runAttemptId: input.attemptId,
        nativeTurnRef: {
          driver,
          nativeId: "native-turn:restart-session",
          strength: "strong",
        },
        ordinal: 1,
        status: "running",
        startedAt: input.now,
        completedAt: null,
      },
    ],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: input.now,
  };
}
function layerProjectionStore(
  getProviderControlContext: ProjectionStore.ProjectionStoreV2["Service"]["getProviderControlContext"],
) {
  return Layer.mock(ProjectionStore.ProjectionStoreV2)({
    apply: () => Effect.void,
    getLimitRecoveryCandidates: () => Effect.die("unused getLimitRecoveryCandidates"),
    getLimitRecoveryWakeAt: () => Effect.die("unused getLimitRecoveryWakeAt"),
    getOpenRemoteDelegatedTasks: Effect.die("unused getOpenRemoteDelegatedTasks"),
    getAgentAwarenessSnapshot: () => Effect.die("unused awareness snapshot"),
    getShellSnapshot: () => Effect.die("unused getShellSnapshot"),
    listActiveSubagentThreadIds: () => Effect.die("unused listActiveSubagentThreadIds"),
    countThreads: () => Effect.die("unused countThreads"),
    listActiveShellIndex: () => Effect.die("unused listActiveShellIndex"),
    listActiveThreads: () => Effect.die("unused listActiveThreads"),
    listOlderSettledThreads: () => Effect.die("unused listOlderSettledThreads"),
    readShellSnapshot: () => Effect.die("unused readShellSnapshot"),
    getThreadShell: () => Effect.die("unused getThreadShell"),
    getForkSourceRunIds: () => Effect.die("unused getForkSourceRunIds"),
    getThreadTitles: () => Effect.die("unused getThreadTitles"),
    getThreadLinkMetadata: () => Effect.die("unused getThreadLinkMetadata"),
    findGuestShareThreadId: () => Effect.die("unused findGuestShareThreadId"),
    getThread: () => Effect.die("unused getThread"),
    findThread: () => Effect.die("unused findThread"),
    getSettlementCandidates: () => Effect.die("unused getSettlementCandidates"),
    getThreadsWithPullRequests: () => Effect.die("unused getThreadsWithPullRequests"),
    getThreadWorktreePaths: () => Effect.die("unused getThreadWorktreePaths"),
    getThreadProjection: () => Effect.die("control effects must not load transcript"),
    getTurnStartContext: () => Effect.die("unused"),
    getTurnStartHistory: () => Effect.die("unused"),
    getRuntimeRecoveryProjection: () => Effect.die("unused getRuntimeRecoveryProjection"),
    getPlan: () => Effect.die("unused"),
    hasUnpairedRunInterruptRequest: () => Effect.die("unused interrupt read"),
    hasRunInterruptRequest: () => Effect.die("unused stop read"),
    getRunProviderRecords: () => Effect.die("unused run provider read"),
    getRunCardRecords: () => Effect.die("unused run card read"),
    getThreadAttachmentIds: () => Effect.die("Unused attachment lookup"),
    searchThread: () => Effect.die("unused"),
    searchThreadStream: () => Stream.empty,
    getThreadHistoryPage: () => Effect.die("unused"),
    getTimelinePage: () => Effect.die("Unused timeline read"),
    getMessageCount: () => Effect.die("unused message count"),
    getTranscriptByteFloor: () => Effect.die("unused transcript byte floor"),
    hasPendingDelegatedCompletion: () => Effect.die("unused hasPendingDelegatedCompletion"),
    getSubagentCount: () => Effect.die("unused subagent count"),
    getLatestReviewRound: () => Effect.die("unused review round read"),
    getRunCount: () => Effect.die("unused run count"),
    listAppOwnedChildThreadIds: () => Effect.die("unused listAppOwnedChildThreadIds"),
    getNextTurnItemOrdinal: () => Effect.die("unused ordinal read"),
    getTurnItem: () => Effect.die("unused turn item read"),
    getMessagesById: () => Effect.die("unused getMessagesById"),
    getThreadRecords: () => Effect.die("unused record read"),
    getRuntimeRequest: () => Effect.die("unused getRuntimeRequest"),
    getRunningTurnContext: () => Effect.die("unused getRunningTurnContext"),
    getThreadProviderContext: () => Effect.die("unused getThreadProviderContext"),
    getRuntimeResponseContext: () => Effect.die("unused getRuntimeResponseContext"),
    getPendingNativeUserInputs: () => Effect.die("unused getPendingNativeUserInputs"),
    getProviderControlContext,
    getCheckpointContext: () => Effect.die("not used"),
    getCheckpointRollbackContext: () => Effect.die("unused rollback context"),
    getCheckpointCaptureContext: () => Effect.die("not used"),
    getRunMessage: () => Effect.die("not used"),
    getRunUserMessages: () => Effect.die("not used"),
    runHasAgentAnswer: () => Effect.die("not used"),
    getThreadOrigin: () => Effect.die("not used"),
    getDelegatedChildControls: () => Effect.die("not used"),
    getRun: () => Effect.die("not used"),
    isNodeStored: () => Effect.die("not used"),
    canStartQueuedRun: () => Effect.die("not used"),
    getHeldQueuedRuns: () => Effect.die("not used"),
    getRepoCapHeldRuns: () => Effect.die("not used"),
    getRunsUnderwayOn: () => Effect.die("not used"),
    getRecoveryThreadIds: () => Effect.die("unused getRecoveryThreadIds"),
    getUnreadableThreadIds: () => Effect.die("unused getUnreadableThreadIds"),
    getThreadSnapshot: () => Effect.die("unused getThreadSnapshot"),
    getThreadSnapshotWindow: () => Effect.die("unused getThreadSnapshotWindow"),
    getPullRequestSnapshot: () => Effect.die("unused getPullRequestSnapshot"),
  });
}
function layerSessions(
  liveSessionId: ProviderSessionId,
  runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
) {
  return Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
    shutdown: Effect.void,
    open: () => Effect.die("unused open"),
    get: (providerSessionId) =>
      Effect.succeed(providerSessionId === liveSessionId ? Option.some(runtime) : Option.none()),
    isLive: (providerSessionId) => Effect.succeed(providerSessionId === liveSessionId),
    close: () => Effect.void,
    closeInstance: () => Effect.void,
    release: () => Effect.void,
    detach: () => Effect.void,
    otherWorkingThreads: () => Effect.succeed([]),
    releaseUnlessBusy: () => Effect.succeed(true),
    prepareDetachForUpdate: () => Effect.die("unused prepareDetachForUpdate"),
    forgetLoadedProviderThread: () => Effect.void,
    subscribePromptSuggestion: () => Stream.empty,
  });
}
it.effect(
  "interrupts the historical session only for the exact committed restart replacement",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:restart-session");
      const oldSessionId = ProviderSessionId.make("provider-session:restart-session:old");
      const replacementSessionId = ProviderSessionId.make(
        "provider-session:restart-session:replacement",
      );
      const unrelatedSessionId = ProviderSessionId.make(
        "provider-session:restart-session:unrelated",
      );
      const providerThreadId = ProviderThreadId.make("provider-thread:restart-session");
      const providerTurnId = ProviderTurnId.make("provider-turn:restart-session");
      const attemptId = RunAttemptId.make("run-attempt:restart-session");
      const providerThread: OrchestrationV2ProviderThread = {
        id: providerThreadId,
        driver,
        providerInstanceId,
        providerSessionId: replacementSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver,
          nativeId: "native-thread:restart-session",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const projection = yield* Ref.make(
        makeProjection({ now, threadId, providerThread, providerTurnId, attemptId }),
      );
      const interruptedThread = yield* Ref.make<OrchestrationV2ProviderThread | null>(null);
      const providerSession = {
        id: oldSessionId,
        driver,
        providerInstanceId,
        status: "running" as const,
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: providerInstanceId,
        driver,
        providerSessionId: oldSessionId,
        providerSession,
        events: Stream.empty,
        ensureThread: () => Effect.die("unused ensureThread"),
        resumeThread: () => Effect.die("unused resumeThread"),
        startTurn: () => Effect.die("unused startTurn"),
        steerTurn: () => Effect.die("unused steerTurn"),
        interruptTurn: ({ providerThread: target }) =>
          Effect.all(
            [
              Ref.set(interruptedThread, target),
              Ref.update(projection, (current) => ({
                ...current,
                providerTurns: current.providerTurns.map((turn) =>
                  turn.id === providerTurnId
                    ? { ...turn, status: "interrupted" as const, completedAt: now }
                    : turn,
                ),
              })),
            ],
            { discard: true },
          ),
        respondToRuntimeRequest: () => Effect.die("unused respondToRuntimeRequest"),
        readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
        rollbackThread: () => Effect.die("unused rollbackThread"),
        forkThread: () => Effect.die("unused forkThread"),
      };
      const layerProjection = layerProjectionStore((_threadId, target) =>
        Ref.get(projection).pipe(
          Effect.map((current) => ({
            providerThread: current.providerThreads.find(
              (thread) => thread.id === target.providerThreadId,
            ),
            providerTurn: current.providerTurns.find((turn) => turn.id === target.providerTurnId),
            attempt: current.attempts.find((attempt) => attempt.id === target.attemptId),
            message: undefined,
            run: undefined,
          })),
        ),
      );
      const layerSessionManager = layerSessions(oldSessionId, runtime);
      const terminalAwaited = yield* Deferred.make<RunAttemptId>();
      const terminalIngested = yield* Deferred.make<void>();
      const layerControl = ProviderTurnControlService.layer.pipe(
        Layer.provide(ProviderSkillsTestkit.layer),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(
          Layer.mock(RunExecutionService.RunExecutionServiceV2)({
            awaitRootTerminalIngested: (awaited) =>
              Deferred.succeed(terminalAwaited, awaited).pipe(
                Effect.andThen(Deferred.await(terminalIngested)),
              ),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            layerProjection,
            layerSessionManager,
            Layer.mock(EventSink.EventSinkV2)({}),
          ),
        ),
      );
      const [ordinaryInterrupt, unrelatedRestart] = yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        const ordinary = yield* Effect.exit(
          control.interrupt({
            threadId,
            providerSessionId: oldSessionId,
            providerThreadId,
            providerTurnId,
          }),
        );
        const unrelated = yield* Effect.exit(
          control.interruptAndAwaitTerminal({
            threadId,
            providerSessionId: oldSessionId,
            replacementProviderSessionId: unrelatedSessionId,
            providerThreadId,
            providerTurnId,
            interruptedAttemptId: attemptId,
          }),
        );
        return [ordinary, unrelated] as const;
      }).pipe(Effect.provide(layerControl));
      assert.isTrue(Exit.isFailure(ordinaryInterrupt));
      assert.isTrue(Exit.isFailure(unrelatedRestart));
      assert.isNull(yield* Ref.get(interruptedThread));
      const restart = yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        yield* control.interruptAndAwaitTerminal({
          threadId,
          providerSessionId: oldSessionId,
          replacementProviderSessionId: replacementSessionId,
          providerThreadId,
          providerTurnId,
          interruptedAttemptId: attemptId,
        });
      }).pipe(Effect.provide(layerControl), Effect.forkChild);
      // The interrupted turn's last report, such as the work its process lost, is stored before
      // the restart builds the next prompt.
      assert.equal(yield* Deferred.await(terminalAwaited), attemptId);
      assert.isUndefined(restart.pollUnsafe());
      yield* Deferred.succeed(terminalIngested, undefined);
      yield* Fiber.join(restart);
      const interrupted = yield* Ref.get(interruptedThread);
      assert.isNotNull(interrupted);
      assert.equal(interrupted?.providerSessionId, oldSessionId);
      assert.equal(interrupted?.id, providerThreadId);
      assert.equal(interrupted?.nativeThreadRef?.nativeId, "native-thread:restart-session");
    }).pipe(Effect.provide(McpAppModelContext.layerEmpty)),
);
it.effect("steers a running turn with its sender and the thread's MCP app model context", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:steer-app-context");
    const sessionId = ProviderSessionId.make("provider-session:steer-app-context");
    const providerTurnId = ProviderTurnId.make("provider-turn:steer-app-context");
    const attemptId = RunAttemptId.make("run-attempt:steer-app-context");
    const providerThread = {
      id: ProviderThreadId.make("provider-thread:steer-app-context"),
      driver,
      providerInstanceId,
      providerSessionId: sessionId,
    } as OrchestrationV2ProviderThread;
    const projection = makeProjection({ now, threadId, providerThread, providerTurnId, attemptId });
    const steered: Array<ProviderAdapter.ProviderAdapterV2SteerInput> = [];
    const runtime = {
      instanceId: providerInstanceId,
      driver,
      providerSessionId: sessionId,
      steerTurn: (input: ProviderAdapter.ProviderAdapterV2SteerInput) =>
        Effect.sync(() => void steered.push(input)),
    } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
    const layerControl = ProviderTurnControlService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerProjectionStore(() =>
            Effect.succeed({
              providerThread,
              providerTurn: projection.providerTurns[0],
              attempt: projection.attempts[0],
              message: {
                id: MessageId.make("message:steer-app-context"),
                text: "What did the app report?",
                attachments: [],
                createdBy: "agent",
                creationSource: "mcp",
                senderThreadId: ThreadId.make("thread:steer-sender"),
              } as unknown as NonNullable<
                ProjectionStore.ProjectionProviderControlContext["message"]
              >,
              run: {
                id: RunId.make("run:steer-app-context"),
                status: "running",
                activeAttemptId: attemptId,
              } as OrchestrationV2Run,
            }),
          ),
          layerSessions(sessionId, runtime),
          Layer.mock(EventSink.EventSinkV2)({}),
          Layer.mock(McpAppModelContext.McpAppModelContext)({
            forThread: () =>
              Effect.succeed([
                {
                  itemId: "turn-item:call-1",
                  server: "tools",
                  tool: "picker",
                  text: "Pressed: blue",
                  updatedAt: "2026-11-23T14:02:17.000Z",
                },
              ]),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
      yield* control.steer({
        threadId,
        providerSessionId: sessionId,
        providerThreadId: providerThread.id,
        providerTurnId,
        messageId: MessageId.make("message:steer-app-context"),
      });
    }).pipe(Effect.provide(layerControl));
    assert.equal(steered.length, 1);
    assert.equal(
      steered[0]!.message.text,
      '[T3 Code: the agent in T3 thread "thread:steer-sender" sent this message, not the user.]\n\nWhat did the app report?',
    );
    assert.deepEqual("appContext" in steered[0]! ? steered[0].appContext : undefined, [
      {
        key: "mcp_app_turn-item_call-1",
        text: "Pressed: blue",
        updatedAt: "2026-11-23T14:02:17.000Z",
      },
    ]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ProviderSkillsTestkit.layer,
        ServerSettings.layerTest(),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({}),
      ),
    ),
  ),
);

it.effect.each([
  ["matching turn", "already_satisfied"],
  ["different provider", "retryable"],
  ["different thread", "retryable"],
  ["different turn", "retryable"],
  ["unsupported child stop", "permanent_failure"],
  ["missing session for child stop", "permanent_failure"],
] as const)("classifies interrupt evidence for %s", ([target, disposition]) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:stop-evidence");
    const sessionId = ProviderSessionId.make("session:stop-evidence");
    const providerTurnId = ProviderTurnId.make("turn:stop-evidence");
    const providerThread = {
      id: ProviderThreadId.make("thread:stop-provider"),
      driver,
      providerInstanceId,
      providerSessionId: sessionId,
    } as OrchestrationV2ProviderThread;
    const projection = makeProjection({
      now,
      threadId,
      providerThread,
      providerTurnId,
      attemptId: RunAttemptId.make("attempt:stop-evidence"),
    });
    const runtime = {
      instanceId: providerInstanceId,
      driver,
      providerSessionId: sessionId,
      interruptTurn: () =>
        Effect.fail(
          new ProviderAdapter.ProviderAdapterInterruptError({
            driver: target === "different provider" ? ProviderDriverKind.make("claude") : driver,
            providerThreadId:
              target === "different thread"
                ? ProviderThreadId.make("other-thread")
                : providerThread.id,
            providerTurnId:
              target === "different turn" ? ProviderTurnId.make("other-turn") : providerTurnId,
            alreadyStopped: true,
          }),
        ),
    } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
    const control = ProviderTurnControlService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerProjectionStore(() =>
            Effect.succeed({
              providerThread,
              providerTurn: projection.providerTurns[0],
              attempt: projection.attempts[0],
              message: undefined,
              run: projection.runs[0],
            }),
          ),
          layerSessions(
            target === "missing session for child stop"
              ? ProviderSessionId.make("other-session")
              : sessionId,
            runtime,
          ),
          Layer.mock(EventSink.EventSinkV2)({}),
          McpAppModelContext.layerEmpty,
          ProviderSkillsTestkit.layer,
          ServerSettings.layerTest(),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(RunExecutionService.RunExecutionServiceV2)({}),
        ),
      ),
    );
    const error = yield* ProviderTurnControlService.ProviderTurnControlServiceV2.pipe(
      Effect.flatMap((service) =>
        service.interrupt({
          threadId,
          providerSessionId: sessionId,
          providerThreadId: providerThread.id,
          providerTurnId,
          ...(disposition === "permanent_failure"
            ? { subagent: { id: NodeId.make("child"), nativeTaskId: "child" } }
            : {}),
        }),
      ),
      Effect.flip,
      Effect.provide(control),
    );
    assert.equal(error.disposition, disposition);
  }),
);

it.effect("fails unresponsive when an adapter's steerTurn hangs past the awake timeout", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:steer-timeout");
    const sessionId = ProviderSessionId.make("provider-session:steer-timeout");
    const providerTurnId = ProviderTurnId.make("provider-turn:steer-timeout");
    const attemptId = RunAttemptId.make("run-attempt:steer-timeout");
    const providerThread = {
      id: ProviderThreadId.make("provider-thread:steer-timeout"),
      driver,
      providerInstanceId,
      providerSessionId: sessionId,
    } as OrchestrationV2ProviderThread;
    const projection = makeProjection({ now, threadId, providerThread, providerTurnId, attemptId });
    const runtime = {
      instanceId: providerInstanceId,
      driver,
      providerSessionId: sessionId,
      steerTurn: () => Effect.never,
    } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
    const layerControl = ProviderTurnControlService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerProjectionStore(() =>
            Effect.succeed({
              providerThread,
              providerTurn: projection.providerTurns[0],
              attempt: projection.attempts[0],
              message: {
                id: MessageId.make("message:steer-timeout"),
                text: "status?",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              } as unknown as NonNullable<
                ProjectionStore.ProjectionProviderControlContext["message"]
              >,
              run: {
                id: RunId.make("run:steer-timeout"),
                status: "running",
                activeAttemptId: attemptId,
              } as OrchestrationV2Run,
            }),
          ),
          layerSessions(sessionId, runtime),
          Layer.mock(EventSink.EventSinkV2)({}),
          McpAppModelContext.layerEmpty,
        ),
      ),
    );
    const exit = yield* Effect.gen(function* () {
      const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
      const fiber = yield* control
        .steer({
          threadId,
          providerSessionId: sessionId,
          providerThreadId: providerThread.id,
          providerTurnId,
          messageId: MessageId.make("message:steer-timeout"),
        })
        .pipe(Effect.forkScoped);
      for (let tick = 0; tick < 61; tick += 1) {
        yield* TestClock.adjust("1 second");
      }
      return yield* Fiber.await(fiber);
    }).pipe(Effect.provide(layerControl), Effect.scoped);
    assert.isTrue(Exit.isFailure(exit));
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause) as {
        readonly _tag?: string;
        readonly operation?: string;
        readonly unresponsive?: boolean;
      };
      assert.equal(error._tag, "ProviderTurnControlError");
      assert.equal(error.operation, "steer");
      assert.isTrue(error.unresponsive);
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ProviderSkillsTestkit.layer,
        ServerSettings.layerTest(),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({}),
      ),
    ),
  ),
);
