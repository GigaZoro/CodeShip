import type {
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

// The whole line: "approved after fixes" is not an approval.
const VERDICT_LINE = /^[\s>#*_`]*verdict[*_`]*\s*:[\s*_`]*([a-z_]+)[\s*_`.]*$/i;

/** Prepended to a result whose provider ran another model than the one asked for. */
const EXECUTED_MODEL_NOTE = /^Requested model [^\n]*\n\n/;

/**
 * The verdict a reviewer's report states on its last or first line. Anything else, two verdicts
 * that differ included, is `unstated`, so a quoted or hedged verdict never approves.
 */
export function reviewVerdict(report: string): OrchestrationV2ReviewVerdict {
  const lines = report
    .replace(EXECUTED_MODEL_NOTE, "")
    .split("\n")
    .filter((line) => line.trim() !== "");
  const stated = new Set(
    [lines[0], lines.at(-1)].flatMap((line) => {
      const word = line?.match(VERDICT_LINE)?.[1]?.toLowerCase();
      return word === undefined ? [] : [VERDICTS[word] ?? "unstated"];
    }),
  );
  const [verdict] = stated;
  return stated.size === 1 && verdict !== undefined ? verdict : "unstated";
}

/**
 * A review task with its outcome recorded, in the write that ends it. Only a completed review of a
 * known commit has one, so a task that ends any other way also drops an earlier one.
 */
export function withReviewOutcome(
  task: OrchestrationV2Subagent,
  reviewer: OrchestrationV2ReviewOutcome["reviewer"],
): OrchestrationV2Subagent {
  if (task.review === undefined) return task;
  const { outcome: _earlier, ...review } = task.review;
  if (task.status !== "completed" || task.result === null || review.head === undefined) {
    return { ...task, review };
  }
  return {
    ...task,
    review: {
      ...review,
      outcome: { verdict: reviewVerdict(task.result), reviewer },
    },
  };
}

/** A task with a recorded outcome as `t3_review_records` reports it; none for any other task. */
export function reviewRecordOf(task: OrchestrationV2Subagent): OrchestratorMcpReviewRecord[] {
  const review = task.review;
  if (review?.outcome === undefined || review.head === undefined || task.completedAt === null) {
    return [];
  }
  return [
    {
      taskId: task.id,
      threadId: task.threadId,
      reviewerThreadId: task.childThreadId,
      head: review.head,
      base: review.base ?? null,
      tree: review.tree ?? null,
      branch: review.branch ?? null,
      uncommitted: review.uncommitted ?? false,
      verdict: review.outcome.verdict,
      reviewer: review.outcome.reviewer,
      part: review.part,
      round: review.round,
      completedAt: DateTime.formatIso(task.completedAt),
    },
  ];
}
