import {
  AUTHENTICATION_FAILED_FAILURE_CODE,
  ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  TurnItemId,
  EnvironmentId,
  NodeId,
  MessageId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderSessionId,
  ProviderDriverKind,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2RunStatus,
  type OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { createModelCapabilities, createModelSelection } from "@t3tools/shared/model";
import { usageLimitBlockedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import { describe, expect, it } from "vite-plus/test";

import { v2Projection, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { presentThreadShell } from "./models.ts";
import { scopedThreadKey } from "../environment/scoped.ts";
import {
  canResumeThread,
  backgroundWorkKindLabel,
  deriveReportedModelSelection,
  deriveLatestThreadRun,
  deriveProviderSubagentStatus,
  deriveProviderExtensionStatuses,
  deriveResumableRunId,
  deriveRunlessWorkStartedAt,
  deriveThreadActivityRun,
  deriveThreadRuntime,
  formatModelSelectionEffort,
  formatSubagentEffort,
  isBackgroundWorkStopPending,
  presentPendingBackgroundWork,
  deriveThreadFooterRowModel,
  previewHeldBackgroundWork,
  presentProviderGoal,
  presentRunStop,
  presentUndeliveredResults,
  readSelectedEffortValue,
  threadRuntimeHasInterruptibleRun,
} from "./threadExecution.ts";

const now = DateTime.makeUnsafe("2026-07-28T10:00:00.000Z");

describe("provider goal usage", () => {
  it("labels goal tokens as excluding cache and identifies the active duration", () => {
    expect(
      presentProviderGoal(
        {
          objective: "keep going",
          status: "active",
          tokensUsed: 30_072_613,
          timeUsedSeconds: 230_271,
        },
        true,
      ).usage,
    ).toBe("30.1m uncached tokens · 63h 57m 51s active");
  });

  it("uses the same token accounting label for a goal budget", () => {
    expect(
      presentProviderGoal(
        { objective: "Ship it", status: "paused", tokensUsed: 12_000, tokenBudget: 50_000 },
        false,
      ).usage,
    ).toBe("12k / 50k uncached tokens");
  });

  it("keeps Claude checks and goals without usage independent of token accounting", () => {
    expect(
      presentProviderGoal({ objective: "Ship it", status: "active", checks: 2 }, true).usage,
    ).toBe("2 checks");
    expect(presentProviderGoal({ objective: "Ship it", status: "active" }, false).usage).toBeNull();
  });
});
function request(
  id: string,
  status: OrchestrationV2RuntimeRequest["status"],
): OrchestrationV2RuntimeRequest {
  return {
    id: RuntimeRequestId.make(id),
    nodeId: NodeId.make(`node-${id}`),
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "command",
    status,
    responseCapability: { type: "not_resumable", reason: "Session ended." },
    createdAt: now,
    resolvedAt: status === "pending" ? null : now,
  };
}

function run(id: string, ordinal: number, status: OrchestrationV2RunStatus) {
  return {
    id: RunId.make(id),
    threadId: v2Projection.thread.id,
    ordinal,
    providerInstanceId: v2Projection.thread.providerInstanceId,
    modelSelection: v2Projection.thread.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`message-${id}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: status === "queued" ? null : now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
}

describe("thread execution presentation", () => {
  it("shows extension statuses only from the selected provider's current live session", () => {
    const instanceId = v2Projection.thread.modelSelection.instanceId;
    const providerThreadId = ProviderThreadId.make("native-status-thread");
    const sessionId = ProviderSessionId.make("native-status-session");
    const statuses = [{ key: "watch", text: "Watching" }];
    const projection = {
      thread: { ...v2Projection.thread, activeProviderThreadId: providerThreadId },
      providerThreads: [
        { id: providerThreadId, providerSessionId: sessionId, providerInstanceId: instanceId },
      ],
      providerSessions: [
        {
          id: sessionId,
          providerInstanceId: instanceId,
          status: "ready" as const,
          extensionStatuses: statuses,
        },
      ],
    };
    expect(deriveProviderExtensionStatuses(projection)).toEqual(statuses);
    expect(
      deriveProviderExtensionStatuses({
        ...projection,
        providerSessions: [
          ...projection.providerSessions,
          {
            ...projection.providerSessions[0]!,
            id: ProviderSessionId.make("unrelated"),
            extensionStatuses: [{ key: "wrong", text: "Wrong session" }],
          },
        ],
      }),
    ).toEqual(statuses);
    expect(
      deriveProviderExtensionStatuses({
        ...projection,
        providerSessions: [{ ...projection.providerSessions[0]!, status: "stopped" }],
      }),
    ).toEqual([]);
    expect(
      deriveProviderExtensionStatuses({
        ...projection,
        providerSessions: [{ ...projection.providerSessions[0]!, status: "error" }],
      }),
    ).toEqual(statuses);
    expect(
      deriveProviderExtensionStatuses({
        ...projection,
        providerSessions: [
          { ...projection.providerSessions[0]!, status: "error", extensionStatuses: [] },
        ],
      }),
    ).toEqual([]);
    expect(
      deriveProviderExtensionStatuses({
        ...projection,
        providerSessions: [{ ...projection.providerSessions[0]!, extensionStatuses: undefined }],
      }),
    ).toEqual([]);
    expect(
      deriveProviderExtensionStatuses({
        ...projection,
        thread: {
          ...projection.thread,
          modelSelection: { instanceId: ProviderInstanceId.make("other"), model: "default" },
        },
      }),
    ).toEqual([]);
    expect(deriveProviderExtensionStatuses(null)).toEqual([]);
  });

  it("derives the current root failure without inheriting errors from children or previous runs", () => {
    const failed = { ...run("limited", 1, "failed"), rootNodeId: NodeId.make("root") };
    const item = {
      id: TurnItemId.make("limit-error"),
      threadId: v2Projection.thread.id,
      runId: failed.id,
      nodeId: failed.rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "error" as const,
      status: "failed" as const,
      title: "Usage limit reached",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      failure: {
        class: "usage_limit" as const,
        message: "Plan limit reached",
        code: "usageLimitExceeded",
        retryable: null,
      },
    };
    const projection = { ...v2Projection, runs: [failed], turnItems: [item] };
    expect(deriveThreadRuntime(projection)).toMatchObject({
      lastError: "Plan limit reached",
      lastErrorClass: "usage_limit",
      lastErrorSource: "limit-error@2026-07-28T10:00:00.000Z",
    });
    // A retried run fails again through the same item, so only its failure time tells it apart.
    const later = DateTime.makeUnsafe("2026-07-28T10:05:00.000Z");
    const source = (input: Partial<Parameters<typeof deriveThreadRuntime>[0]>) =>
      deriveThreadRuntime({ ...projection, ...input })?.lastErrorSource;
    expect(source({ turnItems: [{ ...item, completedAt: later, updatedAt: later }] })).toBe(
      "limit-error@2026-07-28T10:05:00.000Z",
    );
    expect(source({ turnItems: [{ ...item, updatedAt: later }] })).toBe(
      "limit-error@2026-07-28T10:00:00.000Z",
    );
    const session = (lastError: string) => ({
      id: ProviderSessionId.make("failed-session"),
      driver: ProviderDriverKind.make("pi"),
      providerInstanceId: v2Projection.thread.providerInstanceId,
      status: "error" as const,
      cwd: "/repo",
      model: null,
      capabilities: {} as never,
      createdAt: now,
      updatedAt: later,
      lastError,
    });
    // A session that repeats the failure keeps its source, whatever the session's own updates.
    expect(source({ providerSessions: [session("Plan limit reached")] })).toBe(
      "limit-error@2026-07-28T10:00:00.000Z",
    );
    // Otherwise a session error belongs to the latest ended run, kept while a newer run starts.
    const ended = { ...failed, completedAt: now };
    const starting = [ended, run("next", 2, "starting")];
    expect(source({ runs: [ended], providerSessions: [session("Session failed")] })).toBe(
      "limited@2026-07-28T10:00:00.000Z",
    );
    expect(source({ runs: starting, providerSessions: [session("Session failed")] })).toBe(
      "limited@2026-07-28T10:00:00.000Z",
    );
    expect(source({ runs: starting, providerSessions: [session("Plan limit reached")] })).toBe(
      "limit-error@2026-07-28T10:00:00.000Z",
    );
    expect(deriveResumableRunId(projection, deriveThreadRuntime(projection))).toBe(failed.id);
    expect(
      deriveThreadRuntime({
        ...projection,
        turnItems: [{ ...item, nodeId: NodeId.make("child") }],
      }),
    ).toMatchObject({ lastError: null, lastErrorClass: null });
    expect(
      deriveThreadRuntime({
        ...projection,
        runs: [{ ...failed, rootNodeId: NodeId.make("new-root") }],
      }),
    ).toMatchObject({ lastError: null, lastErrorClass: null });
    expect(
      deriveThreadRuntime({ ...projection, runs: [failed, run("new", 2, "running")] }),
    ).toMatchObject({ status: "running", lastError: null, lastErrorClass: null });
  });

  it.each([
    {
      name: "a provider without native resume",
      nativeResume: false,
      delivered: true,
      resumes: false,
    },
    { name: "an undelivered message", nativeResume: false, delivered: false, resumes: true },
    { name: "a provider with native resume", nativeResume: true, delivered: true, resumes: true },
    {
      name: "a session from an older server",
      nativeResume: undefined,
      delivered: true,
      resumes: true,
    },
  ])("offers to resume an interrupted run on $name", ({ nativeResume, delivered, resumes }) => {
    const providerThreadId = ProviderThreadId.make("stopped-thread");
    const sessionId = ProviderSessionId.make("stopped-session");
    const attemptId = RunAttemptId.make("stopped-attempt");
    const stopped = { ...run("stopped", 1, "interrupted"), providerThreadId };
    const projection = {
      ...v2Projection,
      runs: [stopped],
      attempts: [{ id: attemptId, runId: stopped.id, attemptOrdinal: 1, reason: "initial" }],
      providerTurns: delivered ? [{ runAttemptId: attemptId }] : [],
      providerThreads: [{ id: providerThreadId, providerSessionId: sessionId }],
      providerSessions: [
        { id: sessionId, capabilities: { turns: { supportsNativeResume: nativeResume } } },
      ],
    } as unknown as typeof v2Projection;
    expect(deriveResumableRunId(projection, null)).toBe(resumes ? stopped.id : null);
  });

  // regression: #15029 working timers no longer reset on every background wake
  it("counts a wake run's activity from the start of the work it continues", () => {
    const workStartedAt = DateTime.makeUnsafe("2026-07-28T09:20:00.000Z");
    const wake = { ...run("wake", 2, "running"), workStartedAt };
    expect(
      deriveThreadRuntime({ ...v2Projection, runs: [run("prompt", 1, "completed"), wake] })
        ?.activityStartedAt,
    ).toBe("2026-07-28T09:20:00.000Z");
    expect(
      deriveThreadRuntime({ ...v2Projection, runs: [run("prompt", 1, "running")] })
        ?.activityStartedAt,
    ).toBe("2026-07-28T10:00:00.000Z");
  });

  it("keeps a subscription limit visible while later messages stay queued", () => {
    const failed = {
      ...run("limited", 1, "failed"),
      rootNodeId: NodeId.make("root"),
      completedAt: now,
    };
    const queued = run("queued", 2, "queued");
    const item = {
      id: TurnItemId.make("limit-error"),
      threadId: v2Projection.thread.id,
      runId: failed.id,
      nodeId: failed.rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "error" as const,
      status: "failed" as const,
      title: "Usage limit reached",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      failure: {
        class: "usage_limit" as const,
        message: "Plan limit reached",
        code: "usageLimitExceeded",
        retryable: null,
      },
    };
    const projection = { ...v2Projection, runs: [failed, queued], turnItems: [item] };

    expect(deriveLatestThreadRun(projection)?.runId).toBe(failed.id);
    expect(deriveThreadActivityRun(projection)?.runId).toBe(failed.id);
    expect(deriveThreadRuntime(projection)).toMatchObject({
      status: "failed",
      lastError: "Plan limit reached",
      lastErrorClass: "usage_limit",
    });
    expect(deriveResumableRunId(projection, deriveThreadRuntime(projection))).toBe(failed.id);
    const cancelledQueued = {
      ...run("cancelled-queued", 3, "cancelled"),
      startedAt: null,
      completedAt: now,
    };
    expect(
      usageLimitBlockedRun([failed, queued, cancelledQueued], projection.turnItems, null)?.id,
    ).toBe(failed.id);
    expect(
      deriveThreadRuntime({ ...projection, runs: [failed, queued, cancelledQueued] }),
    ).toMatchObject({ status: "failed", lastErrorClass: "usage_limit" });
    const providerError = {
      ...projection,
      turnItems: [{ ...item, failure: { ...item.failure, class: "provider_error" as const } }],
    };
    expect(deriveThreadRuntime(providerError)).toMatchObject({
      status: "queued",
      lastErrorClass: null,
    });
    expect(deriveResumableRunId(providerError, deriveThreadRuntime(providerError))).toBeNull();
    // Unlike a usage limit, a lost connection does not hold the queue, so only a last run resumes.
    const lostConnection = {
      ...projection,
      runs: [failed],
      turnItems: [{ ...item, failure: { ...item.failure, class: "transport_error" as const } }],
    };
    expect(deriveResumableRunId(lostConnection, deriveThreadRuntime(lostConnection))).toBe(
      failed.id,
    );
    const overloaded = {
      ...lostConnection,
      turnItems: [
        {
          ...item,
          failure: {
            ...item.failure,
            class: "provider_error" as const,
            code: "api_error_529",
          },
        },
      ],
    };
    expect(deriveResumableRunId(overloaded, deriveThreadRuntime(overloaded))).toBe(failed.id);
    const rejectedLogin = {
      ...lostConnection,
      turnItems: [
        {
          ...item,
          failure: {
            ...item.failure,
            class: "provider_error" as const,
            code: AUTHENTICATION_FAILED_FAILURE_CODE,
          },
        },
      ],
    };
    // A continuation would lose the message of an agent that never started; sending it again recovers it.
    expect(deriveResumableRunId(rejectedLogin, deriveThreadRuntime(rejectedLogin))).toBeNull();
    const rejectedMidWork = {
      ...rejectedLogin,
      turnItems: [
        {
          ...item,
          id: TurnItemId.make("reasoning"),
          ordinal: 0,
          type: "reasoning" as const,
          status: "completed" as const,
          streaming: false,
        },
        ...rejectedLogin.turnItems,
      ],
    };
    expect(deriveResumableRunId(rejectedMidWork, deriveThreadRuntime(rejectedMidWork))).toBe(
      failed.id,
    );
    const setupOffline = {
      ...lostConnection,
      turnItems: [
        {
          ...item,
          failure: {
            ...item.failure,
            class: "transport_error" as const,
            code: ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
          },
        },
      ],
    };
    expect(deriveResumableRunId(setupOffline, deriveThreadRuntime(setupOffline))).toBeNull();
    // The agent never saw the message, so the run goes again instead of being continued.
    const startOffline = {
      ...setupOffline,
      turnItems: [
        {
          ...item,
          failure: {
            ...item.failure,
            class: "transport_error" as const,
            code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
          },
        },
      ],
    };
    expect(deriveResumableRunId(startOffline, deriveThreadRuntime(startOffline))).toBeNull();
  });

  it("keeps live activity attached to an executing run when a newer run is queued", () => {
    const runningRun = run("run-running", 1, "running");
    const queuedRun = run("run-queued", 2, "queued");
    const projection = { ...v2Projection, runs: [queuedRun, runningRun], updatedAt: now };

    expect(deriveLatestThreadRun(projection)?.runId).toBe(queuedRun.id);
    expect(deriveThreadActivityRun(projection)).toMatchObject({
      runId: runningRun.id,
      status: "running",
    });

    const runtime = deriveThreadRuntime(projection);
    expect(runtime).toMatchObject({
      status: "running",
      activeRunId: runningRun.id,
    });
    expect(threadRuntimeHasInterruptibleRun(runtime)).toBe(true);
  });

  it("marks an open run whose provider turn already ended", () => {
    const attemptId = RunAttemptId.make("attempt-open");
    const openRun = { ...run("run-open", 1, "running"), activeAttemptId: attemptId };
    const providerTurn = (status: "running" | "failed") => ({
      id: ProviderTurnId.make("provider-turn-open"),
      providerThreadId: ProviderThreadId.make("provider-thread-open"),
      nodeId: NodeId.make("node-open"),
      runAttemptId: attemptId,
      nativeTurnRef: null,
      ordinal: 1,
      status,
      startedAt: now,
      completedAt: status === "running" ? null : now,
    });
    const projection = (status: "running" | "failed") => ({
      ...v2Projection,
      runs: [openRun],
      providerTurns: [providerTurn(status)],
      updatedAt: now,
    });

    expect(deriveThreadActivityRun(projection("running"))?.turnEnded).toBeUndefined();
    expect(deriveThreadActivityRun(projection("failed"))).toMatchObject({
      status: "running",
      turnEnded: true,
    });
  });

  // The server marks a run running before the provider opens, which can take minutes.
  it("labels an open run whose provider has not started a turn", () => {
    const attemptId = RunAttemptId.make("attempt-starting");
    const openRun = { ...run("run-starting", 1, "running"), activeAttemptId: attemptId };
    const session = {
      id: ProviderSessionId.make("session-starting"),
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: openRun.providerInstanceId,
      status: "starting" as const,
      cwd: "/repo",
      model: null,
      // The label reads only the driver.
      capabilities: {} as never,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    };
    const starting = { ...v2Projection, runs: [openRun], providerSessions: [session] };

    expect(deriveThreadActivityRun(starting)?.providerStartingLabel).toBe("Starting Claude");
    expect(deriveThreadActivityRun(starting)?.providerStarting).toEqual({
      instanceId: openRun.providerInstanceId,
      driver: session.driver,
    });
    expect(
      deriveThreadActivityRun({
        ...starting,
        providerSessions: [{ ...session, startupPhase: "plugins" }],
      })?.providerStartingLabel,
    ).toBe("Loading Claude plugins");
    expect(
      deriveThreadActivityRun({
        ...starting,
        providerSessions: [{ ...session, startupPhase: "a-later-server's-phase" }],
      })?.providerStartingLabel,
    ).toBe("Starting Claude");
    // A session shared by several threads shows its phase only on the thread it names.
    const sharedPhase = (threadId: ThreadId) =>
      deriveThreadActivityRun({
        ...starting,
        providerSessions: [{ ...session, startupPhase: "mcp", startupPhaseThreadId: threadId }],
      })?.providerStartingLabel;
    expect(sharedPhase(v2Projection.thread.id)).toBe("Starting Claude MCP servers");
    expect(sharedPhase(ThreadId.make("another-thread"))).toBe("Starting Claude");
    expect(
      deriveThreadActivityRun({ ...starting, providerSessions: [] })?.providerStartingLabel,
    ).toBe("Starting");
    // Before its session exists, the run still names its provider from the instances the client knows.
    const unopened = deriveThreadActivityRun({ ...starting, providerSessions: [] }, [
      { instanceId: openRun.providerInstanceId, driver: session.driver },
    ]);
    expect(unopened?.providerStartingLabel).toBe("Starting Claude");
    expect(unopened?.providerStarting).toEqual({
      instanceId: openRun.providerInstanceId,
      driver: session.driver,
    });

    const providerTurnId = ProviderTurnId.make("provider-turn-starting");
    const turnStarted = {
      ...starting,
      providerTurns: [
        {
          id: providerTurnId,
          providerThreadId: ProviderThreadId.make("provider-thread-starting"),
          nodeId: NodeId.make("node-starting"),
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running" as const,
          startedAt: now,
          completedAt: null,
        },
      ],
    };
    expect(deriveThreadActivityRun(turnStarted)?.providerStartingLabel).toBeUndefined();

    // A provider can still be preparing after its turn opens; its phase shows until the first output.
    const connecting = {
      ...turnStarted,
      providerSessions: [{ ...session, startupPhase: "connecting" }],
    };
    expect(deriveThreadActivityRun(connecting)?.providerStartingLabel).toBe("Connecting to Claude");
    const reasoning = {
      id: TurnItemId.make("first-output"),
      threadId: v2Projection.thread.id,
      runId: openRun.id,
      nodeId: null,
      providerThreadId: null,
      providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "reasoning" as const,
      status: "running" as const,
      streaming: true,
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    expect(
      deriveThreadActivityRun({ ...connecting, turnItems: [reasoning] })?.providerStartingLabel,
    ).toBeUndefined();
  });

  it("presents a held queue as the stopped run instead of queued work", () => {
    const interrupted = { ...run("run-interrupted", 1, "interrupted"), completedAt: now };
    const held = { ...run("run-held", 2, "queued"), queueHeld: true };
    const projection = { ...v2Projection, runs: [interrupted, held], updatedAt: now };

    expect(deriveLatestThreadRun(projection)?.runId).toBe(interrupted.id);
    expect(deriveThreadActivityRun(projection)?.runId).toBe(interrupted.id);
    expect(deriveThreadRuntime(projection)).toMatchObject({
      status: "interrupted",
      activeRunId: null,
    });
    expect(deriveResumableRunId(projection, deriveThreadRuntime(projection))).toBe(interrupted.id);

    const resumed = { ...projection, runs: [interrupted, { ...held, queueHeld: false }] };
    expect(deriveThreadRuntime(resumed)).toMatchObject({ status: "queued" });

    const onlyHeld = {
      ...projection,
      runs: [held],
      thread: { ...projection.thread, activeProviderThreadId: null },
    };
    expect(deriveLatestThreadRun(onlyHeld)).toBeNull();
    expect(deriveThreadRuntime(onlyHeld)).toBeNull();
  });

  it.each([
    { name: "no requests", requests: [], runId: "run-stopped", held: false, expected: true },
    {
      name: "a pending request",
      requests: [request("approval", "pending")],
      runId: "run-stopped",
      held: false,
      expected: false,
    },
    {
      name: "only a resolved request",
      requests: [request("approval", "resolved")],
      runId: "run-stopped",
      held: false,
      expected: true,
    },
    {
      name: "a held queue behind a blocked continuation",
      requests: [request("approval", "pending")],
      runId: "run-stopped",
      held: true,
      expected: false,
    },
    {
      name: "a held queue with no run to continue",
      requests: [request("approval", "pending")],
      runId: null,
      held: true,
      expected: true,
    },
    { name: "nothing to resume", requests: [], runId: null, held: false, expected: false },
  ])("decides whether Resume can start with $name", ({ requests, runId, held, expected }) => {
    expect(
      canResumeThread(
        { runtimeRequests: requests },
        runId === null ? null : RunId.make(runId),
        held,
      ),
    ).toBe(expected);
  });

  it("does not expose a queued-only run as interruptible", () => {
    const queuedRun = run("run-queued", 1, "queued");
    const projection = { ...v2Projection, runs: [queuedRun], updatedAt: now };

    expect(deriveThreadActivityRun(projection)).toMatchObject({
      runId: queuedRun.id,
      status: "queued",
    });

    const runtime = deriveThreadRuntime(projection);
    expect(runtime).toMatchObject({
      status: "queued",
      activeRunId: null,
    });
    expect(threadRuntimeHasInterruptibleRun(runtime)).toBe(false);
  });
});

describe("presentRunStop", () => {
  const signal = (type: "run_interrupt_request" | "run_interrupt_result", runId: RunId) => ({
    id: TurnItemId.make(`${type}:${runId}`),
    threadId: v2Projection.thread.id,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: type === "run_interrupt_result" ? ("interrupted" as const) : ("completed" as const),
    title: "Interrupt",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type,
    message: "Stopped by user",
  });
  const running = run("run-stopping", 1, "running");
  const request = signal("run_interrupt_request", running.id);

  it.each([
    { name: "no Stop", runs: [running], turnItems: [], state: null },
    {
      name: "a Stop the agent is winding down",
      runs: [running],
      turnItems: [request],
      state: "stopping",
    },
    {
      name: "a Stop the provider never confirmed",
      runs: [running],
      turnItems: [{ ...request, unresponsiveAt: now }],
      state: "unresponsive",
    },
    {
      name: "a Stop that ended the run",
      runs: [running],
      turnItems: [request, signal("run_interrupt_result", running.id)],
      state: null,
    },
    {
      name: "a settled run's background work still stopping",
      runs: [{ ...running, status: "completed" as const, completedAt: now }],
      turnItems: [request],
      state: null,
    },
    {
      name: "a settled run whose background work ignored Stop",
      runs: [{ ...running, status: "completed" as const, completedAt: now }],
      turnItems: [{ ...request, unresponsiveAt: now }],
      state: "unresponsive",
    },
    {
      name: "a settled run whose background work ignored Stop, with a queued follow-up",
      runs: [
        { ...running, status: "completed" as const, completedAt: now },
        run("run-queued", 2, "queued"),
      ],
      turnItems: [{ ...request, unresponsiveAt: now }],
      state: "unresponsive",
    },
  ])("presents $name", ({ runs, turnItems, state }) => {
    expect(presentRunStop({ runs, turnItems })?.state ?? null).toBe(state);
  });
});

describe("deriveRunlessWorkStartedAt", () => {
  const later = DateTime.makeUnsafe("2026-07-28T10:05:00.000Z");
  const rootTurn = (
    status: OrchestrationV2ExecutionNode["status"],
    startedAt = now,
  ): OrchestrationV2ExecutionNode => ({
    id: NodeId.make("child-root"),
    threadId: v2Projection.thread.id,
    runId: null,
    parentNodeId: null,
    rootNodeId: NodeId.make("child-root"),
    kind: "root_turn",
    status,
    countsForRun: false,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt,
    completedAt: null,
  });

  const nativeChild = {
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      creationSource: "provider" as const,
      lineage: {
        parentThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent" as const,
        rootThreadId: ThreadId.make("parent"),
      },
    },
  };

  it("times a provider-native subagent from its runless root turn while it works", () => {
    const projection = {
      ...nativeChild,
      thread: {
        ...nativeChild.thread,
        activeProviderThreadId: ProviderThreadId.make("native-child"),
      },
      nodes: [rootTurn("running", later)],
    };
    expect(deriveRunlessWorkStartedAt(projection)).toBe("2026-07-28T10:05:00.000Z");
    expect(deriveThreadRuntime(projection)).toBeNull();
  });

  it("ignores root turns that belong to a run, and threads the provider does not run", () => {
    const owned = { ...rootTurn("running"), runId: RunId.make("run-1") };
    expect(deriveRunlessWorkStartedAt({ ...nativeChild, nodes: [owned] })).toBeNull();
    expect(
      deriveRunlessWorkStartedAt({ ...v2Projection, nodes: [rootTurn("running")] }),
    ).toBeNull();
  });
});

describe("deriveProviderSubagentStatus", () => {
  const root = {
    id: NodeId.make("child-root"),
    threadId: v2Projection.thread.id,
    runId: null,
    parentNodeId: null,
    rootNodeId: NodeId.make("child-root"),
    kind: "root_turn" as const,
    status: "completed" as const,
    countsForRun: false,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: now,
  };
  const child = (creationSource: "provider" | "mcp") => ({
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      creationSource,
      lineage: {
        parentThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent" as const,
        rootThreadId: ThreadId.make("parent"),
      },
    },
    nodes: [root],
  });

  it("leaves T3 delegated tasks and ordinary threads alone", () => {
    expect(deriveProviderSubagentStatus(child("mcp"))).toBeNull();
    expect(deriveProviderSubagentStatus({ ...v2Projection, nodes: [root] })).toBeNull();
  });
});

describe("provider-reported model selection", () => {
  const selected = v2Projection.thread.modelSelection;
  const reported = { ...selected, options: [{ id: "reasoningEffort", value: "default" }] };
  const providerThread = {
    id: ProviderThreadId.make("active"),
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: selected.instanceId,
    providerSessionId: ProviderSessionId.make("session"),
    appThreadId: v2Projection.thread.id,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle" as const,
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    nativeMetadata: { modelSelection: reported },
  };
  const projection = {
    ...v2Projection,
    thread: { ...v2Projection.thread, activeProviderThreadId: providerThread.id },
    providerThreads: [providerThread],
  };

  it("reads only the active provider thread's reported selection", () => {
    expect(deriveReportedModelSelection(projection)).toBe(reported);
    expect(
      deriveReportedModelSelection({
        ...projection,
        thread: { ...projection.thread, activeProviderThreadId: null },
      }),
    ).toBeNull();
    expect(
      deriveReportedModelSelection({
        ...projection,
        providerThreads: [
          { ...providerThread, providerInstanceId: ProviderInstanceId.make("other") },
        ],
      }),
    ).toBeNull();
  });
});

describe("formatModelSelectionEffort", () => {
  it("labels an old Ultracode effort by the effort it runs at", () => {
    const models = [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "effort",
              label: "Reasoning",
              type: "select",
              options: [
                { id: "high", label: "High", isDefault: true },
                { id: "xhigh", label: "Extra High" },
              ],
            },
            { id: "ultracode", label: "Ultracode", type: "boolean" },
          ],
        }),
      },
    ];
    const selection = createModelSelection(
      ProviderInstanceId.make("claudeAgent"),
      "claude-opus-5-5",
      [{ id: "effort", value: "ultracode" }],
    );

    expect(formatModelSelectionEffort(selection, models)).toBe("Extra High");
  });

  it("reads ACP thought_level and role: reasoning controls for cataloged and uncataloged models", () => {
    const models = [
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "thought_level",
              label: "Thinking",
              type: "select",
              role: "reasoning",
              options: [
                { id: "medium", label: "Medium", isDefault: true },
                { id: "high", label: "High" },
              ],
            },
          ],
        }),
      },
      {
        slug: "acp-custom-agent",
        name: "ACP Custom Agent",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "custom_thinking_mode",
              label: "Thinking",
              type: "select",
              role: "reasoning",
              options: [{ id: "deep", label: "Deep" }],
            },
          ],
        }),
      },
    ];
    const antigravitySelection = createModelSelection(
      ProviderInstanceId.make("antigravity"),
      "gemini-4-neon",
      [{ id: "thought_level", value: "high" }],
    );
    const customSelection = createModelSelection(
      ProviderInstanceId.make("acpRegistry"),
      "acp-custom-agent",
      [{ id: "custom_thinking_mode", value: "deep" }],
    );
    const uncatalogedSelection = createModelSelection(
      ProviderInstanceId.make("antigravity"),
      "gemini-4-neon-preview",
      [{ id: "thought_level", value: "high" }],
    );

    expect(formatModelSelectionEffort(antigravitySelection, models)).toBe("High");
    expect(
      formatModelSelectionEffort(
        createModelSelection(ProviderInstanceId.make("antigravity"), "gemini-4-neon", [
          { id: "thinking_level", value: "high" },
        ]),
        models,
      ),
    ).toBe("High");
    expect(formatModelSelectionEffort(customSelection, models)).toBe("Deep");
    expect(
      formatSubagentEffort({
        modelSlug: "gemini-4-neon-preview",
        modelSelection: uncatalogedSelection,
        provider: { driver: ProviderDriverKind.make("antigravity"), models },
      }),
    ).toBe("high");
    expect(
      readSelectedEffortValue(customSelection, models[1]?.capabilities?.optionDescriptors),
    ).toBe("deep");
  });
});

describe("isBackgroundWorkStopPending", () => {
  const tasks = [{ taskId: "dev-server" }];
  const sent = { threadKey: "env:thread", taskIds: ["dev-server"], retryAt: null };
  const accepted = { ...sent, retryAt: 10_000 };

  it("stays pending after acceptance while a stopped task is still listed", () => {
    expect(isBackgroundWorkStopPending(sent, "env:thread", tasks, false)).toBe(true);
    expect(isBackgroundWorkStopPending(accepted, "env:thread", tasks, false)).toBe(true);
  });

  it("ends once the stopped tasks leave, even if new work starts", () => {
    expect(isBackgroundWorkStopPending(accepted, "env:thread", [], false)).toBe(false);
    expect(isBackgroundWorkStopPending(accepted, "env:thread", [{ taskId: "next" }], false)).toBe(
      false,
    );
  });

  it("allows retry at the deadline even if a stopped task remains", () => {
    const request = { ...accepted, retryAt: 10_000 };
    expect(isBackgroundWorkStopPending(request, "env:thread", tasks, false)).toBe(true);
    expect(isBackgroundWorkStopPending(request, "env:thread", tasks, true)).toBe(false);
  });

  it("only applies to the thread that sent the Stop", () => {
    expect(isBackgroundWorkStopPending(null, "env:thread", tasks, false)).toBe(false);
    expect(isBackgroundWorkStopPending(sent, "env:other", tasks, false)).toBe(false);
  });
});

describe("presentProviderGoal", () => {
  it("rolls token counts that round to 1000k over to 1m", () => {
    const usage = (tokensUsed: number) =>
      presentProviderGoal(
        { objective: "Ship the feature", status: "active", tokensUsed, tokenBudget: 2_000_000 },
        true,
      ).usage;
    expect(usage(999_499)).toBe("999k / 2m uncached tokens");
    expect(usage(999_500)).toBe("1m / 2m uncached tokens");
    expect(usage(999_999)).toBe("1m / 2m uncached tokens");
    expect(usage(1_000_000)).toBe("1m / 2m uncached tokens");
    expect(
      presentProviderGoal(
        {
          objective: "Ship the feature",
          status: "paused",
          tokensUsed: 999_500,
          tokenBudget: 999_500,
        },
        false,
      ).usage,
    ).toBe("1m / 1m uncached tokens");
  });
});

describe("presentPendingBackgroundWork", () => {
  const environmentId = EnvironmentId.make("owner");
  const threadId = ThreadId.make("parent");
  const sourceThreadId = ThreadId.make("child");
  const runId = RunId.make("first");
  const command = {
    type: "command_execution",
    threadId,
    runId,
    id: TurnItemId.make("item"),
    nativeItemRef: {
      nativeId: "native",
      driver: ProviderDriverKind.make("codex"),
      strength: "strong",
    },
    status: "running",
    title: "Build",
    input: "npm test",
    startedAt: now,
    updatedAt: now,
    completedAt: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    parentItemId: null,
    ordinal: 1,
  } as const;
  const task = {
    kind: "command",
    taskId: "provider",
    nativeItemId: "native",
    description: "Build",
  } as const;
  const context = { environmentId, threadId, turnItems: [command], subagents: [] };

  // The call that starts background work completes at once; the pending list says it still runs.
  it.each([
    ["command", { ...command, status: "completed" }, "Running · Build"],
    ["monitor", { ...command, status: "completed" }, "Running · Build"],
    ["command", undefined, "Running · Build"],
    ["command", { ...command, status: "pending" }, "Background work"],
    ["command", { ...command, status: "waiting" }, "Background work"],
  ] as const)("titles a %s started by %o as %s", (kind, item, title) => {
    const work = presentPendingBackgroundWork([{ ...task, kind, itemId: command.id }], undefined, {
      ...context,
      turnItems: item ? [item] : [],
    });
    expect(work?.title).toBe(title);
  });

  it("suppresses only the slotted child approval in the footer view", () => {
    const first = {
      ...presentThreadShell(environmentId, v2ThreadShell),
      hasPendingApprovals: true,
    };
    const second = { ...first, environmentId: EnvironmentId.make("remote") };
    const childThreadInputs = Object.freeze([first, second]);
    const model = deriveThreadFooterRowModel({
      ...context,
      tasks: [task],
      childThreadInputs,
      slottedApprovalChildKeys: new Set([scopedThreadKey({ environmentId, threadId: first.id })]),
    });
    expect(model.childThreadInputs).toEqual([second]);
    expect(childThreadInputs).toEqual([first, second]);
  });

  it("keeps held and unheld work with colliding IDs distinct", () => {
    const work = presentPendingBackgroundWork(
      [task, { ...task, sourceThreadId, awaited: true, description: "Wait here" }],
      undefined,
      context,
    );
    expect(work?.title).toBe("Waiting · Wait here");
    expect(new Set(work?.items.map((row) => row.key)).size).toBe(2);
    expect(work?.items.map((row) => row.item?.id)).toEqual(["item", undefined]);
  });

  it("resolves the app runner by item id, keeping its node separate from same-label native commands", () => {
    const runner = {
      ...command,
      type: "subagent",
      id: TurnItemId.make("runner"),
      subagentId: NodeId.make("node"),
      origin: "app_owned",
      driver: command.nativeItemRef.driver,
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: null,
      prompt: "Build",
      result: null,
      command: { command: "vp test", cwd: "/repo", timeoutMinutes: 20, logPath: "internal" },
    } as const;
    const work = presentPendingBackgroundWork([{ ...task, itemId: runner.id }], undefined, {
      ...context,
      turnItems: [runner, command],
    });
    expect(work?.items[0]?.item).toBe(runner);
  });

  it("refuses ambiguous, wrong run, wrong kind, and missing history instead of guessing by label", () => {
    const other = { ...command, id: TurnItemId.make("other"), runId: RunId.make("other-run") };
    const work = presentPendingBackgroundWork(
      [
        task,
        { ...task, itemId: TurnItemId.make("missing") },
        { ...task, runId: RunId.make("missing") },
        { ...task, kind: "monitor" },
        { ...task, runId },
      ],
      undefined,
      { ...context, turnItems: [command, other] },
    );
    expect(work?.items.map((row) => row.item?.id)).toEqual([
      undefined,
      undefined,
      undefined,
      "item",
      undefined,
    ]);
  });

  it("names a command by its script, not the shell that wraps it", () => {
    const presentation = presentPendingBackgroundWork([
      {
        taskId: "call_1",
        kind: "command",
        description: `/bin/zsh -lc "mv a.ts b.ts\ncat > b.ts <<'EOF'\nexport {};\nEOF"`,
      },
    ]);
    expect(presentation?.items[0]?.label).toBe("mv a.ts b.ts\ncat > b.ts <<'EOF'\nexport {};\nEOF");
  });

  it("names the work the run waits on and lists what it left running", () => {
    const presentation = presentPendingBackgroundWork([
      { taskId: "dev", kind: "command", description: "pnpm dev" },
      { taskId: "review", kind: "subagent", description: "Review the diff" },
    ]);

    expect(presentation).toMatchObject({ title: "Waiting · Review the diff", waiting: true });
    expect(presentation?.items.map((item) => item.taskId)).toEqual(["review", "dev"]);
  });

  it("previews only the held work, capped, with how many more", () => {
    const preview = previewHeldBackgroundWork(
      [
        { taskId: "dev", kind: "command", description: "pnpm dev" },
        { taskId: "a", kind: "subagent", description: "Review A" },
        { taskId: "b", kind: "subagent", description: "Review B" },
        { taskId: "c", kind: "subagent", description: "Review C" },
      ],
      2,
    );

    expect({
      taskIds: preview.items.map((item) => item.taskId),
      held: preview.held.length,
      overflow: preview.overflow,
      kind: backgroundWorkKindLabel(preview.items[0]!.kind),
    }).toEqual({ taskIds: ["a", "b"], held: 3, overflow: 1, kind: "Subagent" });
  });

  it("frames undelivered delegated results as waiting to continue", () => {
    const single = presentUndeliveredResults({
      count: 1,
      oldestCompletedAt: now,
      items: [
        {
          taskId: "node:rethink",
          kind: "subagent",
          label: "Worktree queue · first principles",
          childThreadId: ThreadId.make("thread:rethink"),
          completedAt: now,
        },
      ],
    });
    expect(single).toEqual({
      title: "Waiting to continue · Worktree queue · first principles",
      count: 1,
      items: [
        {
          taskId: "node:rethink",
          kind: "subagent",
          label: "Worktree queue · first principles",
          childThreadId: ThreadId.make("thread:rethink"),
          remote: undefined,
        },
      ],
    });

    const multiple = presentUndeliveredResults({
      count: 2,
      oldestCompletedAt: now,
      items: [
        {
          taskId: "node:rethink",
          kind: "subagent",
          label: "Worktree queue · first principles",
          completedAt: now,
        },
        {
          taskId: "node:prior",
          kind: "subagent",
          label: "Worktree queue · prior art",
          completedAt: now,
        },
      ],
    });
    expect(multiple).toMatchObject({
      title: "Waiting to continue · 2 subagents",
      count: 2,
    });

    const mixedTruncated = presentUndeliveredResults({
      count: 6,
      counts: { subagent: 5, command: 1 },
      oldestCompletedAt: now,
      items: Array.from({ length: 5 }, (_, index) => ({
        taskId: `node:sub-${index}`,
        kind: "subagent" as const,
        label: `Subagent ${index}`,
        completedAt: now,
      })),
    });
    expect(mixedTruncated?.title).toBe("Waiting to continue · 5 subagents and 1 command");

    // Older servers without `counts` fall back to a neutral task count instead of fabricating kind counts.
    const legacyTruncated = presentUndeliveredResults({
      count: 6,
      oldestCompletedAt: now,
      items: Array.from({ length: 5 }, (_, index) => ({
        taskId: `node:sub-${index}`,
        kind: "subagent" as const,
        label: `Subagent ${index}`,
        completedAt: now,
      })),
    });
    expect(legacyTruncated?.title).toBe("Waiting to continue · 6 tasks");
  });

  it("keeps runtime idle while finished delegated tasks await delivery, without hiding an active run", () => {
    const runId = RunId.make("run:1");
    const completedRun = {
      id: runId,
      threadId: v2Projection.thread.id,
      ordinal: 1,
      userMessageId: MessageId.make("message:1"),
      providerInstanceId: v2Projection.thread.providerInstanceId,
      modelSelection: v2Projection.thread.modelSelection,
      providerThreadId: null,
      status: "completed" as const,
      activeAttemptId: null,
      rootNodeId: null,
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
    };
    const sibling = {
      id: NodeId.make("node:rethink"),
      threadId: v2Projection.thread.id,
      runId,
      parentNodeId: NodeId.make("node:root"),
      origin: "app_owned" as const,
      createdBy: "agent" as const,
      driver: ProviderDriverKind.make("antigravity"),
      providerInstanceId: ProviderInstanceId.make("antigravity_asd"),
      providerThreadId: null,
      childThreadId: ThreadId.make("thread:rethink"),
      nativeTaskRef: null,
      prompt: "First principles",
      title: "Worktree queue · first principles",
      model: null,
      status: "completed" as const,
      result: "Done",
      completionDelivery: { state: "claimed" as const, observedByRunId: null },
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };

    const idleRuntime = deriveThreadRuntime({
      ...v2Projection,
      runs: [completedRun],
      subagents: [sibling],
    });
    expect(idleRuntime?.status).toBe("idle");

    const runningRunId = RunId.make("run:2");
    const liveRuntime = deriveThreadRuntime({
      ...v2Projection,
      runs: [
        completedRun,
        {
          ...completedRun,
          id: runningRunId,
          ordinal: 2,
          userMessageId: MessageId.make("message:2"),
          status: "running",
          completedAt: null,
        },
      ],
      subagents: [sibling],
    });
    expect(liveRuntime).toMatchObject({ status: "running", activeRunId: runningRunId });
    expect(threadRuntimeHasInterruptibleRun(liveRuntime)).toBe(true);

    const queuedRunId = RunId.make("run:3");
    const queuedRuntime = deriveThreadRuntime({
      ...v2Projection,
      runs: [
        completedRun,
        {
          ...completedRun,
          id: queuedRunId,
          ordinal: 2,
          userMessageId: MessageId.make("message:3"),
          status: "queued",
          startedAt: null,
          completedAt: null,
        },
      ],
      subagents: [sibling],
    });
    expect(queuedRuntime).toMatchObject({ status: "queued", activeRunId: null });
    expect(threadRuntimeHasInterruptibleRun(queuedRuntime)).toBe(false);
  });
});
