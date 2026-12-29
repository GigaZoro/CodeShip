import type { NodeId, RunId } from "@t3tools/contracts/baseSchemas";
import {
  isDeliveredProviderTurn,
  isOrchestrationV2WorkActive,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RestartCancelledBackgroundWork,
  type OrchestrationV2Run,
  type OrchestrationV2RunAbort,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  isExecutionTurnItemType,
  waitsOnAnotherThread,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { subagentHoldsCompletion } from "@t3tools/provider-core/server/subagentProjection";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import { latestRootProviderFailure, runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { derive } from "@t3tools/provider-core/server/IdAllocator";

type Work = OrchestrationV2RestartCancelledBackgroundWork;
type Attempt = Pick<OrchestrationV2RunAttempt, "id" | "runId" | "backgroundWorkNote">;

const MAX_LABEL_LENGTH = 160;

function compactLabel(value: unknown, maxLength = MAX_LABEL_LENGTH): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replaceAll(/\s+/g, " ").trim();
  if (text.length === 0) return undefined;
  if (text.length <= maxLength) return text;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = text.charCodeAt(maxLength - 2);
  const end = last >= 0xd800 && last <= 0xdbff ? maxLength - 2 : maxLength - 1;
  return `${text.slice(0, end)}…`;
}

/** A bounded label that keeps its id suffix whole whenever it fits. */
function labelWithId(name: unknown, fallback: string, suffix: string): string {
  const budget = MAX_LABEL_LENGTH - suffix.length;
  if (budget < 2) return compactLabel(`${fallback}${suffix}`) ?? fallback;
  return `${compactLabel(name, budget) ?? compactLabel(fallback, budget)}${suffix}`;
}

/**
 * resumeId overrides the item id for native resume, such as Codex's child provider-thread id.
 * A wait on another thread loses nothing in a restart: that thread resumes on its own, as does a
 * turn cut while waiting.
 */
export function cancelledTurnItemWork(
  item: OrchestrationV2TurnItem,
  resumeId?: string,
): Work | undefined {
  if (waitsOnAnotherThread(item)) return undefined;
  switch (item.type) {
    case "subagent": {
      const nativeId =
        item.origin === "provider_native" ? (resumeId ?? item.nativeItemRef?.nativeId) : undefined;
      return {
        kind: "subagent",
        label: labelWithId(
          compactLabel(item.title) === undefined ? item.prompt : item.title,
          "subagent",
          nativeId == null
            ? ""
            : item.nativeItemRef?.driver === "claudeAgent"
              ? ` (id ${nativeId}; resume it with SendMessage to '${nativeId}')`
              : ` (id ${nativeId})`,
        ),
        id: item.id,
      };
    }
    case "command_execution":
      return {
        kind: item.monitor === true ? "monitor" : "shell",
        label: compactLabel(item.input) ?? compactLabel(item.title) ?? "background command",
        id: item.id,
        ...(item.completionWake === "always" ? { awaited: true as const } : {}),
      };
    case "dynamic_tool": {
      const monitor =
        item.input !== null &&
        typeof item.input === "object" &&
        Reflect.get(item.input, "persistent") === true;
      return {
        kind: monitor ? "monitor" : "task",
        label: compactLabel(item.title) ?? compactLabel(item.toolName) ?? "background tool",
        id: item.id,
      };
    }
    default:
      return undefined;
  }
}

/**
 * A call a running turn waits on: a restart cuts it, and the calls queued behind it never start.
 * Monitors only watch, so a turn does not wait for them to end.
 */
export function turnCallWork(item: OrchestrationV2TurnItem): Work | undefined {
  const named = (label: string | undefined, fallback: string): Work => ({
    kind: "task",
    label: compactLabel(item.title) ?? label ?? fallback,
    id: item.id,
  });
  switch (item.type) {
    case "file_change":
      return named(compactLabel(item.fileName), "file change");
    case "file_search":
      return named(compactLabel(item.pattern), "file search");
    case "web_search":
      return named(compactLabel(item.patterns?.join(", ")), "web search");
    case "compaction":
      return named(undefined, "compaction");
    default: {
      const work = cancelledTurnItemWork(item);
      return work?.kind === "monitor" ? undefined : work;
    }
  }
}

/** Returns the awaiting provider thread; native subagents can run on children while their launching turn awaits them. */
export function awaitingProviderThreadId(
  item: OrchestrationV2TurnItem,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "providerThreadId">>,
): OrchestrationV2Run["providerThreadId"] | undefined {
  const runProviderThreadId = runs.find((run) => run.id === item.runId)?.providerThreadId;
  return item.type === "subagent" && item.origin === "provider_native"
    ? (runProviderThreadId ?? item.providerThreadId)
    : (item.providerThreadId ?? runProviderThreadId);
}

function restartWorkKind(task: OrchestrationV2PendingBackgroundTask): Work["kind"] {
  switch (task.kind) {
    case "command":
      return "shell";
    case "subagent":
      return "subagent";
    case "monitor":
      return "monitor";
    case "background_task":
      return "task";
    default:
      task satisfies never;
      return "task";
  }
}

export function cancelledRosterTaskWork(task: OrchestrationV2PendingBackgroundTask): Work {
  if (task.parentTaskId !== undefined) {
    return {
      kind: "subagent",
      label: labelWithId(task.description, "background task", ` (subagent ${task.parentTaskId})`),
      id: task.parentTaskId,
    };
  }
  const kind = restartWorkKind(task);
  const description = compactLabel(task.description);
  return {
    kind,
    label:
      compactLabel(
        description === undefined ? task.taskId : `${description} (id ${task.taskId})`,
      ) ?? "background task",
    id: task.taskId,
    ...(task.awaited === true ? { awaited: true as const } : {}),
    ...(task.nativeItemId === undefined ? {} : { nativeItemId: task.nativeItemId }),
  };
}

/**
 * Tells the work a set of runs started, by the turn items of those runs: the item itself, the
 * tool call behind a background task, or the subagent that owns one. A rollback of those runs
 * leaves the conversation without that work, so it must not be told about it.
 */
export function workStartedBy(
  turnItems: ReadonlyArray<{ readonly id: string; readonly nativeId: string | null }>,
): (work: Pick<Work, "id" | "nativeItemId">) => boolean {
  const started = new Set<string>();
  for (const item of turnItems) {
    started.add(item.id);
    if (item.nativeId !== null) started.add(item.nativeId);
  }
  return (work) =>
    (work.id !== undefined && started.has(work.id)) ||
    (work.nativeItemId !== undefined && started.has(work.nativeItemId));
}

const MAX_NOTE_ENTRIES = 10;

/** Why background work stopped: a T3 server restart, or the provider process exiting under a live server. */
export type BackgroundWorkLossCause = "server_restart" | "provider_exit";

export function restartAwaitedTaskResultsNote(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  runIds: ReadonlyArray<RunId>,
): string | undefined {
  const receipts = items.flatMap((item) =>
    item.type === "system_notice" &&
    item.awaitedTaskId !== undefined &&
    item.runId !== null &&
    runIds.includes(item.runId)
      ? [item.message]
      : [],
  );
  if (receipts.length === 0) return undefined;
  return [
    "These awaited tasks already reported before the restart:",
    ...receipts.slice(0, MAX_NOTE_ENTRIES),
    ...(receipts.length > MAX_NOTE_ENTRIES
      ? [`See the thread for ${receipts.length - MAX_NOTE_ENTRIES} more results.`]
      : []),
  ].join("\n");
}

/** Names one entry of a run's lost work, in that run's record and in a prompt's record of it. */
const workKey = (entry: Work) =>
  entry.id === undefined ? `label:${entry.kind}:${entry.label}` : `id:${entry.id}`;

const workLine = (entry: Work) => `- ${entry.kind}: ${entry.label}`;

function workList(work: ReadonlyArray<Work>): ReadonlyArray<string> {
  const omitted = work.length - MAX_NOTE_ENTRIES;
  return [
    ...work.slice(0, MAX_NOTE_ENTRIES).map(workLine),
    ...(omitted > 0 ? [`- and ${omitted} more`] : []),
  ];
}

/** Bounds entries and labels to protect the context budget. */
export function restartCancelledBackgroundWorkNote(
  work: ReadonlyArray<Work>,
  cause?: BackgroundWorkLossCause,
): string {
  return [
    `Note: this background work was cancelled before it finished, because ${cause === "provider_exit" ? "the agent runtime process exited" : cause === "server_restart" ? "the T3 server restarted" : "the T3 server restarted or the agent process running it ended"}. It will not report back on its own, so resume or restart what you still need and wait for its result:`,
    ...workList(work),
  ].join("\n");
}

/** Names the calls a restart cut in a turn, and the ones queued behind them that never started. */
export function restartCutCallsNote(calls: ReadonlyArray<Work>): string {
  return [
    "Note: the restart stopped these tool calls of your last turn before they reported a result. Some may have run in part and some may never have started, so check each one before you run it again:",
    ...workList(calls),
  ].join("\n");
}

/**
 * The calls a restart cut in a run it stopped. It cancels them with the run, so they share the
 * run's end time. Work the run's own note already names is left out.
 */
export function restartCutCalls(
  run: Pick<OrchestrationV2Run, "id" | "status" | "completedAt">,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  named: ReadonlyArray<Work>,
): ReadonlyArray<Work> {
  if (run.status !== "cancelled" || run.completedAt === null) return [];
  const stoppedAt = DateTime.toEpochMillis(run.completedAt);
  // The note names background work by its turn item or by the provider's id for it.
  const namedIds = new Set(
    named.flatMap((work) => [work.id, work.nativeItemId].filter((id) => id !== undefined)),
  );
  return items.flatMap((item) => {
    if (
      item.runId !== run.id ||
      item.status !== "cancelled" ||
      item.completedAt === null ||
      DateTime.toEpochMillis(item.completedAt) !== stoppedAt ||
      namedIds.has(item.id) ||
      (item.nativeItemRef?.nativeId != null && namedIds.has(item.nativeItemRef.nativeId)) ||
      !isExecutionTurnItemType(item.type)
    )
      return [];
    const work = turnCallWork(item);
    return work === undefined ? [] : [work];
  });
}

/**
 * What ended background work without a report: its server, its agent process, that process's
 * session, or a Stop, loop-guard abort, turn restart, or rollback that closed the process.
 */
export type BackgroundWorkStop =
  | "server-restarted"
  | "server-shut-down"
  | "process-ended"
  | "session-idle"
  | "session-failed"
  | "session-closed"
  | "stopped"
  | "loop-guard"
  | "turn-restarted"
  | "rolled-back";

const BACKGROUND_WORK_STOP_TEXT: Record<
  BackgroundWorkStop,
  { readonly title: string; readonly lead: string }
> = {
  "server-restarted": { title: "Server restarted", lead: "The server restarted" },
  "server-shut-down": { title: "Server shut down", lead: "The server shut down" },
  "process-ended": { title: "Agent process ended", lead: "The agent process ended" },
  "session-idle": {
    title: "Agent session closed",
    lead: "The agent's session was closed after too long without activity",
  },
  "session-failed": { title: "Agent session failed", lead: "The agent's session failed" },
  "session-closed": { title: "Agent session closed", lead: "The agent's session was closed" },
  stopped: { title: "Chat stopped", lead: "Stopping the chat ended the agent process" },
  "loop-guard": {
    title: "Stopped by loop guard",
    lead: "CodeShip's loop guard ended the agent process",
  },
  "turn-restarted": {
    title: "Turn restarted",
    lead: "Restarting the turn ended the agent process",
  },
  "rolled-back": {
    title: "Conversation rewound",
    lead: "Rewinding the conversation ended the agent process",
  },
};

type LoopGuardAbortCause = Extract<
  OrchestrationV2RunAbort["cause"],
  { readonly kind: "loop_guard" }
>;

function formatLoopGuardReason(cause: LoopGuardAbortCause): string {
  switch (cause.code) {
    case "tool_call_cap_exceeded":
      return `tool-call cap exceeded (${cause.observedCount} of ${cause.limit} tool calls, role: ${cause.role})`;
    case "turn_cap_exceeded":
      return `turn cap exceeded (${cause.observedCount} of ${cause.limit} turns, role: ${cause.role})`;
    case "thrash_circuit_breaker":
      return `thrash circuit breaker (${cause.observedCount} of ${cause.limit} matching tool failures without progress, role: ${cause.role})`;
    default:
      cause.code satisfies never;
      return `loop guard (${cause.observedCount} of ${cause.limit}, role: ${cause.role})`;
  }
}

function formatLoopGuardAction(
  abort: Pick<OrchestrationV2RunAbort, "resumeBlocked">,
  code: LoopGuardAbortCause["code"],
): string {
  if (abort.resumeBlocked === true) {
    return "The automatic resume budget is exhausted after repeated loop-guard stops. Do not retry the same loop; summarize your progress and blockers clearly for the user or parent instead of continuing automatically.";
  }
  switch (code) {
    case "tool_call_cap_exceeded":
    case "turn_cap_exceeded":
      return "Continue with the work and do not wait for the user.";
    case "thrash_circuit_breaker":
      return "Change your approach for the repeated failure, continue with the work, and do not wait for the user.";
    default:
      code satisfies never;
      return "Continue with the work and do not wait for the user.";
  }
}

function formatLoopGuardInFlight(
  abort: Pick<OrchestrationV2RunAbort, "inFlightAtAbort" | "inFlightCalls">,
): string {
  const count = abort.inFlightAtAbort;
  if (count === 0) {
    return "No tool calls were in flight at the stop.";
  }
  const examples = (abort.inFlightCalls ?? []).slice(0, count);
  const exampleText = examples.map((call) => `${call.tool}:${call.input}`).join(", ");
  const callSummary =
    examples.length === 0
      ? ""
      : examples.length < count
        ? ` (including ${exampleText})`
        : ` (${exampleText})`;
  return `${count} ${count === 1 ? "call was" : "calls were"} in flight at the stop${callSummary}; verify whether any state-changing action took effect before repeating it.`;
}

/**
 * Server note for the first turn after a loop-guard stop, built strictly from the typed
 * `OrchestrationV2RunAbort`. Provider faults return `undefined` so only loop-guard stops
 * tell the agent that CodeShip's guard, not the user, interrupted the previous run.
 */
export function runAbortNextTurnNote(abort: OrchestrationV2RunAbort): string | undefined {
  switch (abort.cause.kind) {
    case "loop_guard":
      return [
        "Note: CodeShip's loop guard stopped your previous run; the user did not stop it (even if your transcript shows a user interruption).",
        `Reason: ${formatLoopGuardReason(abort.cause)}.`,
        formatLoopGuardInFlight(abort),
        formatLoopGuardAction(abort, abort.cause.code),
      ].join(" ");
    case "provider_fault": {
      const { code } = abort.cause;
      switch (code) {
        case "provider_error":
        case "transport_error":
        case "provider_interrupted":
        case "provider_stream_lost":
          return undefined;
        default:
          code satisfies never;
          return undefined;
      }
    }
    default:
      abort.cause satisfies never;
      return undefined;
  }
}

/**
 * Returns the previous substantive run's loop-guard abort when this turn is the first prompt
 * after it on the same conversation. Skips fresh-context runs, slash/compaction commands,
 * rolled-back runs, and failed/cancelled runs whose prompt was never delivered.
 */
export function pendingLoopGuardAbort(input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly providerTurns: ReadonlyArray<ProviderTurnState>;
  readonly compactionMessageIds: ReadonlySet<string> | (() => ReadonlySet<string>);
  readonly conversation?: ReadonlySet<OrchestrationV2ProviderThread["id"]>;
  readonly handoffSourceProviderThreadIds?: ReadonlySet<OrchestrationV2ProviderThread["id"]>;
  readonly run: Pick<
    OrchestrationV2Run,
    "id" | "ordinal" | "completedAt" | "userMessageId" | "providerThreadId" | "freshContext"
  >;
  readonly attempts: ReadonlyArray<
    Pick<OrchestrationV2RunAttempt, "id" | "runId" | "loopGuardNoteSkipped">
  >;
}): OrchestrationV2RunAbort | undefined {
  if (input.run.freshContext === true || input.run.providerThreadId === null) return undefined;
  const eligible = new Set<OrchestrationV2ProviderThread["id"]>(
    input.conversation ?? [input.run.providerThreadId],
  );
  if (input.handoffSourceProviderThreadIds !== undefined) {
    for (const id of input.handoffSourceProviderThreadIds) eligible.add(id);
  }
  const earlier = input.runs.filter(
    (candidate) =>
      candidate.id !== input.run.id &&
      candidate.providerThreadId !== null &&
      eligible.has(candidate.providerThreadId) &&
      candidate.status !== "queued" &&
      candidate.status !== "rolled_back" &&
      !neverStarted(candidate) &&
      runRanAfter(input.run, candidate),
  );
  if (!earlier.some((candidate) => candidate.abort?.cause.kind === "loop_guard")) {
    return undefined;
  }
  const compactionIds =
    typeof input.compactionMessageIds === "function"
      ? input.compactionMessageIds()
      : input.compactionMessageIds;
  if (compactionIds.has(input.run.userMessageId)) return undefined;
  const deliveredAttemptIds = new Set(
    input.providerTurns
      .filter((turn) => eligible.has(turn.providerThreadId) && isDeliveredProviderTurn(turn))
      .map((turn) => turn.runAttemptId),
  );
  const deliveredRunIds = new Set<RunId>();
  const skippedDeliveredRunIds = new Set<RunId>();
  const attemptsByRunId = new Map<
    RunId,
    Array<Pick<OrchestrationV2RunAttempt, "id" | "runId" | "loopGuardNoteSkipped">>
  >();
  for (const attempt of input.attempts) {
    const list = attemptsByRunId.get(attempt.runId) ?? [];
    list.push(attempt);
    attemptsByRunId.set(attempt.runId, list);
    if (deliveredAttemptIds.has(attempt.id)) {
      if (attempt.loopGuardNoteSkipped === true) {
        skippedDeliveredRunIds.add(attempt.runId);
      } else {
        deliveredRunIds.add(attempt.runId);
      }
    }
  }
  if (deliveredRunIds.has(input.run.id)) return undefined;
  const skippedNote = (candidate: OrchestrationV2Run) => {
    if (deliveredRunIds.has(candidate.id)) return false;
    if (skippedDeliveredRunIds.has(candidate.id)) return true;
    const attempts = attemptsByRunId.get(candidate.id);
    return (
      attempts !== undefined &&
      attempts.length > 0 &&
      attempts.every((attempt) => attempt.loopGuardNoteSkipped === true)
    );
  };
  const latest = earlier.reduce<OrchestrationV2Run | undefined>((best, candidate) => {
    const userStoppedAfterSkip =
      candidate.status === "interrupted" &&
      candidate.abort === undefined &&
      skippedDeliveredRunIds.has(candidate.id);
    const substantive =
      candidate.abort?.cause.kind === "loop_guard" ||
      (!compactionIds.has(candidate.userMessageId) &&
        (userStoppedAfterSkip ||
          (!skippedNote(candidate) &&
            (candidate.status === "completed" ||
              candidate.status === "waiting" ||
              deliveredRunIds.has(candidate.id)))));
    if (!substantive) return best;
    return best === undefined || runRanAfter(candidate, best) ? candidate : best;
  }, undefined);
  return latest?.abort?.cause.kind === "loop_guard" ? latest.abort : undefined;
}

