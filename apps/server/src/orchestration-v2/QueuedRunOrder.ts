import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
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
): boolean {
  return (
    run.deliversResult === true ||
    (classifyAutomaticCompletions && isAutomaticCompletionRun(projection, run))
  );
}

/**
 * True while this chat has an open claimed delegated completion whose wake run has not been
 * created yet. Pass `ignoreMessageId` when dispatching that delivery's own wake run.
 */
export function hasEligiblePendingResultClaim(
  runs: ReadonlyArray<OrchestrationV2Run>,
  ignoreMessageId?: OrchestrationV2Run["userMessageId"],
): boolean {
  return runs.some((run) => {
    const delivery = run.delegatedCompletion?.delivery;
    if (
      run.delegatedCompletion?.disposition !== "open" ||
      delivery === null ||
      delivery === undefined ||
      run.providerThreadId === null ||
      (ignoreMessageId !== undefined && delivery.messageId === ignoreMessageId)
    ) {
      return false;
    }
    return !runs.some((wake) => wake.userMessageId === delivery.messageId);
  });
}

export function isSupersededResume(run: OrchestrationV2Run, latest: OrchestrationV2Run | null) {
  return (
    run.manualContinuationOfRunId !== undefined && run.manualContinuationOfRunId !== latest?.id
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
  const projection =
    options?.messages === undefined ? undefined : { runs, messages: options.messages };
  for (const run of runs) {
    const isResult =
      projection === undefined
        ? run.deliversResult === true
        : isResultDeliveryRun(projection, run, options?.classifyAutomaticCompletions === true);
    if (run.status !== "queued" || !isResult || isSupersededResume(run, latest)) {
      continue;
    }
    const runOrder = run.resultArrivalOrder ?? 0;
    const oldestOrder = oldest?.resultArrivalOrder ?? 0;
    if (
      oldest === undefined ||
      runOrder < oldestOrder ||
      (runOrder === oldestOrder &&
        (run.ordinal < oldest.ordinal ||
          (run.ordinal === oldest.ordinal &&
            (DateTime.toEpochMillis(run.requestedAt) < DateTime.toEpochMillis(oldest.requestedAt) ||
              (DateTime.toEpochMillis(run.requestedAt) ===
                DateTime.toEpochMillis(oldest.requestedAt) &&
                run.id < oldest.id)))))
    ) {
      oldest = run;
    }
  }
  return oldest;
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
