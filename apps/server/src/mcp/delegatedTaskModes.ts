import {
  isReasoningEffortOption,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
} from "@t3tools/contracts/model";
import type { DelegatedTaskRole } from "@t3tools/contracts/delegatedTaskRole";
import type { ReviewCarryDecision } from "./reviewCarryForward.ts";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DELEGATED_REBASE_REVIEW_ROUND,
  DELEGATED_REVIEW_ROUND_LIMIT,
  type OrchestrationV2DelegatedReviewRequest,
  type OrchestrationV2SubagentReview,
  type OrchestrationV2UnrecordedReview,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpInteractionMode,
  type OrchestratorMcpRuntimeMode,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { markdownCodeSpan } from "@t3tools/shared/markdownStandalone";
import {
  optionSelectionProblem,
  withLegacyOptionSelections,
  withLegacyThinkingLevelOption,
} from "@t3tools/shared/model";
import { ACP_SESSION_MODE_OPTION_ID } from "@t3tools/provider-acp/server/sessionConfig";
import * as Effect from "effect/Effect";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- delegateTaskInputProblem stays pure so the mcp-tool-use eval runs T3's own check; the server's Path service is node:path.
import * as NodePath from "node:path";

import {
  type RebaseReviewRefusal,
  reviewRetryHint,
  reviewVerdictSchema,
} from "../orchestration-v2/reviewRecord.ts";
import { outputRequestProblem } from "../orchestration-v2/runOutput.ts";

/** How much a runtime mode allows, narrowest first. */
export function runtimeModeRank(mode: RuntimeMode): number {
  switch (mode) {
    case "approval-required":
      return 0;
    case "auto-accept-edits":
      return 1;
    case "auto":
      return 2;
    case "full-access":
      return 3;
  }
}

/** How much an interaction mode allows: plan, then default. */
export function interactionModeRank(mode: ProviderInteractionMode): number {
  return mode === "plan" ? 0 : 1;
}

/**
 * The mode a child runs at: the one asked for, never broader than its parent's.
 * An inherited mode the target provider does not offer steps down to the
 * broadest one it does; an explicitly requested one is refused instead.
 */
