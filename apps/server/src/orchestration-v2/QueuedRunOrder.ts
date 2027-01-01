import type { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

/** A restart can retain a run's start time for background work without proving delivery. */
export function hasConfirmedProviderStart(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "startedAt" | "restartDeliveryUnconfirmed">>,
): boolean {
  return runs.some((run) => run.startedAt !== null && run.restartDeliveryUnconfirmed !== true);
}

export function automaticCompletionMessageIdsOf(
  messages: ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "id" | "delegatedCompletion">>,
): ReadonlySet<MessageId> {
  const ids = new Set<MessageId>();
  for (const message of messages) {
    if (message.delegatedCompletion !== undefined) ids.add(message.id);
  }
  return ids;
}

export function isAutomaticCompletionRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  return projection.messages.some(
    (message) => message.id === run.userMessageId && message.delegatedCompletion !== undefined,
  );
}

/**
 * True for a result wake run, including pre-upgrade completion runs persisted before
 * `deliversResult` existed when `classifyAutomaticCompletions` is enabled.
 */
export function isResultDeliveryRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
  classifyAutomaticCompletions = false,
  completionMessageIds?: ReadonlySet<MessageId>,
): boolean {
  if (run.deliversResult === true) return true;
  if (!classifyAutomaticCompletions) return false;
  if (completionMessageIds !== undefined) {
    return completionMessageIds.has(run.userMessageId);
  }
  return isAutomaticCompletionRun(projection, run);
}

/** Normalizes a run carrying a command or delegate result so downstream SQL and queues see it. */
export function withDeliversResult<T extends { readonly deliversResult?: true | undefined }>(
  run: T,
  isResult = true,
): T {
  return isResult && run.deliversResult !== true ? { ...run, deliversResult: true as const } : run;
}

/** Queue hold fields for a run waiting behind a restart continuation (or plain hold when off). */
export function restartHoldFields(markRestart = true): {
  readonly queueHeld: true;
  readonly queueHeldByRestart?: true;
} {
  return markRestart ? { queueHeld: true, queueHeldByRestart: true } : { queueHeld: true };
}

/** Hold marker fields inherited from an active off-repo-cap barrier (restart, failure, or plain). */
export function offRepoCapHoldFields(
  barrier?: Pick<OrchestrationV2Run, "queueHeldByRestart" | "queueHeldByFailure">,
):
  | { readonly queueHeld: true; readonly queueHeldByRestart: true }
  | { readonly queueHeld: true; readonly queueHeldByFailure: RunId }
  | { readonly queueHeld: true } {
  if (barrier === undefined || barrier.queueHeldByRestart === true) {
    return { queueHeld: true, queueHeldByRestart: true };
  }
  if (barrier.queueHeldByFailure !== undefined) {
    return { queueHeld: true, queueHeldByFailure: barrier.queueHeldByFailure };
  }
  return { queueHeld: true };
}

export interface ResultOrderKey {
  readonly arrivalOrder: number;
  readonly originRequestedAtMs: number;
  readonly originOrdinal: number;
  readonly originRunId: string;
  readonly runOrdinal: number;
  readonly runId: string;
}

/**
 * Canonical arrival order matching ProjectionStore's SQL result queries: post-upgrade rows sort by
 * their positive `claimedOrder`/`resultArrivalOrder`; pre-upgrade rows sort at `0` by their origin
 * claim's `(requestedAt, ordinal, runId)` so wake creation never changes their place in line.
 */
export function compareResultOrderKey(left: ResultOrderKey, right: ResultOrderKey): number {
  return (
    left.arrivalOrder - right.arrivalOrder ||
    left.originRequestedAtMs - right.originRequestedAtMs ||
    left.originOrdinal - right.originOrdinal ||
    (left.originRunId < right.originRunId ? -1 : left.originRunId > right.originRunId ? 1 : 0) ||
    left.runOrdinal - right.runOrdinal ||
    (left.runId < right.runId ? -1 : left.runId > right.runId ? 1 : 0)
  );
}

export function claimResultOrderKey(claim: OrchestrationV2Run): ResultOrderKey {
  return {
    arrivalOrder: claim.delegatedCompletion?.delivery?.claimedOrder ?? 0,
    originRequestedAtMs: DateTime.toEpochMillis(claim.requestedAt),
    originOrdinal: claim.ordinal,
    originRunId: claim.id,
    runOrdinal: -1,
    runId: "",
  };
}

