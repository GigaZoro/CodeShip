import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import type { ProjectionSettlementCandidate } from "./ProjectionStore.ts";

/** A child in its parent's checkout leaves that checkout's unmerged work and settle action to it. */
export function sharesParentWorktree(
  thread: Pick<ProjectionSettlementCandidate, "lineage" | "worktreePath" | "parentWorktreePath">,
): boolean {
  return (
    thread.worktreePath !== null &&
    thread.worktreePath === thread.parentWorktreePath &&
    !isListedThreadLineage(thread.lineage)
  );
}

export type AgentStartedSettlementBlocker =
  | "not-agent-started"
  | "delegated"
  | "person-wrote"
  | "child-thread"
  | "not-completed"
  | "pending-scheduled-work"
  | "rollback-failed"
  | "scheduled-follow-up"
  | "launched-chat-active";

export type AgentStartedSettlementThread = Pick<
  ProjectionSettlementCandidate,
  | "startedByScheduledTask"
  | "launchedFrom"
  | "delegatedFrom"
  | "hasPersonWrittenMessage"
  | "lineage"
  | "status"
  | "hasPendingScheduledWork"
  | "rollbackFailure"
  | "hasScheduledFollowUp"
  | "hasActiveLaunchedChat"
>;

/**
 * Why a top-level chat that a scheduled task or another chat started may not settle on its own
 * yet. Empty means it finished cleanly, nothing waits on it, and no person ever wrote in it.
 */
export function agentStartedSettlementBlockers(
  thread: AgentStartedSettlementThread,
): ReadonlyArray<AgentStartedSettlementBlocker> {
  const blockers: Array<AgentStartedSettlementBlocker> = [];
  if (!thread.startedByScheduledTask && thread.launchedFrom === undefined) {
    blockers.push("not-agent-started");
  }
  // Another server owns a delegated task's outcome and settles it through its result. MCP-launched
  // threads store delegatedFrom: null, the same check isDelegatedAppThread makes.
  if (thread.delegatedFrom != null) blockers.push("delegated");
  if (thread.hasPersonWrittenMessage) blockers.push("person-wrote");
  if (thread.lineage.parentThreadId !== null) blockers.push("child-thread");
  if (thread.status !== "completed") blockers.push("not-completed");
  if (thread.hasPendingScheduledWork) blockers.push("pending-scheduled-work");
  if (thread.rollbackFailure != null) blockers.push("rollback-failed");
  if (thread.hasScheduledFollowUp) blockers.push("scheduled-follow-up");
  // A clean launched chat settles itself; one still active holds the chain above it.
  if (thread.hasActiveLaunchedChat) blockers.push("launched-chat-active");
  return blockers;
}

export type CancelledBeforeStartThread = AgentStartedSettlementThread &
  Pick<
    ProjectionSettlementCandidate,
    "latestRunStartedAt" | "hasExecutedRun" | "hasTurnItems" | "pullRequests"
  >;

/**
 * Whether a top-level chat started by an agent or scheduled task had its queued initial run
 * cancelled before any turn ever started, leaving zero executed runs, zero items, and nothing
 * waiting on it. Human-started drafts and threads that ran at least once never match.
 */
export function isCancelledBeforeStart(thread: CancelledBeforeStartThread): boolean {
  if (!thread.startedByScheduledTask && thread.launchedFrom === undefined) return false;
  if (thread.delegatedFrom != null) return false;
  if (thread.hasPersonWrittenMessage) return false;
  if (thread.lineage.parentThreadId !== null) return false;
  if (thread.status !== "cancelled") return false;
  if (thread.latestRunStartedAt !== null) return false;
  if (thread.hasExecutedRun) return false;
  if (thread.hasTurnItems) return false;
  if (thread.hasPendingScheduledWork) return false;
  if (thread.rollbackFailure != null) return false;
  if (thread.hasScheduledFollowUp) return false;
  if (thread.hasActiveLaunchedChat) return false;
  if ((thread.pullRequests ?? []).some((link) => link.watch !== undefined)) return false;
  return true;
}

type ParkableThreadState = Pick<
  ProjectionSettlementCandidate,
  | "status"
  | "rollbackFailure"
  | "lineage"
  | "worktreePath"
  | "parentWorktreePath"
  | "delegatedFrom"
  | "delegatorsDone"
  | "parentDone"
  | "parentActive"
  | "peerResultConfirmed"
  | "parentResultAt"
  | "latestRunId"
  | "latestRunCompletedAt"
  | "pullRequests"
>;

/**
 * Whether a subagent's parent holds the result of its latest run (with no newer run or watched PR).
 */
export function hasDeliveredParentResult(
  thread: Pick<
    ProjectionSettlementCandidate,
    | "lineage"
    | "parentResultAt"
    | "pullRequests"
    | "latestRunId"
    | "status"
    | "latestRunCompletedAt"
  >,
): boolean {
  if (thread.lineage.relationshipToParent !== "subagent" || thread.parentResultAt === null) {
    return false;
  }
  if ((thread.pullRequests ?? []).some((link) => link.watch !== undefined)) return false;
  if (thread.latestRunId === null) return true;
  return (
    thread.status === "completed" &&
    thread.latestRunCompletedAt != null &&
    DateTime.toEpochMillis(thread.latestRunCompletedAt) <=
      DateTime.toEpochMillis(thread.parentResultAt)
  );
}

/**
 * Whether a chat's own worktree may be parked: its latest run and rollback finished cleanly, a
 * remote delegator confirmed receipt of the completed run, and either the delegation chain above
 * is done or an open idle parent already holds the delivered result. Failed, interrupted,
 * cancelled, rolled-back, active, and failed-rollback chats stay active.
 */
export function isParkableThreadState(thread: ParkableThreadState): boolean {
  return (
    (thread.status === "idle" || thread.status === "completed") &&
    thread.rollbackFailure == null &&
    !sharesParentWorktree(thread) &&
    (thread.delegatedFrom == null || thread.peerResultConfirmed) &&
    (thread.delegatorsDone ||
      (!thread.parentDone && !thread.parentActive && hasDeliveredParentResult(thread)))
  );
}

type ArmedLimitRecoveryThread = Pick<
  ProjectionSettlementCandidate,
  "status" | "latestRunId" | "latestExecutedRunId" | "latestExecutedRunStatus" | "limitRecovery"
>;

/** Whether the latest executed run is a failed run with armed usage-limit auto-resume. */
export function hasArmedLimitRecovery(thread: ArmedLimitRecoveryThread): boolean {
  const runId =
    thread.latestExecutedRunId !== undefined ? thread.latestExecutedRunId : thread.latestRunId;
  const status =
    thread.latestExecutedRunStatus !== undefined ? thread.latestExecutedRunStatus : thread.status;
  return (
    status === "failed" &&
    runId !== null &&
    thread.limitRecovery?.autoResume === true &&
    thread.limitRecovery.runId === runId
  );
}