export function resolveRuntimeMode(
  parentMode: RuntimeMode,
  requested: OrchestratorMcpRuntimeMode | undefined,
  target?: {
    readonly modelSelection: ModelSelection;
    readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
  },
): Effect.Effect<RuntimeMode, OrchestratorMcpFailure> {
  const inherited = requested === undefined || requested === "inherit";
  const resolved = inherited ? parentMode : requested;
  if (runtimeModeRank(resolved) > runtimeModeRank(parentMode)) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "runtime_mode_escalation_denied",
        message: `Child runtime mode ${resolved} is broader than parent mode ${parentMode}.`,
      }),
    );
  }
  const supported = target?.supportedRuntimeModes;
  if (supported === undefined || supported.length === 0 || supported.includes(resolved)) {
    return Effect.succeed(resolved);
  }
  if (!inherited) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Provider ${target?.modelSelection.instanceId} does not offer runtime mode ${resolved}, so it would run as approval-required. Use one of: ${supported.join(", ")}.`,
      }),
    );
  }
  return Effect.succeed(
    supported
      .filter((mode) => runtimeModeRank(mode) <= runtimeModeRank(resolved))
      .toSorted((left, right) => runtimeModeRank(right) - runtimeModeRank(left))[0] ??
      "approval-required",
  );
}

/** The same, for interaction modes. */
export function resolveInteractionMode(
  parentMode: ProviderInteractionMode,
  requested: OrchestratorMcpInteractionMode | undefined,
): Effect.Effect<ProviderInteractionMode, OrchestratorMcpFailure> {
  const resolved = requested === undefined || requested === "inherit" ? parentMode : requested;
  return interactionModeRank(resolved) > interactionModeRank(parentMode)
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "interaction_mode_escalation_denied",
          message: `Child interaction mode ${resolved} is broader than parent mode ${parentMode}.`,
        }),
      )
    : Effect.succeed(resolved);
}

/** Yields the model a slug or alias names; a provider that lists no models accepts any slug. */
export const findAdvertisedModel = (provider: ServerProvider, model: string) =>
  provider.models.find((candidate) => candidate.slug === model) ??
  provider.models.find((candidate) =>
    candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
  );

/** The slug a provider lists for a model named by slug or alias, or the name as given. */
export const advertisedSlug = (provider: ServerProvider | undefined, model: string) =>
  (provider === undefined ? undefined : findAdvertisedModel(provider, model))?.slug ?? model;

/** Skip checks without descriptors; reject duplicate IDs because consumers disagree on precedence. */
function invalidOptionSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.id)) {
      problems.push(`Option ${selection.id} was specified more than once.`);
      continue;
    }
    seen.add(selection.id);
    if (descriptors === undefined) continue;
    const problem = optionSelectionProblem(selection, descriptors);
    if (problem !== undefined) problems.push(problem);
  }
  return problems;
}

/**
 * The options without each inherited one the model cannot run: one it does not offer, or a repeat
 * of an id already kept. `inheritedIds` names the inherited ids.
 */
function withoutUnrunnableInherited(
  options: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
  inheritedIds: ReadonlySet<string>,
): ReadonlyArray<ProviderOptionSelection> {
  const kept = new Set<string>();
  return options.filter((option) => {
    if (!inheritedIds.has(option.id)) return true;
    if (kept.has(option.id) || invalidOptionSelections([option], descriptors).length > 0)
      return false;
    kept.add(option.id);
    return true;
  });
}

function remapInheritedOptionIds(
  raw: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
  inheritedIds: ReadonlySet<string>,
): ReadonlySet<string> {
  const renamed = withLegacyThinkingLevelOption(descriptors ?? [], raw);
  const remapped = new Set(inheritedIds);
  for (let i = 0; i < raw.length; i++) {
    const before = raw[i];
    const after = renamed[i];
    if (before && after && before.id !== after.id && inheritedIds.has(before.id)) {
      remapped.add(after.id);
    }
  }
  return remapped;
}

/**
 * The options as the model runs them. Each must be one the model offers, except those with an id
 * in `inheritedIds`, which came from a parent rather than the caller: withoutUnrunnableInherited
 * drops those the model cannot run.
 */
export function requireOfferedOptions(
  selection: {
    readonly instanceId: string;
    readonly model: string;
    readonly options?: ReadonlyArray<ProviderOptionSelection> | undefined;
  },
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
  inheritedIds?: ReadonlySet<string>,
): Effect.Effect<ReadonlyArray<ProviderOptionSelection> | undefined, OrchestratorMcpFailure> {
  const named = withLegacyOptionSelections(descriptors ?? [], selection.options) ?? undefined;
  const effectiveInheritedIds =
    inheritedIds === undefined || selection.options === undefined || named === undefined
      ? inheritedIds
      : remapInheritedOptionIds(selection.options, descriptors, inheritedIds);
  const options =
    effectiveInheritedIds === undefined || named === undefined
      ? named
      : withoutUnrunnableInherited(named, descriptors, effectiveInheritedIds);
  const invalid = invalidOptionSelections(options ?? [], descriptors);
  return invalid.length === 0
    ? Effect.succeed(options)
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Model ${selection.model} on provider ${selection.instanceId} rejected options: ${invalid.join(" ")}`,
        }),
      );
}

/** A child's options: each given one replaces the inherited one with its id, and [] clears them. */
export function overrideOptions(
  inherited: ReadonlyArray<ProviderOptionSelection> | undefined,
  given: ReadonlyArray<ProviderOptionSelection> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (given === undefined) return inherited;
  if (given.length === 0) return [];
  const selections = new Map((inherited ?? []).map((selection) => [selection.id, selection]));
  for (const selection of given) selections.set(selection.id, selection);
  return [...selections.values()];
}