/** A run whose turn ended and that only background work, if anything, still holds. */
export const isSettledRun = (run: Pick<OrchestrationV2Run, "status">): boolean =>
  run.status === "completed" || run.status === "waiting";

/**
 * One notice per loss. A run's first keeps the plain id, which scheduled recovery reads as when the
 * run stopped. A later one is named by where its work starts in the run's record, which only grows
 * on a run that can lose more, so it never replaces an earlier notice.
 */
export function backgroundWorkStoppedNoticeId(runId: RunId, recordedBefore = 0) {
  return derive.runSignalTurnItem({
    runId,
    signal:
      recordedBefore === 0
        ? "background-work-stopped"
        : `background-work-stopped-after-${recordedBefore}`,
  });
}

/**
 * The thread's own record of background work a run lost, since the server log rotates. It lists
 * the work the run's record does not hold yet, and is undefined when there is none. Its start is
 * when the work stopped.
 */
export function backgroundWorkStoppedNotice(input: {
  readonly run: Pick<
    OrchestrationV2Run,
    "id" | "threadId" | "rootNodeId" | "providerThreadId" | "restartCancelledBackgroundWork"
  >;
  readonly cause: BackgroundWorkStop;
  readonly work: ReadonlyArray<Work>;
  readonly stoppedAt: DateTime.Utc;
  readonly now: DateTime.Utc;
  readonly ordinal: number;
}): Extract<OrchestrationV2TurnItem, { readonly type: "system_notice" }> | undefined {
  const recorded = input.run.restartCancelledBackgroundWork ?? [];
  const added = mergeRestartCancelledBackgroundWork(recorded, input.work).slice(recorded.length);
  if (added.length === 0) return undefined;
  const { title, lead } = BACKGROUND_WORK_STOP_TEXT[input.cause];
  return {
    id: backgroundWorkStoppedNoticeId(input.run.id, recorded.length),
    threadId: input.run.threadId,
    runId: input.run.id,
    nodeId: input.run.rootNodeId,
    providerThreadId: input.run.providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed",
    title,
    startedAt: input.stoppedAt,
    completedAt: input.now,
    updatedAt: input.now,
    type: "system_notice",
    message: [
      `${lead} and stopped background work before it finished:`,
      ...workList(added),
      ...(added.some(isAwaitedWork) ? ["This chat was waiting on it."] : []),
    ].join("\n"),
  };
}

