import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ReviewOutcome,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpReviewRecord } from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const SUBMITTED_VERDICTS = ["approved", "changes_required", "blocked"] as const;

/** Asked of a pinned reviewer's run: the verdict is data it submits, never read from its report. */
export const REVIEW_VERDICT_SCHEMA = {
  type: "object",
  properties: { verdict: { type: "string", enum: [...SUBMITTED_VERDICTS] } },
  required: ["verdict"],
  additionalProperties: false,
};

const decodeSubmission = Schema.decodeUnknownOption(
  Schema.Struct({ verdict: Schema.Literals(SUBMITTED_VERDICTS) }),
);

/** How a completed reviewer answered: what it was told, and what the answering run submitted. */
export interface ReviewAnswer {
  readonly instructions: ReadonlyArray<
    Pick<
      OrchestrationV2ConversationMessage,
      "id" | "createdBy" | "text" | "attachments" | "context"
    >
  >;
  readonly instructionId: OrchestrationV2ConversationMessage["id"];
  /** The value the run gave `t3_submit_output`, absent when it gave none. */
  readonly submitted: unknown;
  readonly reviewer: OrchestrationV2ReviewOutcome["reviewer"];
}

/**
 * A review task with its answer judged, in the write that ends it. A verdict is recorded only for a
 * pinned commit, from the run that answered the task's own unedited instruction; a task that ends
 * any other way drops an earlier one.
 */
export function withReviewOutcome(
  task: OrchestrationV2Subagent,
  answer?: ReviewAnswer,
): OrchestrationV2Subagent {
  if (task.review === undefined) return task;
  const { outcome: _outcome, ...review } = task.review;
  const asked = answer?.instructions.filter((message) => message.createdBy !== "system");
  const instruction = asked?.length === 1 ? asked[0] : undefined;
  if (
    task.status !== "completed" ||
    review.subject === undefined ||
    answer === undefined ||
    instruction === undefined ||
    instruction.id !== answer.instructionId ||
    instruction.text !== task.prompt ||
    instruction.attachments.length > 0 ||
    instruction.context !== undefined
  ) {
    return { ...task, review };
  }
  const verdict = Option.match(decodeSubmission(answer.submitted), {
    onNone: () => "unstated" as const,
    onSome: (submission) => submission.verdict,
  });
  return { ...task, review: { ...review, outcome: { verdict, reviewer: answer.reviewer } } };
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
