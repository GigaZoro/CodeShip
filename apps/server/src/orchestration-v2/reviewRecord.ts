import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2OpeningTurn,
  OrchestrationV2ReviewOutcome,
  OrchestrationV2ReviewSubject,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2SubagentReview,
  OrchestrationV2UnrecordedReview,
} from "@t3tools/contracts/orchestrationV2";
import {
  DELEGATED_REBASE_REVIEW_ROUND,
  DELEGATED_REVIEW_ROUND_LIMIT,
  isOrchestrationV2WorkActive,
  OrchestrationV2ReviewTargetProblem,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpReviewRecord } from "@t3tools/contracts/orchestratorMcp";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Digest is effectful; these review helpers stay plain functions.
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ProjectionReviewRound } from "./ProjectionStore.ts";
import { outputRequestProblem } from "./runOutput.ts";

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

/** The verdict a pinned review's task asks its reviewer to submit, when its text can ask for one. */
export function verdictRequest(subject: OrchestrationV2ReviewSubject, task: string) {
  const schema = reviewVerdictSchema(subject);
  return outputRequestProblem(schema, { text: task }) === null ? schema : undefined;
}

/**
 * A review placed in its round, with the note the server added to its task. Its subject, which a
 * verdict is recorded for, is kept only when the task asks for that verdict.
 */
export function withReviewEvidence(
  placed: OrchestrationV2SubagentReview | undefined,
  evidence: Pick<OrchestrationV2SubagentReview, "subject" | "serverNote"> | undefined,
  task: string,
) {
  const { subject } = evidence ?? {};
  const verdictSchema = subject === undefined ? undefined : verdictRequest(subject, task);
  const review =
    placed === undefined || evidence === undefined
      ? placed
      : {
          ...placed,
          serverNote: evidence.serverNote,
          ...(verdictSchema === undefined ? {} : { subject }),
        };
  return { review, verdictSchema };
}

const decodeTargetedSubmission = Schema.decodeUnknownOption(
  Schema.Struct({ verdict: Schema.Literals(SUBMITTED_VERDICTS), head: Schema.String }),
  { onExcessProperty: "error" },
);

/** Everything in a reviewer's thread that the reviewer did not write. */
export interface ReviewerThread {
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "id" | "text" | "attachments" | "context">
  >;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id">>;
  readonly attempts: ReadonlyArray<Pick<OrchestrationV2RunAttempt, "id" | "reason">>;
  readonly runtimeRequests: ReadonlyArray<
    Pick<OrchestrationV2RuntimeRequest, "answers" | "feedback">
  >;
}

/** How a reviewer's instruction is compared across machines without sending it back. */
export const instructionDigest = (text: string) =>
  NodeCrypto.createHash("sha256").update(text).digest("hex");

/**
 * How the reviewer answered, when its first turn is all that happened in its thread. A later turn's
 * verdict could be about another request, so which turns are harmless is never judged. A `retry`
 * attempt is no later turn: the provider refused the start before the instruction was sent.
 */
export function openingTurnOf(input: {
  readonly thread: ReviewerThread;
  readonly isInstruction: (message: ReviewerThread["messages"][number]) => boolean;
  /** What the run the task ends on gave `t3_submit_output`. */
  readonly output: OrchestrationV2Run["output"];
  readonly reviewer: OrchestrationV2ReviewOutcome["reviewer"];
}): OrchestrationV2OpeningTurn | undefined {
  const { thread } = input;
  const [instruction, ...others] = thread.messages;
  if (
    new Set(thread.runs.map((run) => run.id)).size !== 1 ||
    new Set(thread.attempts.flatMap((attempt) => (attempt.reason === "retry" ? [] : [attempt.id])))
      .size !== 1 ||
    others.length !== 0 ||
    instruction === undefined ||
    !input.isInstruction(instruction) ||
    instruction.attachments.length !== 0 ||
    instruction.context !== undefined ||
    thread.runtimeRequests.some(
      (request) => request.answers !== undefined || request.feedback !== undefined,
    )
  ) {
    return undefined;
  }
  // A result that reached the completed run may or may not be there when it is read.
  const submitted = input.output?.afterRunEnded === true ? undefined : input.output?.value;
  return submitted === undefined
    ? { reviewer: input.reviewer }
    : { submitted, reviewer: input.reviewer };
}

/**
 * A review task with its answer judged, in the write that ends it. A verdict is recorded only for a
 * pinned commit that was reviewed in one turn; a task that ends any other way drops an earlier one.
 */
