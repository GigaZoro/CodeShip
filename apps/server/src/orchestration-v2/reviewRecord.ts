import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ReviewOutcome,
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
  /** The run the task ends on, with what it gave `t3_submit_output`. */
  readonly answeringRun: Pick<OrchestrationV2Run, "output" | "completedAt">;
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
 * What the run submitted while it was running. A submission still on its way when the run ends is
 * accepted by the run, but whether the parent sees it depends on timing, so it is never a verdict.
 */
function submittedInTime({ output, completedAt }: ReviewAnswer["answeringRun"]): unknown {
  if (output === undefined || completedAt === null) return undefined;
  return Date.parse(output.submittedAt) <= DateTime.toEpochMillis(completedAt)
    ? output.value
    : undefined;
}

/**
 * Whether a task left a verdict about its commit: a later review may be refused as a repeat of it,
 * or narrowed to what changed since. A blocked, unstated or unrecorded one answered nothing.
 */
export function hasRecordedVerdict(task: OrchestrationV2Subagent): boolean {
  const verdict = task.review?.outcome?.verdict;
  return verdict === "approved" || verdict === "changes_required";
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
  if (
    task.status !== "completed" ||
    review.subject === undefined ||
    answer === undefined ||
    !answeredInOneTurn(task, answer)
  ) {
    return { ...task, review };
  }
  const verdict = Option.match(decodeSubmission(submittedInTime(answer.answeringRun)), {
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
