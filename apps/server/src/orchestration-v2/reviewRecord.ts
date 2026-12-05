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

// The whole line, plain or bold: code, quoting and "approved after fixes" state nothing.
const VERDICT_LINE =
  /^(?:#+ )?(?:\*\*)?verdict(?:\*\*)?\s*:(?:\*\*)?\s*([a-z_]+)(?:\*\*)?\.?(?:\*\*)?$/i;
const VERDICT_MENTION = /verdict[*_`]*\s*:[\s*_`]*([a-z_]+)/gi;
const FENCE = /^(\s*)(?:(?:[-*+]|\d+[.)])\s+)?(`{3,}|~{3,})(.*)$/;

const verdictNamed = (word: string | undefined) => {
  const name = word?.toLowerCase();
  return name !== undefined && Object.hasOwn(VERDICTS, name) ? VERDICTS[name] : undefined;
};

const endsInsideFence = (lines: ReadonlyArray<string>) => {
  let open: { readonly indent: number; readonly marker: string } | undefined;
  for (const line of lines) {
    const [, indent = "", marker, rest = ""] = line.match(FENCE) ?? [];
    if (marker === undefined) continue;
    if (open === undefined) open = { indent: indent.length, marker };
    else if (
      marker.startsWith(open.marker) &&
      rest.trim() === "" &&
      indent.length <= open.indent + 3
    )
      open = undefined;
  }
  return open !== undefined;
};

/** Markdown continues a quotation over the following lines until a blank one. */
const continuesQuote = (lines: ReadonlyArray<string>) =>
  lines
    .slice(lines.findLastIndex((line) => line.trim() === "") + 1)
    .some((line) => line.trimStart().startsWith(">"));

/**
 * The verdict a reviewer's report ends with. Anything else is `unstated`, as is a report that names
 * another verdict anywhere or ends inside code or a quotation, so a repeated one never approves.
 */
export function reviewVerdict(report: string): OrchestrationV2ReviewVerdict {
  const lines = report.trimEnd().split(/\r?\n/);
  const verdict = verdictNamed(lines.at(-1)!.match(VERDICT_LINE)?.[1]);
  const before = lines.slice(0, -1);
  if (verdict === undefined || endsInsideFence(before) || continuesQuote(before)) return "unstated";
  const disputed = Array.from(report.matchAll(VERDICT_MENTION), (match) =>
    verdictNamed(match[1]),
  ).some((named) => named !== undefined && named !== verdict);
  return disputed ? "unstated" : verdict;
}

/** How a completed reviewer answered: what it was told, and the run whose message answered. */
export interface ReviewAnswer {
  readonly instructions: ReadonlyArray<
    Pick<
      OrchestrationV2ConversationMessage,
      "id" | "createdBy" | "text" | "attachments" | "context"
    >
  >;
  readonly instructionId: OrchestrationV2ConversationMessage["id"];
  /** The run's own final assistant message; absent when it ended with a plan, a notice or nothing. */
  readonly message: string | undefined;
  readonly reviewer: OrchestrationV2ReviewOutcome["reviewer"];
}

/**
 * A review task with its answer judged, in the write that ends it. A verdict is recorded only for a
 * pinned commit, from the final message of the run that answered the task's own unedited
 * instruction; a task that ends any other way drops an earlier one. Any completed reviewer that
 * answered blocked is marked, so its round and commit stay unreviewed.
 */
export function withReviewOutcome(
  task: OrchestrationV2Subagent,
  answer?: ReviewAnswer,
): OrchestrationV2Subagent {
  if (task.review === undefined) return task;
  const { outcome: _outcome, blocked: _blocked, ...review } = task.review;
  if (task.status !== "completed" || task.result === null) return { ...task, review };
  const blocked = reviewVerdict(answer?.message ?? task.result) === "blocked";
  const asked = answer?.instructions.filter((message) => message.createdBy !== "system");
  const instruction = asked?.length === 1 ? asked[0] : undefined;
  const outcome =
    review.subject &&
    answer?.message !== undefined &&
    instruction !== undefined &&
    instruction.id === answer.instructionId &&
    instruction.text === task.prompt &&
    instruction.attachments.length === 0 &&
    instruction.context === undefined
      ? { verdict: reviewVerdict(answer.message), reviewer: answer.reviewer }
      : undefined;
  return {
    ...task,
    review: { ...review, ...(blocked ? { blocked } : {}), ...(outcome ? { outcome } : {}) },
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
