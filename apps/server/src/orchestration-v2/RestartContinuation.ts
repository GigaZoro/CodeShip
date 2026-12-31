import { executionTurnItemTypes } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  IDLE_COMPACTION_TEXT,
  isCompactionCommandMessage,
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  latestProviderTurnForAttempt,
  orchestrationV2RunAwaitsMemory,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
  ProjectionRecords,
  ProjectionRuntimeRecoveryState,
} from "./ProjectionStore.ts";

import { isCodexWorkspaceRoutingFailure } from "../provider/CodexWorkspaceRouting.ts";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as ServerSettings from "../serverSettings.ts";
import { isNativeMaintenanceCommand } from "./CommandPolicy.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import {
  type BackgroundWorkLossCause,
  awaitingProviderThreadId,
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  continuationFailedBeforePrompt,
  isAwaitedWork,
  isRestartContinuationSource,
  isRestartNoteSource,
  isSettledRun,
  neverStarted,
  promptNeverDelivered,
  restartAwaitedTaskResultsNote,
  restartCancelledBackgroundWorkNote,
  restartContinuationNote,
  restartCutCalls,
  restartCutCallsNote,
  restartDelegatedTasksNote,
  restartLeavesThreadAsIs,
  restartRetryNotices,
  supersededRun,
  toldBackgroundWork,
} from "./RestartBackgroundNote.ts";
import { hasConfirmedProviderStart } from "./QueuedRunOrder.ts";

export const CONTINUE_PROMPT =
  "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.";

export function logRestartRetryDecision(
  threadId: ThreadId,
  sourceRunId: RunId,
  reason: string,
  cause?: unknown,
) {
  const log = reason === "restart-limit" ? Effect.logWarning : Effect.logInfo;
  return log("orchestration-v2.restart-retry.decision", {
    threadId,
    sourceRunId,
    reason,
    ...(cause === undefined ? {} : { cause }),
  });
}

const MAX_CONTINUATION_CHAIN = 3;
// Automatic resumes this close together point at a run that crashes the server.
const RESTART_LOOP_WINDOW_MS = 5 * 60 * 1_000;

/** True while a person asked this restart to resume running threads, overriding the setting. */
export class RestartResumeRequest extends Context.Reference<Effect.Effect<boolean>>(
  "t3/orchestration-v2/RestartResumeRequest",
  { defaultValue: () => Effect.succeed(false) },
) {}

/** Prepares the workspace of a run started again after a restart; the server wires ThreadLaunchService here. */
export class RestartRunPreparation extends Context.Reference<
  (input: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
  }) => Effect.Effect<void>
>("t3/orchestration-v2/RestartRunPreparation", {
  defaultValue: () => (input) =>
    Effect.logError("orchestration-v2.restart-retry.preparation-unavailable", input),
}) {}

/** `settings` is null when unreadable; a requested resume needs none. */
export function continuesAfterRestart(
  resumeRequested: boolean,
  settings: Parameters<typeof resolveProjectSettings>[0] | null,
  projectId: Parameters<typeof resolveProjectSettings>[1],
): boolean {
  return (
    resumeRequested ||
    (settings !== null &&
      resolveProjectSettings(settings, projectId).settings.continueThreadsAfterServerUpdate)
  );
}

/**
 * A question the restart keeps answerable: recovery turns it into one the person answers by
 * message, and that answer continues the thread. Other requests expire, and the resumed agent
 * asks again.
 */
export function answerableAfterRestart(
  request: OrchestrationV2RuntimeRequest,
  thread: Parameters<typeof isProviderNativeSubagentThread>[0],
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): boolean {
  return (
    request.status === "pending" &&
    request.kind === "user_input" &&
    request.responseCapability.type === "live" &&
    !isProviderNativeSubagentThread(thread) &&
    turnItems.some(
      (item) =>
        item.type === "user_input_request" &&
        item.requestId === request.id &&
        item.nodeId === request.nodeId &&
        item.questions.length > 0 &&
        item.questions.every((question) => question.question.trim().length > 0),
    )
  );
}