export function withReviewOutcome(
  task: OrchestrationV2Subagent,
  answer?: OrchestrationV2OpeningTurn,
  interruption?: OrchestrationV2UnrecordedReview,
): OrchestrationV2Subagent {
  if (task.review === undefined) return task;
  const { outcome: _outcome, unrecorded: _unrecorded, ...review } = task.review;
  const { subject } = review;
  if (subject === undefined) return { ...task, review };
  if (task.status !== "completed" || answer === undefined || interruption !== undefined) {
    const reason =
      task.status === "failed" || task.status === "interrupted" || task.status === "cancelled"
        ? task.status
        : "unverified_turn";
    const unrecorded: OrchestrationV2UnrecordedReview = interruption ?? {
      reason,
      cause: "unknown",
    };
    return { ...task, review: { ...review, unrecorded } };
  }
  const submission =
    subject.path === undefined
      ? decodeSubmission(answer.submitted)
      : decodeTargetedSubmission(answer.submitted).pipe(
          Option.filter((result) => result.head === subject.head),
        );
  const verdict = Option.isSome(submission) ? submission.value.verdict : "unstated";
  return { ...task, review: { ...review, outcome: { verdict, reviewer: answer.reviewer } } };
}

/** Older servers only wrote the outcome, so its absence is meaningful once a pinned task completed. */
export function unrecordedReview(task: {
  readonly status: string;
  readonly review?: OrchestrationV2SubagentReview | undefined;
}): OrchestrationV2UnrecordedReview | undefined {
  const review = task.review;
  if (review?.subject === undefined || review.outcome !== undefined) return undefined;
  return (
    review.unrecorded ??
    (task.status === "completed" ? { reason: "legacy_unknown", cause: "unknown" } : undefined)
  );
}

/** Restart retries a pinned review round allows; one more server interruption spends it. */
export const FREE_REVIEW_INTERRUPTIONS = 2;

function targetProblemText(reason: OrchestrationV2ReviewTargetProblem, head: string) {
  switch (reason) {
    case "target_head_moved":
      return `The review target HEAD moved from ${head}.`;
    case "target_dirty":
      return "The review target has uncommitted tracked changes.";
    case "target_status_unverified":
      return "Unable to verify tracked changes in the review target checkout.";
    case "target_head_unverified":
      return "Unable to verify HEAD in the review target checkout.";
  }
}

const freshReview =
  "Verify the intended commit and clean checkout before starting a fresh review with delegate_task and a new clientRequestId.";

export function reviewTargetRefusal(
  reason: OrchestrationV2ReviewTargetProblem,
  head: string,
  audience: "reviewer" | "coordinator" = "reviewer",
) {
  const next =
    audience === "coordinator"
      ? `${freshReview} If you cannot start one, report the reason in your final message.`
      : "Do not retry. Report the reason in your final message.";
  return `${targetProblemText(reason, head)} No verdict can be recorded for this target. ${next}`;
}

const isTargetProblem = Schema.is(OrchestrationV2ReviewTargetProblem);

export function reviewRetryHint(unrecorded: OrchestrationV2UnrecordedReview, head: string) {
  if (isTargetProblem(unrecorded.reason)) {
    return `Review verdict unrecorded. ${targetProblemText(unrecorded.reason, head)} ${freshReview}`;
  }
  return `Review verdict unrecorded (${unrecorded.reason}). Start a fresh review with delegate_task on ${head} using a new clientRequestId.`;
}

/**
 * A review task's round in its parent thread. Reviewers started before the latest round has a
 * completed review join it; a new part (the change re-planned or split) starts at round 1, and
 * reviewers of that part named with the same reason before it is answered join it. Past the
 * round limit it is refused with the latest round, which `placeRebaseReview` then judges.
 */
export function placeReviewRound(
  latest: ProjectionReviewRound | null,
  newPartReason: string | undefined,
): { readonly part: number; readonly round: number } | { readonly refused: ProjectionReviewRound } {
  if (latest === null) return { part: 1, round: 1 };
  const joins =
    !latest.answered &&
    (newPartReason === undefined || (latest.round === 1 && latest.newPartReason === newPartReason));
  const place = joins
    ? { part: latest.part, round: latest.round }
    : newPartReason === undefined
      ? { part: latest.part, round: latest.round + 1 }
      : { part: latest.part + 1, round: 1 };
  return place.round > DELEGATED_REVIEW_ROUND_LIMIT ? { refused: latest } : place;
}

type RoundTask = Pick<OrchestrationV2Subagent, "review" | "status">;

/**
 * The commit a part's last regular round approved, as it was reviewed: every review of that round
 * finished, and every verdict it recorded approves this one commit. A round with a finding, a
 * review still running, or no recorded verdict has none.
 */