/**
 * What a run's process lost while the server kept running: the run's merged record of it, and the
 * thread notice that explains it, if the record did not hold all of it yet. EventSink places the
 * notice after the run's existing items.
 */
export function lostBackgroundWorkRecord(input: {
  readonly run: Pick<
    OrchestrationV2Run,
    "id" | "threadId" | "rootNodeId" | "providerThreadId" | "restartCancelledBackgroundWork"
  >;
  readonly cause: BackgroundWorkStop;
  readonly work: ReadonlyArray<Work>;
  readonly now: DateTime.Utc;
}) {
  return {
    restartCancelledBackgroundWork: mergeRestartCancelledBackgroundWork(
      input.run.restartCancelledBackgroundWork ?? [],
      input.work,
    ),
    notice: backgroundWorkStoppedNotice({
      run: input.run,
      cause: input.cause,
      work: input.work,
      stoppedAt: input.now,
      now: input.now,
      ordinal: 0,
    }),
  };
}

export const isStarting = (run: Pick<OrchestrationV2Run, "status">) =>
  run.status === "preparing" || run.status === "starting";

/**
 * The run that records work a provider thread loses now. A run started again has not rebuilt its
 * prompt, so the run before it takes the record and that prompt carries the note.
 */
export function lostWorkRecordRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerThreadId: NonNullable<OrchestrationV2Run["providerThreadId"]>,
): OrchestrationV2Run | undefined {
  return latestStartedRun(
    runs.filter((run) => !isStarting(run)),
    providerThreadId,
  );
}

