import type { ProjectionSettlementCandidate } from "./ProjectionStore.ts";

export type AgentStartedSettlementBlocker =
  | "not-agent-started"
  | "delegated"
  | "person-wrote"
  | "child-thread"
  | "not-completed"
  | "pending-scheduled-work"
  | "rollback-failed"
  | "scheduled-follow-up"
  | "launched-chat-unfinished";

export type AgentStartedSettlementThread = Pick<
  ProjectionSettlementCandidate,
  | "startedByScheduledTask"
  | "launchedFrom"
  | "delegatedFrom"
  | "latestUserAuthoredMessageAt"
  | "lineage"
  | "status"
  | "hasPendingScheduledWork"
  | "rollbackFailure"
  | "hasScheduledFollowUp"
  | "hasUnfinishedLaunchedChat"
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
  // Another server owns a delegated task's outcome and settles it through its result.
  if (thread.delegatedFrom !== undefined) blockers.push("delegated");
  if (thread.latestUserAuthoredMessageAt !== null) blockers.push("person-wrote");
  if (thread.lineage.parentThreadId !== null) blockers.push("child-thread");
  if (thread.status !== "completed") blockers.push("not-completed");
  if (thread.hasPendingScheduledWork) blockers.push("pending-scheduled-work");
  if (thread.rollbackFailure != null) blockers.push("rollback-failed");
  if (thread.hasScheduledFollowUp) blockers.push("scheduled-follow-up");
  if (thread.hasUnfinishedLaunchedChat) blockers.push("launched-chat-unfinished");
  return blockers;
}