export function approvedLastRound(
  tasks: ReadonlyArray<RoundTask>,
  part: number,
): OrchestrationV2ReviewSubject | undefined {
  const round = tasks.filter(
    ({ review }) => review?.part === part && review.round === DELEGATED_REVIEW_ROUND_LIMIT,
  );
  if (round.some(({ status }) => isOrchestrationV2WorkActive(status))) return undefined;
  const verdicts = round.flatMap(({ review }) =>
    review?.subject !== undefined &&
    review.outcome !== undefined &&
    review.outcome.verdict !== "unstated"
      ? [{ subject: review.subject, verdict: review.outcome.verdict }]
      : [],
  );
  const [first] = verdicts;
  if (
    first === undefined ||
    !verdicts.every(
      ({ subject, verdict }) => verdict === "approved" && subject.head === first.subject.head,
    )
  ) {
    return undefined;
  }
  const withBase = verdicts.filter(({ subject }) => subject.base !== undefined);
  const bases = new Set(withBase.map(({ subject }) => subject.base));
  if (bases.size > 1) return undefined;
  return withBase[0]?.subject ?? first.subject;
}

export const REBASE_REVIEW_REFUSALS = ["not_approved", "unverified", "used"] as const;
export type RebaseReviewRefusal = (typeof REBASE_REVIEW_REFUSALS)[number];

/**
 * Where a review goes once its part has used its regular rounds (review rule 8): after an approved
 * last round, one review of the approved commit rebased onto a later base, as the delegate tool
 * verified it in git. Another reviewer of that commit joins it until it is answered.
 */
export function placeRebaseReview(input: {
  readonly latest: ProjectionReviewRound;
  readonly tasks: ReadonlyArray<RoundTask>;
  /** The commit the review targets, even when unpinned. */
  readonly head: string | undefined;
  /** The pinned commit a verdict will be recorded for, when the review can record one. */
  readonly pinnedHead: string | undefined;
  readonly rebase: { readonly approvedHead: string; readonly head: string } | undefined;
}):
  | { readonly part: number; readonly round: number }
  | { readonly refused: RebaseReviewRefusal; readonly approvedHead?: string } {
  const { latest, tasks, head, pinnedHead, rebase } = input;
  const approved = approvedLastRound(tasks, latest.part);
  if (approved === undefined) return { refused: "not_approved" };
  const verified =
    rebase !== undefined &&
    pinnedHead !== undefined &&
    rebase.approvedHead === approved.head &&
    rebase.head === pinnedHead &&
    pinnedHead !== approved.head &&
    (head === undefined || head === pinnedHead);
  const place = { part: latest.part, round: DELEGATED_REBASE_REVIEW_ROUND };
  if (latest.round < DELEGATED_REBASE_REVIEW_ROUND) {
    return verified ? place : { refused: "unverified", approvedHead: approved.head };
  }
  const openRebaseRound = !latest.answered && latest.round === DELEGATED_REBASE_REVIEW_ROUND;
  const matchesOpenCommit = (candidate: string | undefined) =>
    candidate === undefined ||
    tasks.every(({ review }) => {
      if (review?.part !== latest.part || review.round !== latest.round) return true;
      return (review.subject?.head ?? review.head) === candidate;
    });
  if (openRebaseRound) {
    if (verified && matchesOpenCommit(pinnedHead)) return place;
    if (matchesOpenCommit(head) && matchesOpenCommit(pinnedHead)) {
      return { refused: "unverified", approvedHead: approved.head };
    }
  }
  return { refused: "used", approvedHead: approved.head };
}

/** Only a task with a verified subject can appear in `t3_review_records`. */
export function reviewRecordOf(task: OrchestrationV2Subagent): OrchestratorMcpReviewRecord[] {
  const review = task.review;
  const unrecorded = unrecordedReview(task);
  if (!review?.subject || task.completedAt === null || (!review.outcome && !unrecorded)) return [];
  return [
    {
      taskId: task.id,
      threadId: task.threadId,
      reviewerThreadId: task.childThreadId ?? task.remoteChild?.threadId ?? null,
      ...(task.remoteChild === undefined
        ? {}
        : { reviewerEnvironmentId: task.remoteChild.environmentId }),
      head: review.subject.head,
      base: review.subject.base ?? null,
      tree: review.subject.tree ?? null,
      branch: review.subject.branch ?? null,
      verdict: review.outcome?.verdict ?? null,
      reviewer: review.outcome?.reviewer ?? null,
      ...(unrecorded === undefined ? {} : { unrecorded }),
      part: review.part,
      round: review.round,
      completedAt: DateTime.formatIso(task.completedAt),
    },
  ];
}