/** The run's delegated tasks may include ones a Stop interrupted. */
export function cohortWasStopped(run: Pick<OrchestrationV2Run, "delegatedCompletion">): boolean {
  return (
    run.delegatedCompletion?.disposition === "stopped" ||
    run.delegatedCompletion?.reopenedAfterStop === true
  );
}

/**
 * Delegated tasks a Stop on this provider thread interrupted, until a turn requested after they
 * ended completes. A run's turn start reads tasks after its request, but can record startedAt
 * later. A fresh context starts a new provider thread, so it never inherits the note.
 */
export function pendingStoppedDelegatedTasks(input: {
  readonly providerThreadId: OrchestrationV2Run["providerThreadId"];
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>;
  readonly attempts: ReadonlyArray<Attempt>;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly compactionMessageIds: ReadonlySet<string>;
}): ReadonlyArray<OrchestrationV2Subagent> {
  const stoppedRunIds = new Set(
    input.runs
      .filter((run) => run.providerThreadId === input.providerThreadId && cohortWasStopped(run))
      .map((run) => run.id),
  );
  if (stoppedRunIds.size === 0) return [];
  const completedAttemptIds = new Set(
    input.providerTurns
      .filter((turn) => turn.status === "completed")
      .map((turn) => turn.runAttemptId),
  );
  const toldRunRequests = input.runs
    .filter(
      (run) =>
        run.providerThreadId === input.providerThreadId &&
        !input.compactionMessageIds.has(run.userMessageId) &&
        input.attempts.some(
          (attempt) => attempt.runId === run.id && completedAttemptIds.has(attempt.id),
        ),
    )
    .map((run) => DateTime.toEpochMillis(run.requestedAt));
  return input.subagents.filter(
    (task) =>
      task.origin === "app_owned" &&
      task.runId !== null &&
      stoppedRunIds.has(task.runId) &&
      task.status === "interrupted" &&
      task.cancelledRunId === undefined &&
      task.completionDelivery?.state === "disposed" &&
      task.completedAt !== null &&
      !toldRunRequests.some(
        (requestedAt) => requestedAt > DateTime.toEpochMillis(task.completedAt!),
      ),
  );
}

export function stoppedDelegatedTasksNote(tasks: ReadonlyArray<OrchestrationV2Subagent>): string {
  const omitted = tasks.length - MAX_NOTE_ENTRIES;
  return [
    "Note: Stop on this thread also stopped these delegated tasks before they finished. They will not report back on their own, so check them with task_status and start again what you still need:",
    ...tasks
      .slice(0, MAX_NOTE_ENTRIES)
      .map(
        (task) =>
          `- ${labelWithId(
            compactLabel(task.title) === undefined ? task.prompt : task.title,
            "delegated task",
            ` (task ${task.id})`,
          )}`,
      ),
    ...(omitted > 0 ? [`- and ${omitted} more`] : []),
  ].join("\n");
}

type ProviderTurnState = Pick<
  OrchestrationV2ProviderTurn,
  "runAttemptId" | "providerThreadId" | "status" | "promptDropped"
>;

export function isRestartNoteSource(
  source: Pick<OrchestrationV2Run, "status" | "activeAttemptId" | "restartCancelledBackgroundWork">,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
): boolean {
  return isNoteSource(source, (attemptId) =>
    providerTurns.some((turn) => turn.runAttemptId === attemptId && turn.status === "cancelled"),
  );
}

function isNoteSource(
  source: Pick<OrchestrationV2Run, "status" | "activeAttemptId" | "restartCancelledBackgroundWork">,
  attemptCancelled: (attemptId: OrchestrationV2Run["activeAttemptId"]) => boolean,
): boolean {
  return (
    // Failed and interrupted turns never continue; recovery-cancelled waiting runs still qualify.
    (source.status === "completed" ||
      source.status === "waiting" ||
      source.status === "cancelled") &&
    (source.restartCancelledBackgroundWork?.length ?? 0) > 0 &&
    !attemptCancelled(source.activeAttemptId)
  );
}

/**
 * Matches the Working-section hold: a shell or monitor wakes it only when the agent said it
 * waits on it. Most are dev servers and their watchdogs, so their note waits for the next
 * user message.
 */
export function isAwaitedWork(work: Pick<Work, "kind" | "awaited">): boolean {
  return work.awaited === true || (work.kind !== "shell" && work.kind !== "monitor");
}

export function runOutcome(
  run: Pick<OrchestrationV2Run, "status" | "restartCancelledBackgroundWork">,
): OrchestrationV2Run["status"] {
  return (run.status === "completed" || run.status === "cancelled") &&
    (run.restartCancelledBackgroundWork ?? []).some(isAwaitedWork)
    ? "interrupted"
    : run.status;
}

/** The run whose continuation carries a provider thread's lost background work. */
export function latestStartedRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerThreadId: OrchestrationV2Run["providerThreadId"],
): OrchestrationV2Run | undefined {
  return runs.reduce<OrchestrationV2Run | undefined>(
    (latest, run) =>
      run.providerThreadId === providerThreadId &&
      run.status !== "queued" &&
      run.status !== "rolled_back" &&
      !neverStarted(run) &&
      (latest === undefined || runRanAfter(run, latest))
        ? run
        : latest,
    undefined,
  );
}

