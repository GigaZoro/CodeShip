import { MessageId, type NodeId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  QueuedRouteDemand,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { typedByPersonInClient } from "./CommandPolicy.ts";
import { isBufferedProviderNotification } from "./NotificationMailbox.ts";

/** A restart can retain a run's start time for background work without proving delivery. */
export function hasConfirmedProviderStart(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "startedAt" | "restartDeliveryUnconfirmed">>,
): boolean {
  return runs.some((run) => run.startedAt !== null && run.restartDeliveryUnconfirmed !== true);
}

export function isAutomaticCompletionRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  return projection.messages.some(
    (message) => message.id === run.userMessageId && message.delegatedCompletion !== undefined,
  );
}

export function isSupersededResume(run: OrchestrationV2Run, latest: OrchestrationV2Run | null) {
  return (
    run.manualContinuationOfRunId !== undefined && run.manualContinuationOfRunId !== latest?.id
  );
}

export function queuedRunsInDeliveryOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<OrchestrationV2Run> {
  const automaticCompletionMessageIds = new Set(
    projection.messages
      .filter((message) => message.delegatedCompletion !== undefined)
      .map((message) => message.id),
  );
  const queued = projection.runs
    .filter((run) => run.status === "queued")
    .toSorted(
      (left, right) =>
        (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
        left.ordinal - right.ordinal,
    );
  const completions = queued.filter((run) => automaticCompletionMessageIds.has(run.userMessageId));
  const messages = queued.filter((run) => !automaticCompletionMessageIds.has(run.userMessageId));
  // Completions and messages each keep their queue order and interleave by request time,
  // so neither kind can hold the other back while more of it keeps arriving.
  const ordered: Array<OrchestrationV2Run> = [];
  let completionIndex = 0;
  let messageIndex = 0;
  for (;;) {
    const completion = completions[completionIndex];
    const message = messages[messageIndex];
    if (completion === undefined || message === undefined) {
      return [...ordered, ...completions.slice(completionIndex), ...messages.slice(messageIndex)];
    }
    if (
      DateTime.toEpochMillis(completion.requestedAt) <= DateTime.toEpochMillis(message.requestedAt)
    ) {
      ordered.push(completion);
      completionIndex += 1;
    } else {
      ordered.push(message);
      messageIndex += 1;
    }
  }
}

// A start a person asked for that something put off goes first, as the person picked it.
export function intendedQueuedRun(
  ordered: ReadonlyArray<OrchestrationV2Run>,
  selectedRunId?: RunId,
): OrchestrationV2Run | undefined {
  if (selectedRunId !== undefined) {
    return ordered.find((run) => run.id === selectedRunId);
  }
  return ordered.find((run) => run.repoCapStartedByPerson === true) ?? ordered[0];
}

// Delegated completions, monitor notifications and queued messages that name no model never choose a
// model, so a queued one runs on the thread's current pick rather than the one frozen at queue time.
export function followsCurrentConversation(
  message:
    | Pick<
        OrchestrationV2ConversationMessage,
        | "createdBy"
        | "creationSource"
        | "notification"
        | "delegatedCompletion"
        | "followsThreadSelection"
      >
    | undefined,
): boolean {
  return (
    message?.delegatedCompletion !== undefined ||
    message?.followsThreadSelection === true ||
    (message?.notification?.source.kind === "monitor" && !isBufferedProviderNotification(message))
  );
}

export function threadIsAuto(
  thread: Pick<OrchestrationV2AppThread, "modelSelection" | "autoRouteOwnerRunId">,
): boolean {
  return thread.modelSelection.quotaAwareAuto === true || thread.autoRouteOwnerRunId !== undefined;
}

/** What Auto has to find a queued run's route for, or null when the chat it follows left Auto. */
export function queuedAutoPick(
  thread: Pick<OrchestrationV2AppThread, "modelSelection" | "autoRouteOwnerRunId">,
  run: Pick<OrchestrationV2Run, "modelSelection">,
  message: Parameters<typeof followsCurrentConversation>[0],
): ModelSelection | null {
  if (!followsCurrentConversation(message)) return run.modelSelection;
  return threadIsAuto(thread) ? thread.modelSelection : null;
}

/** Whether a run is work nobody waits for in the chat, which some accounts do not take. */
export const isBackgroundRun = (
  thread: Pick<OrchestrationV2AppThread, "delegatedFrom" | "lineage">,
  run: Pick<OrchestrationV2Run, "delegatedTaskId">,
  message: OrchestrationV2ConversationMessage | undefined,
): boolean =>
  thread.delegatedFrom !== undefined ||
  thread.lineage?.relationshipToParent === "subagent" ||
  run.delegatedTaskId !== undefined ||
  message?.scheduledTaskId !== undefined ||
  (message?.createdBy === "agent" && message.creationSource !== "provider");

/** What a queued run asks of its Auto route now, or null when the chat it follows left Auto. */
export function queuedRouteDemand(
  thread: OrchestrationV2AppThread,
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage | undefined,
): QueuedRouteDemand | null {
  const requested = queuedAutoPick(thread, run, message);
  if (requested === null) return null;
  const { requiredOptions, reviewOfInstanceId } = queuedRouteRequest(run);
  const typedByPerson = message !== undefined && typedByPersonInClient(message);
  return {
    requested,
    typedByPerson,
    // Only a bound seat requires the old provider's concrete profile on retry. A chat's saved options
    // can name what only its last provider has, and a composer sends those of the run it shows.
    requiredOptions: requested.quotaBinding
      ? requested.options
      : followsCurrentConversation(message) || typedByPerson
        ? undefined
        : requiredOptions,
    reviewOfInstanceId,
    routingConstraints: run.queueRoutingConstraints ?? run.autoRoute?.routingConstraints,
    background: isBackgroundRun(thread, run, message),
    scheduled: message?.scheduledTaskId !== undefined,
    restrictedReview: thread.reviewAssignment !== undefined,
    projectId: thread.projectId,
    worktreePath: thread.worktreePath,
    runtimeMode: thread.runtimeMode,
  };
}

/**
 * The queued run that would start next, while it needs an Auto route first. Only the server's own
 * waits count: a run a person, a failure or a restart holds is routed when that hold ends.
 */
export function queuedRunAwaitingRoute(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): OrchestrationV2Run | undefined {
  const ordered = queuedRunsInDeliveryOrder(projection);
  const next =
    intendedQueuedRun(ordered.filter((run) => run.queueHeld !== true)) ??
    ordered.find((run) => run.queueHeldByRepoCap === true);
  return next?.queueNeedsAutoRoute === true ? next : undefined;
}

// A start that Stop or a failure ended before its provider started changed nothing.
const endedBeforeStart = (run: OrchestrationV2Run) =>
  run.status === "interrupted" || run.status === "failed";

// What a thread that has never started was asked to start with, which lives on its first message.
// Whichever message starts first takes it: one reordered ahead, left after it was cancelled, or
// sent after a start that ended before its provider started.
const unstartedLaunch = (runs: ReadonlyArray<OrchestrationV2Run>) =>
  hasConfirmedProviderStart(runs)
    ? []
    : runs.filter(
        (run) => run.status === "queued" || run.status === "cancelled" || endedBeforeStart(run),
      );

export function pendingWorkspacePreparation(
  runs: ReadonlyArray<OrchestrationV2Run>,
  worktreePath: string | null,
): OrchestrationV2Run["workspacePreparation"] {
  const launch = unstartedLaunch(runs);
  // A start that ended leaves the workspace as it left it: ready, or a missing worktree that
  // holds the thread until a person retries its setup.
  if (launch.some((run) => endedBeforeStart(run) && run.workspacePreparation !== undefined)) {
    return undefined;
  }
  const preparation = launch.find(
    (run) => run.workspacePreparation !== undefined,
  )?.workspacePreparation;
  // A restart can cut a launch after its worktree was made; the thread already has it.
  return preparation?.type === "worktree" && worktreePath !== null ? undefined : preparation;
}

/** The memory wait an agent's launch asked for, which its thread's first start still keeps. */
export function pendingMemoryWait(
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run["memoryAdmission"] {
  // A person's start can skip memory and then stop before the provider runs. Keep the
  // launch's place independently of the attempt's admission, until a provider actually runs.
  const launch = unstartedLaunch(runs).find((run) => run.repoCapLaunch === "slot_and_memory");
  // Only a launch still queued keeps its admission: every other one ended before a provider ran,
  // a restart's cut included.
  if (!launch || (launch.memoryAdmission?.admittedAt !== undefined && launch.status === "queued")) {
    return undefined;
  }
  return { waitingSince: launch.requestedAt };
}

/** Whether an agent's launch the cap held still needs a repository slot before anything starts. */
export function awaitsRepoCapLaunch(runs: ReadonlyArray<OrchestrationV2Run>): boolean {
  return unstartedLaunch(runs).some((run) => run.repoCapLaunch !== undefined);
}

/** The workspace the run starts in: the launch's while the thread has never started, else none. */
export function withPendingWorkspacePreparation(
  runs: ReadonlyArray<OrchestrationV2Run>,
  worktreePath: string | null,
  run: OrchestrationV2Run,
): OrchestrationV2Run {
  const { workspacePreparation: _own, ...rest } = run;
  const workspacePreparation = pendingWorkspacePreparation(runs, worktreePath);
  return workspacePreparation === undefined ? rest : { ...rest, workspacePreparation };
}

/** The run as a person starts it: at once, without a memory wait it was not admitted from. */
export function withoutMemoryWait(run: OrchestrationV2Run): OrchestrationV2Run {
  if (run.memoryAdmission === undefined || run.memoryAdmission.admittedAt !== undefined) return run;
  const { memoryAdmission: _wait, ...rest } = run;
  return rest;
}

export function withPendingMemoryWait(
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
): OrchestrationV2Run {
  const memoryAdmission = run.memoryAdmission ?? pendingMemoryWait(runs);
  return memoryAdmission === undefined ? run : { ...run, memoryAdmission };
}

/** One wait of a queued run for an Auto account, or undefined while it has none. */
export function autoBlockedWaitKey(run: OrchestrationV2Run): string | undefined {
  return run.queueAutoBlockedAt === undefined
    ? undefined
    : `${run.id}:${DateTime.toEpochMillis(run.queueAutoBlockedAt)}`;
}

/** The task a run can carry out for the chat that delegated it: its own follow-up, or the one its chat began with. */
export function delegatedTaskIdOf(
  thread: Pick<OrchestrationV2AppThread, "lineage" | "forkedFrom">,
  run: Pick<OrchestrationV2Run, "delegatedTaskId">,
): NodeId | undefined {
  return (
    run.delegatedTaskId ??
    (thread.lineage.relationshipToParent === "subagent" && thread.forkedFrom?.type === "node"
      ? thread.forkedFrom.nodeId
      : undefined)
  );
}

export const isEndedTask = (task: { readonly status: string }) =>
  ["completed", "failed", "cancelled", "interrupted"].includes(task.status);

/**
 * The task a run in a child on this machine carries out, as the chat that delegated it records it.
 * Until the task its chat began with ends, each run that names no other works on it, such as the
 * one that goes on after a restart. A later message in that chat is no delegated work.
 */
export function taskOfRun(
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
  thread: Pick<OrchestrationV2AppThread, "id" | "lineage" | "forkedFrom">,
  run: Pick<OrchestrationV2Run, "delegatedTaskId" | "ordinal">,
): OrchestrationV2Subagent | undefined {
  const taskId = delegatedTaskIdOf(thread, run);
  return tasks.find(
    (task) =>
      task.id === taskId &&
      task.childThreadId === thread.id &&
      task.origin === "app_owned" &&
      !task.remoteChild &&
      (run.delegatedTaskId !== undefined || run.ordinal === 1 || !isEndedTask(task)),
  );
}

/** What a run's next Auto route must meet besides its constraints, which outlives its last decision. */
export const queuedRouteRequest = (
  run: Pick<OrchestrationV2Run, "queueRouteRequest" | "autoRoute">,
): Pick<NonNullable<OrchestrationV2Run["autoRoute"]>, "requiredOptions" | "reviewOfInstanceId"> =>
  run.queueRouteRequest ?? run.autoRoute ?? {};

type ChatOpenness = Pick<
  OrchestrationV2AppThread,
  "archivedAt" | "deletedAt" | "settledAt" | "settledOverride"
>;

/** Whether news may reach a chat. It must not reopen one that is settled. */
export const isOpenChat = (thread: ChatOpenness): boolean =>
  thread.archivedAt === null &&
  thread.deletedAt === null &&
  thread.settledAt === null &&
  thread.settledOverride !== "settled";

/** Whether a chat still awaits a task it delegated. */
export function delegatorAwaitsTask(
  delegator: ChatOpenness,
  task: Pick<OrchestrationV2Subagent, "origin" | "status" | "childThreadId" | "completionDelivery">,
  childThreadId: ThreadId,
): boolean {
  return (
    isOpenChat(delegator) &&
    task.origin === "app_owned" &&
    task.childThreadId === childThreadId &&
    !isEndedTask(task) &&
    task.completionDelivery?.state !== "disposed"
  );
}

/** The message that tells a delegating chat about that wait. */
export const autoBlockedNoticeId = (waitKey: string) =>
  MessageId.make(`message:queued-auto-blocked:${waitKey}`);
