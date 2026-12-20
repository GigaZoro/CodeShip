import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

export function isAutomaticCompletionRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  return projection.messages.some(
    (message) => message.id === run.userMessageId && message.delegatedCompletion !== undefined,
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

// What a thread that has never started was asked to start with, which lives on its first message.
// Whichever message starts first takes it: one reordered ahead, or left after it was cancelled.
const unstartedLaunch = (runs: ReadonlyArray<OrchestrationV2Run>) =>
  runs.some((run) => run.startedAt !== null)
    ? []
    : runs.filter((run) => run.status === "queued" || run.status === "cancelled");

export function pendingWorkspacePreparation(
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run["workspacePreparation"] {
  return unstartedLaunch(runs).find((run) => run.workspacePreparation !== undefined)
    ?.workspacePreparation;
}

/** The memory wait an agent's launch asked for, which its thread's first start still keeps. */
export function pendingMemoryWait(
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run["memoryAdmission"] {
  return unstartedLaunch(runs).find(
    (run) => run.memoryAdmission !== undefined && run.memoryAdmission.admittedAt === undefined,
  )?.memoryAdmission;
}

/** Whether an agent's launch the cap held still needs a repository slot before anything starts. */
export function awaitsRepoCapLaunch(runs: ReadonlyArray<OrchestrationV2Run>): boolean {
  return unstartedLaunch(runs).some((run) => run.repoCapLaunch === true);
}

/** The workspace the run starts in: the launch's while the thread has never started, else none. */
export function withPendingWorkspacePreparation(
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
): OrchestrationV2Run {
  const { workspacePreparation: _own, ...rest } = run;
  const workspacePreparation = pendingWorkspacePreparation(runs);
  return workspacePreparation === undefined ? rest : { ...rest, workspacePreparation };
}

export function withPendingMemoryWait(
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
): OrchestrationV2Run {
  const memoryAdmission = run.memoryAdmission ?? pendingMemoryWait(runs);
  return memoryAdmission === undefined ? run : { ...run, memoryAdmission };
}