/** Unstarted runs have no lost work to continue, except prepared continuations carrying a source run. */
export function neverStarted(
  run: Pick<OrchestrationV2Run, "startedAt" | "restartContinuationOfRunId">,
): boolean {
  return run.startedAt === null && run.restartContinuationOfRunId === undefined;
}

/** Restart-cancelled unstarted runs supersede nothing; user-stopped unstarted runs do. */
export function cancelledBeforeStart(
  run: Pick<OrchestrationV2Run, "status" | "startedAt" | "restartContinuationOfRunId">,
): boolean {
  return run.status === "cancelled" && neverStarted(run);
}

/**
 * How sure a restart is that the provider never got a run's prompt. The prompt is only sent once
 * the run is persisted as running, so a run cut before that never sent it; one cut while running,
 * before its provider turn was recorded, may have. That doubt stays until a provider turn records
 * delivery, across later restarts of the same run.
 */
export type RestartRetryDelivery = "unsent" | "unconfirmed";

export function restartRetryDelivery(
  run: Pick<OrchestrationV2Run, "startedAt" | "restartDeliveryUnconfirmed">,
  notices: ReadonlyArray<{ readonly delivery: RestartRetryDelivery }>,
  activeAttempt?: Pick<OrchestrationV2RunAttempt, "startedAt">,
): RestartRetryDelivery {
  // A run can retain its first delivery while a later attempt is still opening a session.
  return (activeAttempt ?? run).startedAt === null &&
    run.restartDeliveryUnconfirmed !== true &&
    notices.every((notice) => notice.delivery === "unsent")
    ? "unsent"
    : "unconfirmed";
}

/** The notice each start of a run cut before its prompt was recorded leaves in the thread. */
export function restartRetryNoticeId(
  runId: RunId,
  ordinal: number,
  delivery: RestartRetryDelivery,
) {
  return derive.runSignalTurnItem({
    runId,
    signal: delivery === "unsent" ? `restart-retry-${ordinal}` : `restart-resend-${ordinal}`,
  });
}

/** Told to the agent with a message it may already have received before a restart. */
export const RESTART_RESEND_NOTE =
  "Note: the T3 server restarted while sending you the message below, so you may already have received it and started on it. If you did, continue from where you were instead of starting over, and confirm that an action which changes state did not take effect before you repeat it.";

/** The notices of a run's starts after restarts, oldest first. */
export function restartRetryNotices(
  runId: RunId,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<{ readonly delivery: RestartRetryDelivery; readonly at: DateTime.Utc }> {
  const notices = new Map(turnItems.map((item) => [item.id, item]));
  const found: Array<{ readonly delivery: RestartRetryDelivery; readonly at: DateTime.Utc }> = [];
  for (;;) {
    const ordinal = found.length + 1;
    const unsent = notices.get(restartRetryNoticeId(runId, ordinal, "unsent"));
    const notice = unsent ?? notices.get(restartRetryNoticeId(runId, ordinal, "unconfirmed"));
    if (notice === undefined) return found;
    found.push({ delivery: unsent === undefined ? "unconfirmed" : "unsent", at: notice.updatedAt });
  }
}

/** A provider turn records that the provider accepted the prompt; without one it never saw it. */
export function promptNeverDelivered(
  run: Pick<OrchestrationV2Run, "activeAttemptId">,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId">>,
): boolean {
  return !providerTurns.some((turn) => turn.runAttemptId === run.activeAttemptId);
}

/**
 * Every run a restart cut had already finished its provider turn, so the restart lost no work for
 * a person to review or a continuation to redo.
 */
export function cutAfterTurnFinished(
  cutRuns: ReadonlyArray<Pick<OrchestrationV2Run, "activeAttemptId">>,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
): boolean {
  return (
    cutRuns.length > 0 &&
    cutRuns.every((run) =>
      providerTurns.some(
        (turn) => turn.runAttemptId === run.activeAttemptId && turn.status === "completed",
      ),
    )
  );
}

type ContinuationProjection = {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "id" | "creationSource" | "scheduledTaskId">
  >;
};

/** Index one projection when resolving many continuations under the thread lock. */
export function indexContinuations({ runs, messages }: ContinuationProjection) {
  const runsById = new Map(runs.map((run) => [run.id, run]));
  const messagesById = new Map(messages.map((message) => [message.id, message]));
  // Match findLast even if the projection is out of order. Among strictly earlier
  // non-queued runs, the one at the greatest original array index wins.
  const sorted = runs
    .map((run, index) => ({ run, index }))
    .sort((a, b) => a.run.ordinal - b.run.ordinal);
  const previous = new Map<RunId, OrchestrationV2Run>();
  let next = 0;
  let last = -1;
  for (const { run } of sorted) {
    while (sorted[next]!.run.ordinal < run.ordinal) {
      const candidate = sorted[next++]!;
      if (candidate.run.status !== "queued") last = Math.max(last, candidate.index);
    }
    if (last >= 0) previous.set(run.id, runs[last]!);
  }
  return { runsById, messagesById, previous, roots: new Map<RunId, OrchestrationV2Run>() };
}

type ContinuationIndex = ReturnType<typeof indexContinuations>;

// Older recovery runs predate the continuation link; only server continuations inherit earlier work.
function legacyRecoveredRun(
  run: OrchestrationV2Run,
  projection: ContinuationProjection,
  index?: ContinuationIndex,
): OrchestrationV2Run | undefined {
  const message = index
    ? index.messagesById.get(run.userMessageId)
    : projection.messages.find((item) => item.id === run.userMessageId);
  if (message?.creationSource !== "server" || message.scheduledTaskId !== undefined) return;
  return index
    ? index.previous.get(run.id)
    : projection.runs.findLast(
        (candidate) => candidate.ordinal < run.ordinal && candidate.status !== "queued",
      );
}

/** The run whose message started the work `run` continues, through any server continuations. */
export function continuationSource(
  run: OrchestrationV2Run,
  projection: ContinuationProjection,
  index?: ContinuationIndex,
): OrchestrationV2Run {
  let source = run;
  const visited = new Set<RunId>();
  for (;;) {
    // A malformed cycle has a different stopping point for each entry. Never cache it.
    if (visited.has(source.id)) return source;
    const cached = index?.roots.get(source.id);
    if (cached) {
      source = cached;
      break;
    }
    visited.add(source.id);
    const previousId = source.automaticContinuationOfRunId ?? source.restartContinuationOfRunId;
    const previous =
      previousId === undefined
        ? legacyRecoveredRun(source, projection, index)
        : index
          ? index.runsById.get(previousId)
          : projection.runs.find((candidate) => candidate.id === previousId);
    if (previous === undefined) break;
    source = previous;
  }
  if (index) {
    for (const id of visited) index.roots.set(id, source);
  }
  return source;
}

/**
 * The run that started the delegated work `run` carries: back through continuations and
 * through a subagent's completion wake to the run that started that subagent, stopping at a
 * run a follow-up task tags. A continuation inherits its source's tag, so tracing passes it.
 * `delegatedTaskRuns` attributes wakes the same way.
 */
export function delegatedWorkSource(
  run: OrchestrationV2Run,
  projection: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly messages: ReadonlyArray<
      Pick<
        OrchestrationV2ConversationMessage,
        "id" | "creationSource" | "scheduledTaskId" | "delegatedCompletion"
      >
    >;
  },
): OrchestrationV2Run {
  let source = run;
  const visited = new Set<RunId>();
  while (!visited.has(source.id)) {
    visited.add(source.id);
    const continued = source.automaticContinuationOfRunId ?? source.restartContinuationOfRunId;
    if (continued === undefined && source.delegatedTaskId !== undefined) break;
    const previousId =
      continued ??
      projection.messages.find((item) => item.id === source.userMessageId)?.delegatedCompletion
        ?.parentRunId;
    const previous =
      previousId === undefined
        ? legacyRecoveredRun(source, projection)
        : projection.runs.find((candidate) => candidate.id === previousId);
    if (previous === undefined) break;
    source = previous;
  }
  return source;
}