/** True for the option that sets an agent's own session mode. */
const isAgentModePick = (
  selection: ProviderOptionSelection,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
) =>
  // The adapter applies the synthetic mode id whether or not the probe advertised it.
  selection.id === ACP_SESSION_MODE_OPTION_ID ||
  descriptors.some((descriptor) => descriptor.id === selection.id && descriptor.role === "mode");

/**
 * An agent's own session mode can skip the approvals a runtime mode asks for, and T3 cannot rank
 * it against one. So only a full-access caller may pick one. `held` is the selection the caller
 * already runs with or the thread already has; repeating it grants nothing new.
 */
export function refuseAgentModePick(input: {
  readonly callerRuntimeMode: RuntimeMode;
  readonly picked: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly held: ReadonlyArray<ProviderOptionSelection> | undefined;
}): Effect.Effect<void, OrchestratorMcpFailure> {
  if (input.callerRuntimeMode === "full-access") return Effect.void;
  const pick = input.picked?.find(
    (selection) =>
      isAgentModePick(selection, input.descriptors) &&
      !input.held?.some((held) => held.id === selection.id && held.value === selection.value),
  );
  return pick === undefined
    ? Effect.void
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "runtime_mode_escalation_denied",
          message: `Option ${pick.id} sets the agent's own mode, which T3 cannot hold to ${input.callerRuntimeMode}. Only a full-access caller may set it; leave it out.`,
        }),
      );
}

