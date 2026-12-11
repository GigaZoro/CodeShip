import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ReviewOutcome,
  OrchestrationV2ReviewSubject,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2RuntimeRequest,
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
  { onExcessProperty: "error" },
);

export function reviewVerdictSchema(subject: OrchestrationV2ReviewSubject) {
  if (subject.path === undefined) return REVIEW_VERDICT_SCHEMA;
  return {
    ...REVIEW_VERDICT_SCHEMA,
    properties: {
      ...REVIEW_VERDICT_SCHEMA.properties,
      head: { type: "string", enum: [subject.head] },
    },
    required: [...REVIEW_VERDICT_SCHEMA.required, "head"],
  };
}

const decodeTargetedSubmission = Schema.decodeUnknownOption(
  Schema.Struct({ verdict: Schema.Literals(SUBMITTED_VERDICTS), head: Schema.String }),
  { onExcessProperty: "error" },
);

/** How a completed reviewer answered: everything its thread holds, and what its run submitted. */
export interface ReviewAnswer {
  /** Every message in the reviewer's thread that the reviewer did not write. */
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "text" | "attachments" | "context">
  >;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id">>;
  readonly attempts: ReadonlyArray<Pick<OrchestrationV2RunAttempt, "id">>;
  readonly runtimeRequests: ReadonlyArray<
    Pick<OrchestrationV2RuntimeRequest, "answers" | "feedback">
  >;
  /** What the run the task ends on gave `t3_submit_output`. */
  readonly submitted: OrchestrationV2Run["output"];
  readonly reviewer: OrchestrationV2ReviewOutcome["reviewer"];
}

/**
 * The reviewer's first turn is the only thing that happened in its thread: one run, one attempt,
 * the task's unedited instruction and nothing anyone added to it. A verdict from any later turn
 * could be about another request or an unverified checkout, so which turns are harmless is never
 * judged.
 */
function answeredInOneTurn(task: OrchestrationV2Subagent, answer: ReviewAnswer): boolean {
  const [instruction, ...others] = answer.messages;
  return (
    new Set(answer.runs.map((run) => run.id)).size === 1 &&
    new Set(answer.attempts.map((attempt) => attempt.id)).size === 1 &&
    others.length === 0 &&
    instruction?.text === task.prompt &&
    instruction.attachments.length === 0 &&
    instruction.context === undefined &&
    answer.runtimeRequests.every(
      (request) => request.answers === undefined && request.feedback === undefined,
    )
  );
}

/**
 * A review task with its answer judged, in the write that ends it. A verdict is recorded only for a
 * pinned commit that was reviewed in one turn; a task that ends any other way drops an earlier one.
 */
export function withReviewOutcome(
  task: OrchestrationV2Subagent,
  answer?: ReviewAnswer,
): OrchestrationV2Subagent {
  if (task.review === undefined) return task;
  const { outcome: _outcome, ...review } = task.review;
  const { subject } = review;
  if (
    task.status !== "completed" ||
    subject === undefined ||
    answer === undefined ||
    !answeredInOneTurn(task, answer)
  ) {
    return { ...task, review };
  }
  // A result that reached the completed run may or may not be there when the parent reads it.
  const { submitted } = answer;
  const inTime = submitted?.afterRunEnded === true ? undefined : submitted?.value;
  const submission =
    subject.path === undefined
      ? decodeSubmission(inTime)
      : decodeTargetedSubmission(inTime).pipe(
          Option.filter((result) => result.head === subject.head),
        );
  const verdict = Option.isSome(submission) ? submission.value.verdict : "unstated";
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