/** A later run took the thread past `run`, so resuming `run` now would reorder the work. */
export function supersededRun(
  run: Pick<OrchestrationV2Run, "id" | "ordinal" | "completedAt">,
  runs: ReadonlyArray<OrchestrationV2Run>,
): boolean {
  return runs.some(
    (other) =>
      other.id !== run.id &&
      other.status !== "queued" &&
      !cancelledBeforeStart(other) &&
      runRanAfter(other, run),
  );
}

/** A snoozed thread stays as the restart left it; the person picks it up once it wakes. */
export function restartHeldBySnooze(
  thread: Pick<OrchestrationV2AppThread, "snoozedUntil">,
  now: DateTime.Utc,
): boolean {
  return thread.snoozedUntil != null && DateTime.isGreaterThan(thread.snoozedUntil, now);
}

/** A follow-up task's runs: those tagged with it, and the untagged wakes for subagents they started. */
export function delegatedTaskRuns(
  projection: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly messages: ReadonlyArray<
      Pick<OrchestrationV2ConversationMessage, "runId" | "delegatedCompletion">
    >;
  },
  taskId: NodeId,
): ReadonlyArray<OrchestrationV2Run> {
  const owned = new Set(
    projection.runs.filter((run) => run.delegatedTaskId === taskId).map((run) => run.id),
  );
  const untagged = new Set(
    projection.runs.filter((run) => run.delegatedTaskId === undefined).map((run) => run.id),
  );
  for (let grew = owned.size > 0; grew;) {
    grew = false;
    for (const { runId, delegatedCompletion } of projection.messages) {
      if (
        runId === null ||
        !untagged.has(runId) ||
        owned.has(runId) ||
        delegatedCompletion === undefined ||
        !owned.has(delegatedCompletion.parentRunId)
      )
        continue;
      owned.add(runId);
      grew = true;
    }
  }
  return projection.runs.filter((run) => owned.has(run.id));
}

/**
 * A follow-up task's runs still owe a subagent they started its result, or still await
 * background work they started, as the original task waits on both.
 */
export function delegatedTaskAwaitsWork(
  runs: ReadonlyArray<OrchestrationV2Run>,
  child: {
    readonly subagents: ReadonlyArray<
      Pick<OrchestrationV2Subagent, "runId" | "status" | "completionDelivery">
    >;
    readonly providerThreads: ReadonlyArray<
      Pick<OrchestrationV2ProviderThread, "pendingBackgroundTasks">
    >;
  },
): boolean {
  const runIds = new Set<string | null>(runs.map((run) => run.id));
  return (
    child.subagents.some((task) => runIds.has(task.runId) && subagentHoldsCompletion(task)) ||
    child.providerThreads.some((thread) =>
      backgroundWorkHoldsCompletion(
        (thread.pendingBackgroundTasks ?? []).filter(
          (task) => task.runId !== undefined && runIds.has(task.runId),
        ),
      ),
    )
  );
}

/** A follow-up task's latest run, passing over queued work it no longer waits on, as the original task does. */
export function delegatedTaskResultRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | undefined {
  const taskRuns = runs.toSorted((a, b) => b.ordinal - a.ordinal);
  const awaited = taskRuns.filter(
    (run) => !cancelledBeforeStart(run) && !(run.status === "queued" && run.queueHeld === true),
  );
  // Executing work reports the task's state; a reordered queue can finish a newer run before an older one.
  const executing = awaited.find((run) =>
    ["preparing", "starting", "running", "waiting"].includes(run.status),
  );
  return executing ?? awaited.find((run) => run.status === "queued") ?? awaited[0] ?? taskRuns[0];
}

/** A restart wakes nothing in a chat that is archived, deleted, settled or snoozed. */
export function restartLeavesThreadAsIs(
  thread: Pick<
    OrchestrationV2AppThread,
    "archivedAt" | "deletedAt" | "settledOverride" | "snoozedUntil"
  >,
  now: DateTime.Utc,
): boolean {
  return (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledOverride === "settled" ||
    restartHeldBySnooze(thread, now)
  );
}

/** The provider never accepted this continuation's prompt, so starting it again repeats nothing. */
export function continuationFailedBeforePrompt(
  run: Pick<OrchestrationV2Run, "status" | "activeAttemptId" | "restartContinuationOfRunId">,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "promptDropped">>,
): boolean {
  return (
    run.status === "failed" &&
    run.restartContinuationOfRunId !== undefined &&
    !providerTurns.some(
      (turn) => turn.runAttemptId === run.activeAttemptId && isDeliveredProviderTurn(turn),
    )
  );
}

const CONTINUATION_START_RETRY_DELAYS_MS = [60_000, 180_000];

/** Backoff before restarting a continuation that failed to start, or undefined to let it fail. */
export function continuationStartRetryDelayMs(
  run: OrchestrationV2Run,
  projection: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly providerTurns: ReadonlyArray<
      Pick<ProviderTurnState, "runAttemptId" | "promptDropped">
    >;
    readonly turnItems: Parameters<typeof latestRootProviderFailure>[1];
  },
): number | undefined {
  if (!continuationFailedBeforePrompt(run, projection.providerTurns)) return;
  // These fail the same way however often they start.
  const failureClass = latestRootProviderFailure(run, projection.turnItems)?.class;
  if (
    failureClass === "usage_limit" ||
    failureClass === "permission_error" ||
    failureClass === "validation_error"
  )
    return;
  let failedStarts = 0;
  for (
    let current: OrchestrationV2Run | undefined = run;
    current !== undefined && continuationFailedBeforePrompt(current, projection.providerTurns);
    current = projection.runs.find(
      (candidate) => candidate.id === current?.restartContinuationOfRunId,
    )
  )
    failedStarts += 1;
  return CONTINUATION_START_RETRY_DELAYS_MS[failedStarts - 1];
}