/** `options` without the agent's own mode, for work that starts where only full access may pick one. */
export const withoutAgentModePicks = (
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ProviderOptionSelection> | undefined =>
  options?.filter((selection) => !isAgentModePick(selection, descriptors));

/** Every option a provider instance advertises, across its models. */
export const providerOptionDescriptors = (
  provider:
    | {
        readonly models: ReadonlyArray<{
          readonly capabilities?:
            | { readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor> | undefined }
            | null
            | undefined;
        }>;
      }
    | undefined,
): ReadonlyArray<ProviderOptionDescriptor> =>
  provider?.models.flatMap((model) => model.capabilities?.optionDescriptors ?? []) ?? [];

export function delegatedTaskRolePreference({
  role,
  target,
}: Pick<OrchestratorMcpDelegateTaskInput, "role" | "target">) {
  if (
    target?.providerInstanceId !== undefined ||
    target?.driverKind !== undefined ||
    target?.model !== undefined
  ) {
    return undefined;
  }
  return role ?? "general";
}

/** The task as its child receives it, with the role the caller asked for. */
export function taskPrompt(input: OrchestratorMcpDelegateTaskInput): string {
  return input.role === undefined || input.role === "general"
    ? input.task
    : `Act as the ${input.role} sub-agent for this task.\n\n${input.task}`;
}

/**
 * Why T3 refuses a delegate_task from its input alone, before it reads any task, or null when it
 * does not. `remote` says the task targets a linked environment.
 */
export function delegateTaskInputProblem(
  input: OrchestratorMcpDelegateTaskInput,
  remote: boolean,
): string | null {
  const { reviewTarget, worktreeCommit } = input;
  if (worktreeCommit !== undefined && input.isolation !== "worktree")
    return 'worktreeCommit requires isolation "worktree".';
  if (worktreeCommit !== undefined && reviewTarget !== undefined)
    return "Pass either worktreeCommit or reviewTarget.";
  if (reviewTarget !== undefined) {
    if (!NodePath.isAbsolute(reviewTarget.path))
      return "reviewTarget.path must be an absolute checkout path.";
    if (remote || typeof input.isolation === "object")
      return "reviewTarget requires a review on this machine with shared or worktree isolation.";
    const outputProblem = outputRequestProblem(reviewVerdictSchema(reviewTarget), {
      text: input.task,
    });
    if (outputProblem !== null) return outputProblem;
  }
  return input.auto === true && namesProvider(input.target)
    ? "Pass auto:true or a target provider or model, not both."
    : null;
}

/** The refusal of a retry whose worktree commit or destination differs from its accepted task's. */
export const WORKTREE_TARGET_REUSED_MESSAGE =
  "This clientRequestId was accepted with a different worktree commit or destination. Use a new clientRequestId.";

/** The refusal of a retry that asks for assignment isolation on a task accepted in another environment. */
export const REMOTE_ASSIGNMENT_ISOLATION_REUSED_MESSAGE =
  "This clientRequestId was accepted as a task in another environment, where assignment isolation does not run. Use a new clientRequestId.";

/** The refusal of a retry whose assignment isolation differs from its accepted local task's. */
export const ASSIGNMENT_ISOLATION_REUSED_MESSAGE =
  "This clientRequestId was accepted with different isolation. Use a new clientRequestId for a different task.";

/** The refusal of a target whose driverKind is not the driver of the instance it names. */
export const driverMismatchMessage = (instanceId: string, driver: string, requested: string) =>
  `Provider instance ${instanceId} uses driver ${driver}, not ${requested}.`;

/** Whether a delegate_task target picks its provider or model rather than leaving that to Auto. */
export function namesProvider(target: OrchestratorMcpDelegateTaskInput["target"]): boolean {
  return (
    target?.model !== undefined ||
    target?.driverKind !== undefined ||
    target?.providerInstanceId !== undefined
  );
}

/** What a task asks of its parent's review count: a review task counts, others must not ask. */
export function reviewRequest(
  input: OrchestratorMcpDelegateTaskInput,
): Effect.Effect<OrchestrationV2DelegatedReviewRequest | undefined, OrchestratorMcpFailure> {
  if (input.role === "review") {
    return Effect.succeed(
      input.newReviewPart === undefined ? {} : { newPartReason: input.newReviewPart },
    );
  }
  const reviewOption = input.reviewTarget === undefined ? "newReviewPart" : "reviewTarget";
  return input.newReviewPart === undefined && input.reviewTarget === undefined
    ? Effect.undefined
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `${reviewOption} applies only to role "review".`,
        }),
      );
}

const NEW_REVIEW_PART_RETRY =
  "If the change was re-planned or split since its last review, retry in this turn, before you reply: call `delegate_task` again with `newReviewPart`, one line saying how. That review starts round 1 of a new part.";

/** The refusal of a review past its part's regular rounds, quoting the review rule it enforces. */
export function reviewRoundLimitFailure(
  refused: {
    readonly part: number;
    readonly rounds: number;
    readonly workKey?: string | undefined;
    readonly rebaseRefusal: RebaseReviewRefusal;
    readonly approvedHead?: string | undefined;
  },
  /** What the delegate tool's git check found wrong with the review as a rebase review. */
  rebaseProblem?: string,
): OrchestratorMcpFailure {
  const part = refused.part === 1 ? "this change" : `part ${refused.part} of this change`;
  const approved = refused.approvedHead ?? "a commit";
  const owner = refused.workKey ?? "this chat";
  const message =
    refused.rebaseRefusal === "unverified"
      ? [
          `Review round ${DELEGATED_REBASE_REVIEW_ROUND} refused: round ${DELEGATED_REVIEW_ROUND_LIMIT} of ${part} approved ${approved}, so the one review left is of that change rebased onto a later base, and this review is not one${rebaseProblem === undefined ? "." : `: ${rebaseProblem}`}`,
          'Start it in this environment on the rebased commit, pinned with `worktreeCommit`, `reviewTarget` or isolation "worktree", so the server can check the rebase in git.',
          NEW_REVIEW_PART_RETRY,
        ]
      : refused.rebaseRefusal === "used"
        ? [
            `Review refused: ${owner} already started the one rebase review of ${part} after round ${DELEGATED_REVIEW_ROUND_LIMIT} approved ${approved}.`,
            NEW_REVIEW_PART_RETRY,
            'If not, review rule 8 (~/.agents/rules/review.md) applies: "A second rebase review in that slot and a fourth fix round are refused."',
          ]
        : [
            `Review round ${refused.rounds + 1} refused: ${owner} already ran ${refused.rounds} review rounds of ${part}. Only one rebase review may follow, after round ${DELEGATED_REVIEW_ROUND_LIMIT} approved one commit: every review of that round finished, and each verdict a pinned reviewer recorded approves that commit.`,
            NEW_REVIEW_PART_RETRY,
            'If not, review rule 8 (~/.agents/rules/review.md) applies: "When round 3 still finds a Critical or Major finding, stop the fix loop, re-plan or split the change, and report why."',
          ];
  return new OrchestratorMcpFailure({ code: "review_round_limit", message: message.join("\n") });
}

