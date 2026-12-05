import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ReviewOutcome,
  OrchestrationV2ReviewVerdict,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpReviewRecord } from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";

const VERDICTS: Record<string, OrchestrationV2ReviewVerdict> = {
  approved: "approved",
  approve: "approved",
  changes_required: "changes_required",
  changes_requested: "changes_required",
  request_changes: "changes_required",
  not_approved: "changes_required",
  blocked: "blocked",
};

// The whole line, unquoted: "approved after fixes" and "> Verdict: approved" state nothing.
const VERDICT_LINE = /^(?:#+ )?[*_`]*verdict[*_`]*\s*:[\s*_`]*([a-z_]+)[\s*_`.]*$/i;
const VERDICT_MENTION = /verdict[*_`]*\s*:[\s*_`]*([a-z_]+)/gi;

const verdictNamed = (word: string | undefined) => {
  const name = word?.toLowerCase();
  return name !== undefined && Object.hasOwn(VERDICTS, name) ? VERDICTS[name] : undefined;
};

/**
 * The verdict a reviewer's report ends with. Anything else is `unstated`, as is a report that names
 * another verdict anywhere or ends inside a code block, so a quoted or hedged one never approves.
 */
export function reviewVerdict(report: string): OrchestrationV2ReviewVerdict {
  const last = report.trimEnd().split("\n").at(-1)!;
  const verdict = verdictNamed(last.match(VERDICT_LINE)?.[1]);
  if (verdict === undefined || report.split("```").length % 2 === 0) return "unstated";
  const disputed = Array.from(report.matchAll(VERDICT_MENTION), (match) =>
    verdictNamed(match[1]),
  ).some((named) => named !== undefined && named !== verdict);
  return disputed ? "unstated" : verdict;
}

/**
 * A review task with its outcome recorded, in the write that ends it. Only a completed review of a
 * pinned commit has one, so a task that ends any other way also drops an earlier one. Nor does one
 * whose reviewer was told more than its task: that answer may be about other work.
 */
export function withReviewOutcome(
  task: OrchestrationV2Subagent,
  instructions: ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "createdBy">>,
  reviewer: OrchestrationV2ReviewOutcome["reviewer"],
): OrchestrationV2Subagent {
  if (task.review === undefined) return task;
  const { outcome: _earlier, ...review } = task.review;
  const askedOnce = instructions.filter((message) => message.createdBy !== "system").length === 1;
  if (task.status !== "completed" || task.result === null || !review.subject || !askedOnce) {
    return { ...task, review };
  }
  return {
    ...task,
    review: { ...review, outcome: { verdict: reviewVerdict(task.result), reviewer } },
  };
}

/** A task with a recorded outcome as `t3_review_records` reports it; none for any other task. */
export function reviewRecordOf(task: OrchestrationV2Subagent): OrchestratorMcpReviewRecord[] {
  const review = task.review;
  if (!review?.outcome || !review.subject || task.completedAt === null) return [];
  return [
    {
      taskId: task.id,
      threadId: task.threadId,
      reviewerThreadId: task.childThreadId,
      head: review.subject.head,
      base: review.subject.base ?? null,
      tree: review.subject.tree ?? null,
      branch: review.subject.branch ?? null,
      verdict: review.outcome.verdict,
      reviewer: review.outcome.reviewer,
      part: review.part,
      round: review.round,
      completedAt: DateTime.formatIso(task.completedAt),
    },
  ];
}