export function isRestartContinuationSource(
  source: Pick<
    OrchestrationV2Run,
    "status" | "activeAttemptId" | "restartCancelledBackgroundWork" | "cancelledByRestart"
  >,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
): boolean {
  return isRestartNoteSource(source, providerTurns)
    ? (source.restartCancelledBackgroundWork ?? []).some(isAwaitedWork)
    : source.status === "cancelled" && source.cancelledByRestart !== false;
}

/** Built once per call so long threads are read a bounded number of times, not once per run. */
function continuationLookup(
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
  attempts: ReadonlyArray<Attempt>,
) {
  const runsById = new Map<string, OrchestrationV2Run>();
  for (const run of runs) if (!runsById.has(run.id)) runsById.set(run.id, run);
  const completedAttempts = new Set<string | null>();
  const cancelledAttempts = new Set<string | null>();
  for (const turn of providerTurns) {
    if (turn.status === "completed") completedAttempts.add(turn.runAttemptId);
    else if (turn.status === "cancelled") cancelledAttempts.add(turn.runAttemptId);
  }
  const completedRuns = new Set<string>();
  for (const attempt of attempts)
    if (completedAttempts.has(attempt.id)) completedRuns.add(attempt.runId);
  return { runsById, completedAttempts, cancelledAttempts, completedRuns };
}

type ContinuationLookup = ReturnType<typeof continuationLookup>;

/** What completed prompts named of each run's lost work, by the run that lost it. */
export function toldBackgroundWork(input: {
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status">>;
  readonly providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>;
  readonly attempts: ReadonlyArray<Attempt>;
}): ReadonlyMap<RunId, ReadonlySet<string>> {
  const completed = new Set(
    input.providerTurns
      .filter((turn) => turn.status === "completed")
      .map((turn) => turn.runAttemptId),
  );
  // A rolled-back run's conversation no longer holds what its prompt said.
  const prompting = new Set(
    input.runs.filter((run) => run.status !== "rolled_back").map((run) => run.id),
  );
  const told = new Map<RunId, Set<string>>();
  for (const attempt of input.attempts) {
    if (!prompting.has(attempt.runId) || !completed.has(attempt.id)) continue;
    for (const note of attempt.backgroundWorkNote ?? []) {
      const keys = told.get(note.runId) ?? new Set<string>();
      for (const key of note.work) keys.add(key);
      told.set(note.runId, keys);
    }
  }
  return told;
}

const untoldWork = (
  run: Pick<OrchestrationV2Run, "id" | "restartCancelledBackgroundWork">,
  told: ReadonlyMap<RunId, ReadonlySet<string>>,
) =>
  (run.restartCancelledBackgroundWork ?? []).filter(
    (entry) => !told.get(run.id)?.has(workKey(entry)),
  );

/**
 * Running does not prove prompt acceptance; carry continuation notes until a completed turn
 * proves delivery. With `told`, work a completed prompt already named is left out.
 */
export function restartContinuationNote(
  source: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
  attempts: ReadonlyArray<Attempt>,
  told: ReadonlyMap<RunId, ReadonlySet<string>> = new Map(),
): {
  readonly work: ReadonlyArray<Work>;
  readonly settled: boolean;
  /** The cut run and the continuations of it that never got their note to the agent. */
  readonly runIds: ReadonlyArray<RunId>;
} {
  return continuationNote(source, continuationLookup(runs, providerTurns, attempts), told);
}

function continuationNote(
  source: OrchestrationV2Run,
  { runsById, completedAttempts, cancelledAttempts, completedRuns }: ContinuationLookup,
  told: ReadonlyMap<RunId, ReadonlySet<string>> = new Map(),
): {
  readonly work: ReadonlyArray<Work>;
  readonly settled: boolean;
  readonly runIds: ReadonlyArray<RunId>;
} {
  let current = source;
  let work: ReadonlyArray<Work> = untoldWork(current, told);
  const visited = new Set([current.id]);
  while (
    current.restartContinuationOfRunId !== undefined &&
    !completedRuns.has(current.id) &&
    !(current.activeAttemptId !== null && completedAttempts.has(current.activeAttemptId))
  ) {
    const previous = runsById.get(current.restartContinuationOfRunId);
    if (previous === undefined || visited.has(previous.id)) break;
    visited.add(previous.id);
    current = previous;
    work = mergeRestartCancelledBackgroundWork(untoldWork(current, told), work);
  }
  return {
    work,
    settled: isNoteSource(current, (attemptId) => cancelledAttempts.has(attemptId)),
    runIds: [...visited],
  };
}

type RestartTask = Pick<
  OrchestrationV2Subagent,
  "id" | "childThreadId" | "title" | "prompt" | "status" | "command"
>;

/** Unfinished tasks first, newest first, so the limit never drops the one the cut call started. */
function restartTaskList(lead: string, fallback: string, tasks: ReadonlyArray<RestartTask>) {
  if (tasks.length === 0) return undefined;
  const newestFirst = tasks.toReversed();
  const listed = [
    ...newestFirst.filter((task) => isOrchestrationV2WorkActive(task.status)),
    ...newestFirst.filter((task) => !isOrchestrationV2WorkActive(task.status)),
  ];
  const omitted = tasks.length - MAX_NOTE_ENTRIES;
  return [
    lead,
    ...listed
      .slice(0, MAX_NOTE_ENTRIES)
      .map((task) =>
        [
          `- ${compactLabel(task.title) ?? compactLabel(task.prompt) ?? fallback}: taskId ${task.id}`,
          ...(task.childThreadId === null ? [] : [`childThreadId ${task.childThreadId}`]),
          task.status,
        ].join(", "),
      ),
    ...(omitted > 0 ? [`- and ${omitted} more`] : []),
  ].join("\n");
}

/**
 * A restart can cut `delegate_task` or `t3_command_run` after the task exists but before its ids
 * reach the agent, and the ids are not derivable from anything the agent holds. A command runs
 * apart from the agent, so the restart did not stop it.
 */
export function restartDelegatedTasksNote(tasks: ReadonlyArray<RestartTask>): string | undefined {
  const parts = [
    restartTaskList(
      "Note: that turn started these delegated tasks. Use their ids with task_status or task_cancel instead of delegating them again:",
      "delegated task",
      tasks.filter((task) => task.command === undefined),
    ),
    restartTaskList(
      "Note: that turn started these commands with t3_command_run. The restart did not stop them, and each one's end wakes you, so do not run them again. Use their ids with task_status or task_cancel:",
      "command",
      tasks.filter((task) => task.command !== undefined),
    ),
  ].filter((part) => part !== undefined);
  return parts.length === 0 ? undefined : parts.join("\n\n");
}

/**
 * A context compaction summary can drop delegated tasks or t3_command_run commands the thread
 * still has open. List only unfinished work, newest first and bounded, so the agent uses their
 * ids with task_status or task_cancel instead of delegating or running them again.
 */
export function compactionDelegatedTasksNote(
  tasks: ReadonlyArray<RestartTask>,
): string | undefined {
  const open = tasks.filter((task) => isOrchestrationV2WorkActive(task.status));
  const parts = [
    restartTaskList(
      "Note: this thread still has open delegated tasks. Use their ids with task_status or task_cancel instead of delegating them again:",
      "delegated task",
      open.filter((task) => task.command === undefined),
    ),
    restartTaskList(
      "Note: this thread still has open commands started with t3_command_run. Each one's end wakes you, so do not run them again. Use their ids with task_status or task_cancel:",
      "command",
      open.filter((task) => task.command !== undefined),
    ),
  ].filter((part) => part !== undefined);
  return parts.length === 0 ? undefined : parts.join("\n\n");
}