/** How a result reports the review's round and which work owns it. */
export function reviewRoundText(
  review: OrchestrationV2SubagentReview | undefined,
  workKey?: string,
): string | undefined {
  if (review === undefined) return undefined;
  const scope = workKey === undefined ? "in this chat" : `for ${workKey}`;
  const part = review.part === 1 ? "" : ` (part ${review.part})`;
  if (review.round === DELEGATED_REBASE_REVIEW_ROUND) {
    return `Rebase review ${scope}${part}: the one review after round ${DELEGATED_REVIEW_ROUND_LIMIT} approved the change. If it finds a blocking defect, re-plan or split the change instead of starting another.`;
  }
  const next =
    review.round < DELEGATED_REVIEW_ROUND_LIMIT
      ? " A next round is a new `delegate_task`; its reviewer does not see this round, so restate the findings in its task."
      : " The last one: if it still finds a blocking defect, re-plan or split the change instead of starting another.";
  return `Review round ${review.round} of ${DELEGATED_REVIEW_ROUND_LIMIT} ${scope}${part}.${next}`;
}

/** What a review task's results say about its round: an unrecorded verdict says how to retry. */
export function reviewRoundFields(
  review: OrchestrationV2SubagentReview | undefined,
  unrecorded: OrchestrationV2UnrecordedReview | undefined,
  head: string | undefined,
  workKey?: string,
) {
  const round = reviewRoundText(review, workKey);
  if (!round) return {};
  return unrecorded && head
    ? { reviewUnrecorded: unrecorded, reviewRound: `${round} ${reviewRetryHint(unrecorded, head)}` }
    : { reviewRound: round };
}

/** Efforts a role may run at, best first; the first one the model offers wins. */
const ROLE_EFFORT_PREFERENCE: Record<DelegatedTaskRole, ReadonlyArray<string>> = {
  research: ["low", "minimal", "medium"],
  test: ["low", "minimal", "medium"],
  implementation: ["medium", "low", "high"],
  design: ["medium", "low", "high"],
  general: ["medium", "low", "high"],
  review: ["high", "medium", "xhigh"],
};

/**
 * An omitted effort would run the child on the coordinator's, often the top one, so a child whose
 * target names no effort gets its role's. A model without an effort control is left alone.
 */
export function withRoleEffort(input: {
  readonly role: DelegatedTaskRole | undefined;
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined;
  readonly options: ReadonlyArray<ProviderOptionSelection> | undefined;
}): ReadonlyArray<ProviderOptionSelection> | undefined {
  const descriptor = input.descriptors?.find(isReasoningEffortOption);
  if (descriptor === undefined) return input.options;
  const choice = ROLE_EFFORT_PREFERENCE[input.role ?? "general"].find((id) =>
    descriptor.options.some((option) => option.id === id),
  );
  if (choice === undefined) return input.options;
  return overrideOptions(input.options, [{ id: descriptor.id, value: choice }]);
}