export function restartContinuationBlocked(
  projection: Pick<
    ProjectionRuntimeRecoveryState,
    "thread" | "runtimeRequests" | "providerTurns" | "turnItems"
  >,
  source: OrchestrationV2Run,
  now: DateTime.Utc,
  allowTerminalTurn: boolean,
): boolean {
  const { thread } = projection;
  if (restartLeavesThreadAsIs(thread, now)) return true;
  const turn = latestProviderTurnForAttempt(projection.providerTurns, source.activeAttemptId);
  if (
    !allowTerminalTurn &&
    turn !== undefined &&
    (turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted")
  )
    return true;
  return projection.runtimeRequests.some((request) =>
    answerableAfterRestart(request, thread, projection.turnItems),
  );
}

/** A Stop from the user, or from the parent that delegated the task, that a restart cut short. */
export const restartStopRequested = Effect.fn("RestartContinuation.restartStopRequested")(
  function* <E>(
    getThreadRecords: <K extends ProjectionRecordField>(
      threadId: ThreadId,
      fields: ReadonlyArray<K>,
      filter: ProjectionRecordFilter,
    ) => Effect.Effect<ProjectionRecords<K>, E>,
    thread: Pick<ProjectionRuntimeRecoveryState["thread"], "id" | "lineage" | "forkedFrom">,
    source: Pick<OrchestrationV2Run, "id" | "delegatedTaskId">,
  ) {
    const { turnItems } = yield* getThreadRecords(thread.id, ["turnItems"], {
      turnItemRunIds: [source.id],
      turnItemTypes: ["run_interrupt_request"],
    });
    if (turnItems.some((item) => item.runId === source.id && item.type === "run_interrupt_request"))
      return true;
    const { lineage, forkedFrom } = thread;
    const taskId =
      source.delegatedTaskId ?? (forkedFrom?.type === "node" ? forkedFrom.nodeId : undefined);
    if (
      lineage.relationshipToParent !== "subagent" ||
      lineage.parentThreadId === null ||
      taskId === undefined
    )
      return false;
    const task = (yield* getThreadRecords(lineage.parentThreadId, ["subagents"], {
      subagentIds: [taskId],
    })).subagents.find((candidate) => candidate.id === taskId);
    // A settled task no longer owns later work in its thread.
    if (
      task === undefined ||
      task.runId === null ||
      task.result !== null ||
      !isOrchestrationV2WorkActive(task.status)
    )
      return false;
    return (
      (yield* getThreadRecords(lineage.parentThreadId, ["turnItems"], {
        turnItemTypes: ["run_interrupt_request"],
        turnItemRunIds: [task.runId],
      })).turnItems.length > 0
    );
  },
);

/** App-owned delegations continue in their own threads and report back. */
function hasOpenAwaitedWork(
  projection: Pick<ProjectionRuntimeRecoveryState, "runs" | "turnItems">,
  providerThread: ProjectionRuntimeRecoveryState["providerThreads"][number],
): boolean {
  const openItem = projection.turnItems.some((item) => {
    if (item.status !== "pending" && item.status !== "running" && item.status !== "waiting")
      return false;
    if (
      item.type === "subagent" &&
      item.origin === "app_owned" &&
      (item.childThreadId !== null || item.remoteChild !== undefined)
    )
      return false;
    const work = cancelledTurnItemWork(item);
    return (
      work !== undefined &&
      isAwaitedWork(work) &&
      awaitingProviderThreadId(item, projection.runs) === providerThread.id
    );
  });
  return (
    openItem ||
    (providerThread.ownerNodeId === null &&
      (providerThread.pendingBackgroundTasks ?? []).some((task) =>
        isAwaitedWork(cancelledRosterTaskWork(task)),
      ))
  );
}

type ResumeProjection = Pick<
  ProjectionRuntimeRecoveryState,
  | "thread"
  | "runs"
  | "attempts"
  | "providerThreads"
  | "providerSessions"
  | "providerTurns"
  | "runtimeRequests"
  | "turnItems"
>;

/**
 * The latest run a restart cut before its provider accepted the active attempt's prompt.
 * After recovery rewinds unaccepted runs, a start time can still belong to an earlier attempt.
 * Restart continuations keep their own path; the usage-limit worker resends a cut resume itself.
 */
export function restartRerunRun(
  projection: Pick<
    ResumeProjection,
    "thread" | "runs" | "attempts" | "providerThreads" | "providerTurns"
  >,
): OrchestrationV2Run | undefined {
  const run = projection.runs.reduce<OrchestrationV2Run | undefined>(
    (latest, candidate) =>
      (candidate.status === "preparing" ||
        candidate.status === "starting" ||
        candidate.status === "running") &&
      candidate.restartContinuationOfRunId === undefined &&
      (!latest || runRanAfter(candidate, latest))
        ? candidate
        : latest,
    undefined,
  );
  if (
    run === undefined ||
    run.usageLimitContinuationOfRunId !== undefined ||
    !promptNeverDelivered(run, projection.providerTurns) ||
    projection.thread.providerInstanceId !== run.providerInstanceId
  )
    return;
  if (hasConfirmedProviderStart([run])) {
    const active = projection.attempts.find((attempt) => attempt.id === run.activeAttemptId);
    // Ended turns can be absent from this projection. Only a pending attempt proves it hasn't sent.
    if (
      run.status === "running" ||
      active?.status !== "pending" ||
      active.startedAt !== null ||
      active.providerTurnId !== null
    )
      return;
  }
  const providerThread = projection.providerThreads.find(
    (thread) => thread.id === run.providerThreadId,
  );
  if (
    providerThread === undefined ||
    providerThread.appThreadId !== projection.thread.id ||
    providerThread.ownerNodeId !== null
  )
    return;
  return run;
}

/** The cut run a restart starts again now; its provider's session and native thread do not matter. */
export function restartRetryRun(
  projection: ResumeProjection,
  now: DateTime.Utc,
): OrchestrationV2Run | undefined {
  const run = restartRerunRun(projection);
  return run === undefined || restartContinuationBlocked(projection, run, now, false)
    ? undefined
    : run;
}

/**
 * The run to resume after a restart: started again, or continued where its turn was cut. A run
 * still waiting for memory started nothing, so it waits on in its place instead.
 */
export function restartResumeRun(
  projection: ResumeProjection,
  now: DateTime.Utc,
): OrchestrationV2Run | undefined {
  if (projection.runs.some(orchestrationV2RunAwaitsMemory)) return;
  return restartRetryRun(projection, now) ?? restartContinuationRun(projection, now);
}

/** Settled runs require a live session so stale crash records cannot wake them. */
export function restartContinuationRun(
  projection: ResumeProjection,
  now: DateTime.Utc,
): OrchestrationV2Run | undefined {
  const run = projection.runs.reduce<OrchestrationV2Run | undefined>(
    (latest, candidate) =>
      candidate.status !== "queued" &&
      !neverStarted(candidate) &&
      (!latest || runRanAfter(candidate, latest))
        ? candidate
        : latest,
    undefined,
  );
  if (!run) return;
  const preparedContinuation =
    run.status === "starting" && run.restartContinuationOfRunId !== undefined;
  const settled = isSettledRun(run);
  if (run.status !== "running" && !preparedContinuation && !settled) return;
  if (restartContinuationBlocked(projection, run, now, settled)) return;
  const liveTurnRequired = !preparedContinuation && !settled;
  if (projection.thread.providerInstanceId !== run.providerInstanceId) return;
  const providerThread = projection.providerThreads.find(
    (thread) => thread.id === run.providerThreadId,
  );
  if (
    !providerThread ||
    providerThread.appThreadId !== projection.thread.id ||
    providerThread.ownerNodeId !== null ||
    providerThread.providerInstanceId !== run.providerInstanceId ||
    providerThread.nativeThreadRef?.nativeId == null ||
    providerThread.nativeThreadRef.strength !== "strong" ||
    providerThread.nativeThreadRef.driver !== providerThread.driver ||
    (liveTurnRequired && providerThread.status !== "active") ||
    providerThread.status === "closed" ||
    providerThread.status === "archived"
  )
    return;
  const session = projection.providerSessions.find(
    (candidate) => candidate.id === providerThread.providerSessionId,
  );
  // Adapters remain ready during turns; only stopped or failed sessions rule out liveness.
  if (
    session === undefined ||
    session.providerInstanceId !== run.providerInstanceId ||
    session.driver !== providerThread.driver ||
    (!preparedContinuation && (session.status === "stopped" || session.status === "error"))
  )
    return;
  // Work its provider process lost is already on the run, and nothing later continued it.
  if (settled)
    return hasOpenAwaitedWork(projection, providerThread) ||
      (run.restartCancelledBackgroundWork ?? []).some(isAwaitedWork)
      ? run
      : undefined;
  if (
    liveTurnRequired &&
    !projection.providerTurns.some(
      (turn) =>
        turn.providerThreadId === providerThread.id &&
        turn.runAttemptId === run.activeAttemptId &&
        turn.status === "running",
    )
  )
    return;
  return run;
}

export const continueRestartedRun = Effect.fn("RestartContinuation.continueRestartedRun")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly sourceRunId: RunId;
    readonly processLossCount?: number;
    readonly cause?: BackgroundWorkLossCause;
    readonly deferRestartHoldRelease?: boolean;
  }) {
    const settings = yield* ServerSettings.ServerSettingsService;
    const enabled = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const resumeRequested = yield* yield* RestartResumeRequest;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const messageId = MessageId.make(`message:restart-continuation:${input.sourceRunId}`);
    const projection = yield* threads.getThreadRecords(
      input.threadId,
      ["messages", "runs", "providerTurns", "attempts", "runtimeRequests", "turnItems"],
      { messageIds: [messageId], turnItemTypes: ["user_input_request"] },
    );
    const source = projection.runs.find((run) => run.id === input.sourceRunId);
    if (!source) return;
    // The provider never saw this run's message, so the run starts again instead of continuing.
    const retry =
      source.status === "cancelled" &&
      source.restartContinuationOfRunId === undefined &&
      promptNeverDelivered(source, projection.providerTurns);
    const decision = (reason: string, cause?: unknown) =>
      retry ? logRestartRetryDecision(input.threadId, source.id, reason, cause) : Effect.void;
    if (projection.messages.some((message) => message.id === messageId))
      return yield* decision("already-continued");
    const routingRetry =
      enabled?.retryThreadsAfterNetworkErrors === true &&
      source.status === "failed" &&
      isCodexWorkspaceRoutingFailure(
        latestRootProviderFailure(
          source,
          (yield* threads.getThreadRecords(input.threadId, ["turnItems"], {
            turnItemRunIds: [source.id],
            turnItemTypes: ["error"],
          })).turnItems,
        ),
      );
    if (
      !routingRetry &&
      !continuesAfterRestart(resumeRequested, enabled, projection.thread.projectId)
    )
      return yield* decision("disabled");
    if (
      !(
        isRestartContinuationSource(source, projection.providerTurns) ||
        continuationFailedBeforePrompt(source, projection.providerTurns) ||
        routingRetry
      ) ||
      restartContinuationBlocked(
        projection,
        source,
        yield* DateTime.now,
        routingRetry || isRestartNoteSource(source, projection.providerTurns),
      )
    )
      return yield* decision(
        projection.thread.settledOverride === "settled" ? "settled" : "ineligible",
      );
    if (supersededRun(source, projection.runs)) return yield* decision("superseded");
    if (projection.thread.providerInstanceId !== source.providerInstanceId)
      return yield* decision("provider-changed");
    // A turn that keeps crashing the server would otherwise restart it forever.
    let chainLength = 0;
    const loopWindowStart =
      DateTime.toEpochMillis(source.completedAt ?? source.requestedAt) - RESTART_LOOP_WINDOW_MS;
    for (
      let run: OrchestrationV2Run | undefined = retry ? undefined : source;
      run?.restartContinuationOfRunId !== undefined && chainLength < MAX_CONTINUATION_CHAIN;
      run = projection.runs.find((candidate) => candidate.id === run?.restartContinuationOfRunId)
    ) {
      if (DateTime.toEpochMillis(run.requestedAt) < loopWindowStart) break;
      chainLength += 1;
    }
    if (
      input.processLossCount === undefined
        ? chainLength >= MAX_CONTINUATION_CHAIN
        : input.processLossCount > MAX_CONTINUATION_CHAIN
    ) {
      if (retry) return yield* decision("restart-limit");
      yield* Effect.logWarning("Not continuing a run restarted too many times in a row", {
        threadId: input.threadId,
        sourceRunId: input.sourceRunId,
      });
      return;
    }
    const sourceRecords = yield* threads.getThreadRecords(
      input.threadId,
      ["messages", "turnItems"],
      {
        messageIds: [source.userMessageId],
        turnItemRunIds: [source.id],
        turnItemTypes: ["run_interrupt_request", "system_notice", ...executionTurnItemTypes],
      },
    );
    if (
      sourceRecords.turnItems.some(
        (item) => item.runId === source.id && item.type === "run_interrupt_request",
      )
    )
      return yield* decision("stopped");
    // A parent's Stop reaches its open delegated tasks through an effect a restart can cut short.
    const { lineage, forkedFrom } = projection.thread;
    const taskId =
      source.delegatedTaskId ?? (forkedFrom?.type === "node" ? forkedFrom.nodeId : undefined);
    if (
      lineage.relationshipToParent === "subagent" &&
      lineage.parentThreadId !== null &&
      taskId !== undefined
    ) {
      const task = (yield* threads.getThreadRecords(lineage.parentThreadId, ["subagents"], {
        subagentIds: [taskId],
      })).subagents.find((candidate) => candidate.id === taskId);
      // A settled task no longer owns later work in its thread.
      const parentRunId =
        task !== undefined && task.result === null && isOrchestrationV2WorkActive(task.status)
          ? task.runId
          : null;
      if (
        parentRunId !== null &&
        (yield* threads.getThreadRecords(lineage.parentThreadId, ["turnItems"], {
          turnItemTypes: ["run_interrupt_request"],
          turnItemRunIds: [parentRunId],
        })).turnItems.length > 0
      )
        return yield* decision("parent-stopped");
    }
    if (retry) {
      const retries = restartRetryNotices(source.id, sourceRecords.turnItems);
      if (
        retries.filter(({ at }) => DateTime.toEpochMillis(at) >= loopWindowStart).length >=
        MAX_CONTINUATION_CHAIN
      ) {
        return yield* decision("restart-limit");
      }
      const target = {
        commandId: CommandId.make(`command:restart-retry:${source.id}:${retries.length + 1}`),
        threadId: input.threadId,
        runId: source.id,
      };
      // A retry that puts the run back to preparing its workspace also queues that preparation.
      // With automatic: true, Orchestrator marks the run awaiting memory admission without
      // starting a turn or workspace preparation; MemoryAdmissionQueue and dispatchRunMemoryAdmit
      // then hold admission while UpdateDrain is active without blocking an EffectWorker fiber.
      yield* threads
        .dispatch({
          type: "prepared-run.retry",
          automatic: true,
          ...target,
        })
        .pipe(
          Effect.tap(() => decision("queued")),
          Effect.catchTags({
            ThreadManagementProviderInstanceDisabledError: (error) =>
              decision("instance-disabled", error.instanceId),
            OrchestratorDispatchError: (error) => decision("refused", error.cause),
            OrchestratorResumeRefusedError: (error) => decision("refused", error.detail),
            OrchestratorContinuationSnoozedError: () => decision("snoozed"),
            OrchestratorRuntimeModeAboveCeilingError: () => decision("above-ceiling"),
            OrchestratorCommandPreviouslyRejectedError: () => decision("previously-rejected"),
          }),
        );
      return;
    }
    const sourceMessage = sourceRecords.messages.find(
      (message) => message.id === source.userMessageId,
    );
    const note = restartContinuationNote(
      source,
      projection.runs,
      projection.providerTurns,
      projection.attempts,
      toldBackgroundWork(projection),
    );
    // A run started again tells its agent its own lost work; a settled run is woken only for
    // what is still untold, and only for awaited work when that work is what woke it.
    if (
      note.settled &&
      (note.work.length === 0 ||
        (isRestartNoteSource(source, projection.providerTurns) && !note.work.some(isAwaitedWork)))
    )
      return;
    // A cut compaction resumes by compacting again, and a finished one still owes the note of
    // the work it lost; only a person signs a provider out.
    const compaction = sourceMessage !== undefined && isCompactionCommandMessage(sourceMessage);
    const recompact = compaction && !note.settled;
    if (sourceMessage !== undefined && isNativeMaintenanceCommand(sourceMessage) && !compaction)
      return;
    const noteText =
      note.work.length === 0
        ? undefined
        : restartCancelledBackgroundWorkNote(note.work, input.cause);
    const cutCalls = note.settled
      ? []
      : restartCutCalls(source, sourceRecords.turnItems, note.work);
    const receipts =
      recompact || note.settled
        ? undefined
        : restartAwaitedTaskResultsNote(
            note.runIds.length === 1
              ? sourceRecords.turnItems
              : (yield* threads.getThreadRecords(input.threadId, ["turnItems"], {
                  turnItemTypes: ["system_notice"],
                  turnItemRunIds: note.runIds,
                })).turnItems,
            note.runIds,
          );
    const tasksText =
      recompact || note.settled
        ? undefined
        : restartDelegatedTasksNote(
            (yield* threads.getThreadRecords(input.threadId, ["subagents"], {
              subagentRunIds: note.runIds,
            })).subagents.filter((task) => task.origin === "app_owned"),
          );
    const text = recompact
      ? IDLE_COMPACTION_TEXT
      : note.settled
        ? (noteText ?? CONTINUE_PROMPT)
        : [
            noteText,
            cutCalls.length === 0 ? undefined : restartCutCallsNote(cutCalls),
            receipts,
            tasksText,
            CONTINUE_PROMPT,
          ]
            .filter((part) => part !== undefined)
            .join("\n\n");
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:restart-continuation:${input.sourceRunId}`),
        threadId: input.threadId,
        messageId,
        text,
        notification: {
          source: { kind: "system" },
          outcome: "updated",
          summary: routingRetry
            ? "CodeShip retried Codex workspace routing"
            : input.cause === "provider_exit"
              ? "The agent runtime exited and stopped background work"
              : note.settled
                ? "Background work stopped before it finished"
                : "T3.CodeShip restarted and resumed this turn",
          detail: text,
        },
        attachments: [],
        modelSelection: source.modelSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
        restartContinuationOfRunId: input.sourceRunId,
      })
      .pipe(
        // Disabled instances, and threads above a policy ceiling, cannot resume; still run success
        // cleanup so delegated children recover without futile retries.
        Effect.catchTags({
          ThreadManagementProviderInstanceDisabledError: (error) =>
            Effect.logInfo("orchestration-v2.restart-continuation.instance-disabled", {
              threadId: input.threadId,
              sourceRunId: input.sourceRunId,
              projectId: error.projectId,
              instanceId: error.instanceId,
            }),
          OrchestratorRuntimeModeAboveCeilingError: () =>
            Effect.logInfo("orchestration-v2.restart-continuation.above-ceiling", {
              threadId: input.threadId,
              sourceRunId: input.sourceRunId,
            }),
        }),
      );
  },
  // Declined child continuations still owe parent results, and any holds placed behind a
  // pending continuation must re-evaluate once it stands down without creating a run.
  (effect, input) =>
    effect.pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          yield* threads.recoverDelegatedTask(input.threadId, {
            sourceRunId: input.sourceRunId,
            ...(input.deferRestartHoldRelease === true ? { deferRestartHoldRelease: true } : {}),
          });
        }),
      ),
    ),
);