export function isRestartNoteContinuation(
  run: Pick<OrchestrationV2Run, "restartContinuationOfRunId">,
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
  attempts: ReadonlyArray<Attempt>,
): boolean {
  return (
    run.restartContinuationOfRunId !== undefined &&
    isNoteContinuation(run, continuationLookup(runs, providerTurns, attempts))
  );
}

function isNoteContinuation(
  run: Pick<OrchestrationV2Run, "restartContinuationOfRunId">,
  lookup: ContinuationLookup,
): boolean {
  const source =
    run.restartContinuationOfRunId === undefined
      ? undefined
      : lookup.runsById.get(run.restartContinuationOfRunId);
  return source !== undefined && continuationNote(source, lookup).work.length > 0;
}

/**
 * The provider threads that carry one native conversation. A move to another account resumes it
 * under that account's own row, and the agent that lost the work answers there.
 */
export function conversationProviderThreadIds(
  providerThread: Pick<OrchestrationV2ProviderThread, "id" | "driver" | "nativeThreadRef">,
  providerThreads: ReadonlyArray<
    Pick<OrchestrationV2ProviderThread, "id" | "driver" | "nativeThreadRef">
  >,
): ReadonlySet<OrchestrationV2ProviderThread["id"]> {
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  return new Set([
    providerThread.id,
    ...(nativeId == null
      ? []
      : providerThreads
          .filter(
            (candidate) =>
              candidate.driver === providerThread.driver &&
              candidate.nativeThreadRef?.nativeId === nativeId,
          )
          .map((candidate) => candidate.id)),
  ]);
}

/** Lost work no prompt has delivered yet, by the run that lost it. */
export type OwedBackgroundWork = ReadonlyArray<{
  readonly runId: RunId;
  readonly work: ReadonlyArray<Work>;
}>;

/**
 * Lost work of one native conversation still owed to its agent, the run's own included when it
 * starts again. A prompt delivers what its attempt named once a turn of it completes; an attempt
 * from before that record, all earlier work unless its run compacted, resumed or was rolled back.
 */
export function pendingRestartCancelledBackgroundWork(input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly providerTurns: ReadonlyArray<ProviderTurnState>;
  /** Called only when an earlier run on the provider thread carries restart-note work. */
  readonly compactionMessageIds: ReadonlySet<string> | (() => ReadonlySet<string>);
  /** From conversationProviderThreadIds; the run's own provider thread when omitted. */
  readonly conversation?: ReadonlySet<OrchestrationV2ProviderThread["id"]>;
  readonly run: Pick<
    OrchestrationV2Run,
    "id" | "ordinal" | "completedAt" | "userMessageId" | "providerThreadId"
  >;
  readonly attempts: ReadonlyArray<Attempt>;
}): OwedBackgroundWork {
  if (input.run.providerThreadId === null) return [];
  const conversation = input.conversation ?? new Set([input.run.providerThreadId]);
  const providerTurns = input.providerTurns.filter((turn) =>
    conversation.has(turn.providerThreadId),
  );
  const sameThread = input.runs.filter(
    (run) => run.providerThreadId !== null && conversation.has(run.providerThreadId),
  );
  const sources = sameThread.filter(
    (source) =>
      (source.id === input.run.id || runRanAfter(input.run, source)) &&
      (source.restartCancelledBackgroundWork?.length ?? 0) > 0,
  );
  if (sources.length === 0) return [];
  const compactionIds =
    typeof input.compactionMessageIds === "function"
      ? input.compactionMessageIds()
      : input.compactionMessageIds;
  const isCompaction = (run: Pick<OrchestrationV2Run, "userMessageId">) =>
    compactionIds.has(run.userMessageId);
  if (isCompaction(input.run)) return [];
  const told = toldBackgroundWork({ runs: sameThread, providerTurns, attempts: input.attempts });
  const completedAttemptIds = new Set(
    providerTurns.filter((turn) => turn.status === "completed").map((turn) => turn.runAttemptId),
  );
  const promptingRuns = new Map(
    sameThread.filter((run) => run.status !== "rolled_back").map((run) => [run.id, run]),
  );
  const unrecordedPrompts = input.attempts.flatMap((attempt) => {
    const run = promptingRuns.get(attempt.runId);
    return run !== undefined &&
      completedAttemptIds.has(attempt.id) &&
      attempt.backgroundWorkNote === undefined
      ? [run]
      : [];
  });
  return sources.flatMap((source) => {
    const toldAll = unrecordedPrompts.some(
      (run) =>
        runRanAfter(run, source) &&
        !isCompaction(run) &&
        (run.restartContinuationOfRunId === undefined ||
          isRestartNoteContinuation(run, input.runs, input.providerTurns, input.attempts)),
    );
    const work = toldAll ? [] : untoldWork(source, told);
    return work.length === 0 ? [] : [{ runId: source.id, work }];
  });
}

/**
 * The note a prompt adds for owed work, and what its attempt records as told: the entries the
 * prompt names. A wake's own text lists the work known when the wake was queued, earliest first,
 * so each of its lines stands for one entry and its note adds what was recorded since. Entries
 * past the note's cap stay owed for the next prompt.
 */
export function promptBackgroundWorkNote(
  owed: OwedBackgroundWork,
  wakeText = "",
): {
  readonly text: string;
  readonly told: NonNullable<OrchestrationV2RunAttempt["backgroundWorkNote"]>;
} {
  const unclaimedLines = new Map<string, number>();
  for (const line of wakeText.split("\n")) {
    unclaimedLines.set(line, (unclaimedLines.get(line) ?? 0) + 1);
  }
  const listed = new Set<string>();
  const unlisted: Array<Work> = [];
  for (const entry of owed.reduce<ReadonlyArray<Work>>(
    (work, source) => mergeRestartCancelledBackgroundWork(work, source.work),
    [],
  )) {
    const lines = unclaimedLines.get(workLine(entry)) ?? 0;
    if (lines > 0) {
      unclaimedLines.set(workLine(entry), lines - 1);
      listed.add(workKey(entry));
    } else {
      unlisted.push(entry);
    }
  }
  const named = new Set([...listed, ...unlisted.slice(0, MAX_NOTE_ENTRIES).map(workKey)]);
  return {
    text: unlisted.length === 0 ? "" : restartCancelledBackgroundWorkNote(unlisted),
    told: owed.flatMap(({ runId, work }) => {
      const told = work.map(workKey).filter((key) => named.has(key));
      return told.length === 0 ? [] : [{ runId, work: told }];
    }),
  };
}

export function mergeRestartCancelledBackgroundWork(
  current: ReadonlyArray<Work>,
  added: ReadonlyArray<Work>,
): ReadonlyArray<Work> {
  const seen = new Set(current.map(workKey));
  const merged = [...current];
  for (const entry of added) {
    const key = workKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged;
}
