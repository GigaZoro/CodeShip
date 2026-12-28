import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { limitRecoveryDeclined, snoozeHoldsStop } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

import type { ProjectionLimitRecoveryCandidate } from "./ProjectionStore.ts";
import { restartHeldBySnooze } from "./RestartBackgroundNote.ts";

/**
 * Who continues a stopped run without the person asking: network and overload recovery, usage-limit
 * recovery, restart continuation, another agent's resume such as Chat Doctor's, and the chat's
 * delegator continuing its own delegate.
 */
export type ResumeOrigin = "automatic" | "usage_limit" | "restart" | "external_agent" | "delegator";

export const RESUME_REFUSAL_REASONS = [
  "closed",
  "stopped",
  "review",
  "scope_taken",
  "branch_moved",
] as const;
export type ResumeRefusalReason = (typeof RESUME_REFUSAL_REASONS)[number];

export interface ResumeFacts {
  readonly origin: ResumeOrigin;
  readonly runId: RunId;
  readonly thread: Pick<
    OrchestrationV2AppThread,
    "archivedAt" | "deletedAt" | "settledOverride" | "snoozedUntil" | "snoozedAt" | "limitRecovery"
  >;
  readonly nowMs: number;
  /** When the run ended, if it has. */
  readonly stoppedAt: DateTime.Utc | null;
  /** A Stop that reached the run: a person's or an agent's, or only a run guard's own. */
  readonly stopRequest: "stop" | "guard" | null;
  readonly failureClass: string | undefined;
  /** The resume would add a turn to a pinned review, whose verdict only its first turn can give. */
  readonly pinnedReview: boolean;
  /** A newer thread launched under this thread's scopeKey: the claim on its work moved there. */
  readonly scopeTakenBy: ThreadId | null;
  /** The thread's own worktree branch moved after the run stopped. */
  readonly branchMove: { readonly branch: string; readonly head: string } | null;
}

export type ResumeVerdict =
  | { readonly kind: "admit" }
  | { readonly kind: "snoozed" }
  | { readonly kind: "refuse"; readonly reason: ResumeRefusalReason; readonly detail: string };

function snoozedSinceStop({ thread, stoppedAt }: ResumeFacts): boolean {
  return (
    thread.snoozedAt != null &&
    stoppedAt !== null &&
    !DateTime.isLessThan(thread.snoozedAt, stoppedAt)
  );
}

function snoozeHolds(facts: ResumeFacts): boolean {
  const { thread, runId, nowMs } = facts;
  switch (facts.origin) {
    case "restart":
      return restartHeldBySnooze(thread, DateTime.makeUnsafe(nowMs));
    // Its delivery checks the snooze itself, since a held delivery re-arms the recovery for the wake.
    case "usage_limit":
      return false;
    // A snooze that hid the busy chat does not hold a resume after a lost connection; one the
    // person set once the run had stopped does.
    case "automatic":
      return (
        snoozeHoldsStop(thread, runId, nowMs) &&
        (facts.failureClass !== "transport_error" || snoozedSinceStop(facts))
      );
    case "external_agent":
    case "delegator":
      return snoozeHoldsStop(thread, runId, nowMs);
  }
}

/**
 * The run of a thread a usage limit stopped, or its provider holds until the reset, while the
 * thread still waits on the account that ran it; null when nothing may continue it automatically.
 * Recovery and the limit notice both ask here, with the candidate the store reads for recovery.
 */
export function waitingRunId(
  thread: ProjectionLimitRecoveryCandidate,
  nowMs: number,
): RunId | null {
  if (
    (thread.status !== "failed" &&
      (thread.status !== "running" || thread.heldAttemptId === undefined)) ||
    thread.lastErrorClass !== "usage_limit" ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null ||
    // A Stop or turning auto-resume off keeps the thread until the person continues it.
    thread.latestRunId === null ||
    thread.latestRunStopRequested === true ||
    limitRecoveryDeclined(thread.limitRecovery, thread.latestRunId) ||
    thread.latestRunProviderInstanceId !== thread.providerInstanceId ||
    snoozeHoldsStop(thread, thread.latestRunId, nowMs)
  )
    return null;
  return thread.latestRunId;
}

/**
 * Whether a stopped run may continue without the person. Every automatic resumer asks this one
 * question, so each refuses for the same reasons. A guard's own interrupt is left to its abort
 * recovery lease, which only an agent's resume takes.
 */
export function resumeVerdict(facts: ResumeFacts): ResumeVerdict {
  const { thread, origin } = facts;
  const askedByAgent = origin === "external_agent" || origin === "delegator";
  // A usage-limit recovery carries the Stop in its own arm: a Stop turns its auto-resume off, and
  // only the person turns it back on afterwards, which must outlast the run's old Stop marker.
  const stopHolds =
    origin !== "usage_limit" &&
    (facts.stopRequest === "stop" || (facts.stopRequest === "guard" && !askedByAgent));
  // The delegating chat owns its delegate's work, so it may reopen the delegate after a settle.
  if (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    (thread.settledOverride === "settled" && origin !== "delegator")
  )
    return {
      kind: "refuse",
      reason: "closed",
      detail: "The thread is archived, deleted or settled, so its stopped run stays stopped.",
    };
  if (stopHolds || limitRecoveryDeclined(thread.limitRecovery, facts.runId))
    return {
      kind: "refuse",
      reason: "stopped",
      detail:
        "The run was stopped, or its automatic continuation was turned off, so it waits for a person.",
    };
  if (facts.pinnedReview)
    return {
      kind: "refuse",
      reason: "review",
      detail:
        "This run reviews one commit, and a second turn could not record its verdict. Start a new review instead.",
    };
  if (facts.scopeTakenBy !== null)
    return {
      kind: "refuse",
      reason: "scope_taken",
      detail: `Thread ${facts.scopeTakenBy} was launched later for the same scope key and holds its work now, so this run is not resumed.`,
    };
  if (facts.branchMove !== null)
    return {
      kind: "refuse",
      reason: "branch_moved",
      detail: `Branch ${facts.branchMove.branch} moved to ${facts.branchMove.head.slice(0, 12)} after this run stopped, so the run is not resumed on top of changes it did not make.`,
    };
  if (snoozeHolds(facts)) return { kind: "snoozed" };
  return { kind: "admit" };
}