export function wakeResultOrderKey(
  run: OrchestrationV2Run,
  context?: {
    readonly runsById?: ReadonlyMap<RunId, OrchestrationV2Run>;
    readonly messagesById?: ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>;
  },
): ResultOrderKey {
  const arrivalOrder = run.resultArrivalOrder ?? 0;
  let origin = run;
  if (
    arrivalOrder === 0 &&
    context?.messagesById !== undefined &&
    context?.runsById !== undefined
  ) {
    const parentRunId = context.messagesById.get(run.userMessageId)?.delegatedCompletion
      ?.parentRunId;
    if (parentRunId !== undefined) {
      origin = context.runsById.get(parentRunId) ?? run;
    }
  }
  return {
    arrivalOrder,
    originRequestedAtMs: DateTime.toEpochMillis(origin.requestedAt),
    originOrdinal: origin.ordinal,
    originRunId: origin.id,
    runOrdinal: run.ordinal,
    runId: run.id,
  };
}

/**
 * Open claimed delegated completions whose wake run has not been created yet, in `O(R)`.
 * One its own chat keeps refusing is left out: it cannot use a seat, so nothing waits behind it.
 * Pass `ignoreMessageId` when dispatching that delivery's own wake run.
 */
export function eligiblePendingResultClaims(
  runs: ReadonlyArray<OrchestrationV2Run>,
  ignoreMessageId?: OrchestrationV2Run["userMessageId"],
): ReadonlyArray<OrchestrationV2Run> {
  const wakeMessageIds = new Set(runs.map((run) => run.userMessageId));
  return runs.filter((run) => {
    const delivery = run.delegatedCompletion?.delivery;
    return (
      run.delegatedCompletion?.disposition === "open" &&
      delivery !== null &&
      delivery !== undefined &&
      delivery.held === undefined &&
      run.providerThreadId !== null &&
      (ignoreMessageId === undefined || delivery.messageId !== ignoreMessageId) &&
      !wakeMessageIds.has(delivery.messageId)
    );
  });
}

/**
 * True while this chat has an open claimed delegated completion whose wake run has not been
 * created yet. Pass `ignoreMessageId` when dispatching that delivery's own wake run.
 */
export function hasEligiblePendingResultClaim(
  runs: ReadonlyArray<OrchestrationV2Run>,
  ignoreMessageId?: OrchestrationV2Run["userMessageId"],
): boolean {
  return eligiblePendingResultClaims(runs, ignoreMessageId).length > 0;
}

export function isSupersededResume(run: OrchestrationV2Run, latest: OrchestrationV2Run | null) {
  return (
    run.manualContinuationOfRunId !== undefined && run.manualContinuationOfRunId !== latest?.id
  );
}

/** A queued hold outside the repo-cap seat line (person/Stop, failure, or restart-cut turn). */
export function isActiveOffRepoCapHold(
  run: OrchestrationV2Run,
  latest: OrchestrationV2Run | null,
): boolean {
  return (
    run.status === "queued" &&
    run.queueHeld === true &&
    run.queueHeldByRepoCap !== true &&
    !isSupersededResume(run, latest)
  );
}

/**
 * The oldest eligible queued result on a chat in persisted arrival order (`resultArrivalOrder`,
 * falling back to `ordinal` / `requestedAt` / `id`), skipping superseded resumes.
 */
export function oldestQueuedResult(
  runs: ReadonlyArray<OrchestrationV2Run>,
  latest: OrchestrationV2Run | null,
  options?: {
    readonly messages?: OrchestrationV2ThreadProjection["messages"];
    readonly classifyAutomaticCompletions?: boolean;
  },
): OrchestrationV2Run | undefined {
  let oldest: OrchestrationV2Run | undefined;
  let oldestKey: ResultOrderKey | undefined;
  let completionMessageIds: ReadonlySet<MessageId> | undefined;
  let runsById: ReadonlyMap<RunId, OrchestrationV2Run> | undefined;
  let messagesById: ReadonlyMap<MessageId, OrchestrationV2ConversationMessage> | undefined;
  const classifyLegacy =
    options?.classifyAutomaticCompletions === true && options.messages !== undefined;
  for (const run of runs) {
    if (run.status !== "queued" || isSupersededResume(run, latest)) {
      continue;
    }
    let isResult = run.deliversResult === true;
    if (!isResult && classifyLegacy && options.messages !== undefined) {
      completionMessageIds ??= automaticCompletionMessageIdsOf(options.messages);
      isResult = completionMessageIds.has(run.userMessageId);
    }
    if (!isResult) continue;
    if (run.resultArrivalOrder === undefined && options?.messages !== undefined) {
      runsById ??= new Map(runs.map((candidate) => [candidate.id, candidate]));
      messagesById ??= new Map(options.messages.map((message) => [message.id, message]));
    }
    const runKey = wakeResultOrderKey(
      run,
      runsById === undefined || messagesById === undefined ? undefined : { runsById, messagesById },
    );
    if (oldestKey === undefined || compareResultOrderKey(runKey, oldestKey) < 0) {
      oldest = run;
      oldestKey = runKey;
    }
  }
  return oldest;
}

export function queuedRunsInDeliveryOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<OrchestrationV2Run> {
  const automaticCompletionMessageIds = automaticCompletionMessageIdsOf(projection.messages);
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
