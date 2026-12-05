import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ReviewOutcome,
  OrchestrationV2Run,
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

type ThreadMessage = Pick<
  OrchestrationV2ConversationMessage,
  | "id"
  | "runId"
  | "createdBy"
  | "creationSource"
  | "scheduledTaskId"
  | "text"
  | "attachments"
  | "context"
>;

/** A prompt the server wrote itself, such as a restart continuation or a wake: it asks nothing new. */
export function isServerPrompt(
  message: Pick<ThreadMessage, "createdBy" | "creationSource" | "scheduledTaskId">,
): boolean {
  if (message.createdBy === "system") return true;
  // A person's answer is relayed by the server too, and a scheduled prompt is someone's words.
  return (
    message.createdBy === "agent" &&
    message.creationSource === "server" &&
    message.scheduledTaskId === undefined
  );
}

/** How a completed reviewer answered: what its thread was told, and what the result run submitted. */
export interface ReviewAnswer {
  readonly messages: ReadonlyArray<ThreadMessage>;
  readonly runs: ReadonlyArray<
    Pick<
      OrchestrationV2Run,
      "id" | "status" | "startedAt" | "userMessageId" | "automaticContinuationOfRunId"
    >
  >;
  /** The value the run gave `t3_submit_output`, absent when it gave none. */
  readonly submitted: unknown;
  readonly reviewer: OrchestrationV2ReviewOutcome["reviewer"];
}

/**
 * A review task with its answer judged, in the write that ends it. A verdict is recorded only for a
 * pinned commit, from a thread that was given nothing but the task's own unedited instruction; a
 * task that ends any other way drops an earlier one.
 */
export function withReviewOutcome(
  task: OrchestrationV2Subagent,
  answer?: ReviewAnswer,
): OrchestrationV2Subagent {
  if (task.review === undefined) return task;
  const { outcome: _outcome, ...review } = task.review;
  // A queued message cancelled before its run started never reached the reviewer.
  const undelivered = new Set(
    answer?.runs
      .filter((run) => run.status === "cancelled" && run.startedAt === null)
      .map((run) => run.id),
  );
  // The server's own resume of a failed run is signed like a person's message.
  const resumes = new Set(
    answer?.runs
      .filter((run) => run.automaticContinuationOfRunId !== undefined)
      .map((run) => run.userMessageId),
  );
  const asked = answer?.messages.filter(
    (message) =>
      !isServerPrompt(message) &&
      !resumes.has(message.id) &&
      (message.runId === null || !undelivered.has(message.runId)),
  );
  const instruction = asked?.length === 1 ? asked[0] : undefined;
  if (
    task.status !== "completed" ||
    review.subject === undefined ||
    answer === undefined ||
    instruction === undefined ||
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