/** The refusal of a review that would only repeat an answered round on the same change. */
export function reviewUnchangedFailure(input: {
  readonly round: number;
  readonly reviewed: string;
  readonly head: string;
  readonly rebased: boolean;
  readonly childThreadId: string | null;
}): Effect.Effect<never, OrchestratorMcpFailure> {
  const where =
    input.childThreadId === null ? "" : ` Its answer is in thread ${input.childThreadId}.`;
  return Effect.fail(
    new OrchestratorMcpFailure({
      code: "review_unchanged",
      message: [
        input.rebased
          ? `No review started: ${input.head} is ${input.reviewed} rebased. Every commit has a patch-equivalent twin, and no file main changed since is touched, imported or imported by the change.`
          : `No review started: HEAD is still ${input.reviewed}, which review round ${input.round} already covered.`,
        `Round ${input.round}'s outcome stands.${where} Nothing here proves CI is green on this commit: check that before relying on it.`,
        "Push a change, or call with `newReviewPart` if the change was re-planned or split, to review again.",
      ].join("\n"),
    }),
  );
}

/** What a later review round is told about the change since the round before it. */
export function reviewDeltaNote(
  decision: ReviewCarryDecision,
  reviewed: string,
  head: string,
): string {
  switch (decision.kind) {
    case "delta":
      return `\n\nA previous round reviewed ${reviewed}. Review only the delta: \`git diff ${reviewed}..${head}\`, and confirm earlier findings were fixed.`;
    case "interface":
      return `\n\nA previous round reviewed ${reviewed}, and the change is otherwise unchanged by the rebase, but main changed files it touches or shares imports with: ${decision.files.join(", ")}. Check only the interface between them.`;
    default:
      return "";
  }
}

/** What a reviewer with a verified subject is told, so the server can record its answer. */
export function reviewRecordNote(subject: {
  readonly head: string;
  readonly branch?: string | undefined;
  readonly path?: string | undefined;
  readonly pinnedWorktree?: true | undefined;
}): string {
  const branch = subject.branch === undefined ? "" : ` (branch ${subject.branch})`;
  const pinned = `Your checkout was created at commit ${subject.head}${branch}, and your verdict is recorded for it.`;
  const checkout =
    subject.path === undefined
      ? pinned
      : (subject.pinnedWorktree
          ? `${pinned} This is the requested HEAD of ${markdownCodeSpan(subject.path)}. Review the committed tree in your own checkout.`
          : `Review the full committed change at ${subject.head}${branch} in checkout ${markdownCodeSpan(subject.path)}. Use that checkout explicitly and read the commit by ID.`) +
        ' Verify the commit you reviewed and include its full ID as "head" in your submission.';
  return `\n\n[T3 review record] ${checkout} Submit the verdict with \`t3_submit_output\` before your first turn ends. Report your findings in your final message. Only the first uninterrupted turn counts. Avoid commands or subagents that need a later wake. A restart, extra message or answered question requires a fresh review. Submit \`blocked\` if you were asked to review a different commit or could not review all of this change.`;
}

/** Whether a stored task prompt is this request's: a review's may also hold the server's notes. */
export function isSameTaskPrompt(
  stored: {
    readonly prompt: string;
    readonly review?: OrchestrationV2SubagentReview | undefined;
  },
  input: OrchestratorMcpDelegateTaskInput,
): boolean {
  return (
    stored.prompt === taskPrompt(input) + (stored.review?.serverNote ?? "") &&
    isSameReviewTarget(stored.review?.subject, input.reviewTarget)
  );
}

export function isSameReviewTarget(
  subject: OrchestrationV2SubagentReview["subject"],
  target: OrchestratorMcpDelegateTaskInput["reviewTarget"],
): boolean {
  return subject?.path === target?.path && (target === undefined || subject?.head === target.head);
}
