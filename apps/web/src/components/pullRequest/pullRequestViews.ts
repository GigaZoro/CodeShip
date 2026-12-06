import { msg, type Message } from "~/i18n";
import type {
  PullRequestChecksState,
  PullRequestMergeability,
  PullRequestReviewDecision,
  PullRequestState,
} from "@t3tools/contracts";

export type PullRequestView = "needs-action" | "reviewing" | "all";

export const DEFAULT_PULL_REQUEST_VIEW: PullRequestView = "needs-action";

export const PULL_REQUEST_VIEW_OPTIONS: ReadonlyArray<{
  readonly value: PullRequestView;
  readonly label: Message;
}> = [
  { value: "needs-action", label: msg("Needs action") },
  { value: "reviewing", label: msg("Reviewing") },
  { value: "all", label: msg("All") },
];

/** The list row and the opened pull request both carry these, each with its own gaps. */
export interface PullRequestActionInput {
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  readonly mergeability: PullRequestMergeability;
  readonly checksState?: PullRequestChecksState | null | undefined;
  readonly reviewDecision?: PullRequestReviewDecision | null | undefined;
}

export type PullRequestActionState = "failing-checks" | "conflicts" | "changes-requested" | "ready";

/**
 * The one thing an open pull request is waiting on its author or merger for, or null while it
 * waits on others. Order matters: a red build is fixed before a conflict is resolved, because
 * resolving can restart the checks, and both come before review feedback and the merge.
 */
export function pullRequestActionState(
  input: PullRequestActionInput,
): PullRequestActionState | null {
  if (input.state !== "open") return null;
  if (input.checksState === "failing") return "failing-checks";
  if (input.mergeability === "conflicting") return "conflicts";
  if (input.reviewDecision === "changes-requested") return "changes-requested";
  // No review decision means the branch requires none, so green checks are enough.
  const reviewed = input.reviewDecision === "approved" || input.reviewDecision == null;
  if (!input.isDraft && input.mergeability === "mergeable" && input.checksState === "passing") {
    return reviewed ? "ready" : null;
  }
  return null;
}

/**
 * States whose primary action is a thread, not the header's merge controls; those controls then
 * step back so the header shows one primary action.
 */
export function threadOwnsPrimaryAction(
  state: PullRequestActionState | null,
): state is "failing-checks" | "changes-requested" {
  return state === "failing-checks" || state === "changes-requested";
}

/**
 * Reviewing is the open pull requests the host asked the viewer to review. The list already
 * carries that as `viewerReviewRequested`, the same signal as the Reviewing involvement filter,
 * so the two agree; the view only adds that finished pull requests no longer wait on a review.
 */
export function matchesPullRequestView(
  entry: PullRequestActionInput & { readonly viewerReviewRequested: boolean },
  view: PullRequestView,
): boolean {
  switch (view) {
    case "needs-action":
      return pullRequestActionState(entry) !== null;
    case "reviewing":
      return entry.state === "open" && entry.viewerReviewRequested;
    case "all":
      return true;
  }
}

export type PullRequestViewCounts = Record<PullRequestView, number>;

export function countPullRequestViews(
  entries: ReadonlyArray<PullRequestActionInput & { readonly viewerReviewRequested: boolean }>,
): PullRequestViewCounts {
  const counts: PullRequestViewCounts = { "needs-action": 0, reviewing: 0, all: 0 };
  for (const entry of entries) {
    for (const { value } of PULL_REQUEST_VIEW_OPTIONS) {
      if (matchesPullRequestView(entry, value)) counts[value] += 1;
    }
  }
  return counts;
}

/** Keeps the groups' own order and drops the ones the view leaves empty. */
export function filterPullRequestGroupsByView<
  Entry extends PullRequestActionInput & { readonly viewerReviewRequested: boolean },
  Group extends { readonly entries: ReadonlyArray<Entry> },
>(groups: ReadonlyArray<Group>, view: PullRequestView): ReadonlyArray<Group> {
  if (view === "all") return groups;
  return groups
    .map((group) => ({
      ...group,
      entries: group.entries.filter((entry) => matchesPullRequestView(entry, view)),
    }))
    .filter((group) => group.entries.length > 0);
}
