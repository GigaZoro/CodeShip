import { isReasoningEffortOption } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type AutoRouteDecision,
  isDelegatedAppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProviderModel } from "@t3tools/contracts/provider";
import {
  modelPicksEqual,
  modelSelectionsEqual,
  withLegacyOptionSelections,
  withModelSelectionOptions,
} from "@t3tools/shared/model";
import { autoModelEffort } from "@t3tools/shared/serverSettings";

import { typedByPersonInClient } from "./CommandPolicy.ts";

/** Work where a wrong answer costs most, or that usually needs long reasoning. */
const HARD_WORK = new RegExp(
  `\\b(?:${[
    "architect\\w*",
    "redesign\\w*",
    "rewrit(?:e|ing)",
    "migrat\\w*",
    "(?:in)?secur\\w*",
    "vulnerab\\w*",
    "exploit\\w*",
    "hack(?:s|ed|ers?|ing)?",
    "breach\\w*",
    "leak\\w*",
    "auth",
    "authenticat\\w*",
    "authoriz\\w*",
    "oauth",
    "credentials?",
    "secrets?",
    "passwords?",
    "passphrases?",
    "(?:api|private|signing)[ -]?keys?",
    "encrypt\\w*",
    "money",
    "payments?",
    "billing",
    "trad(?:es?|ing)",
    "wallets?",
    "funds",
    "prod",
    "production",
    "incidents?",
    "outages?",
    "data[ -]loss",
    "corrupt\\w*",
    "wip(?:e\\w*|ing)",
    "force[ -]push\\w*",
    "destructive\\w*",
    "irreversibl\\w*",
    "race conditions?",
    "deadlocks?",
    "concurrency",
    "intermittent\\w*",
    "flak(?:y|iness)",
    "root[ -]causes?",
  ].join("|")})\\b`,
  "i",
);

type TurnMessage = Pick<
  OrchestrationV2ConversationMessage,
  "createdBy" | "creationSource" | "scheduledTaskId" | "text" | "context"
>;

/**
 * Whether the owner typed a message that asks for hard or risky work, by its own words. Any other
 * message leaves the effort alone, in every language, as do agents, schedules and guests.
 */
export const asksForHardWork = (message: TurnMessage): boolean =>
  typedByPersonInClient(message) &&
  message.context?.guest === undefined &&
  HARD_WORK.test(message.text);

type OptionDescriptors = NonNullable<ServerProviderModel["capabilities"]>["optionDescriptors"];

const MAX_EFFORT_LABEL_LENGTH = 64;

/** The label of the effort in `options`, as the model names it. */
export function routeEffort(
  descriptors: OptionDescriptors,
  options: ModelSelection["options"],
): Pick<AutoRouteDecision, "effort"> {
  const selector = descriptors?.find(isReasoningEffortOption);
  const chosen = options?.find(({ id }) => id === selector?.id)?.value;
  const effort = selector?.options.find(({ id }) => id === chosen)?.label;
  return effort && effort.length <= MAX_EFFORT_LABEL_LENGTH ? { effort } : {};
}

/** What hard work takes on `model`, or nothing when `picks` name its effort. */
export function hardWorkEffort(
  model: ServerProviderModel,
  picks: ModelSelection["options"],
): Pick<AutoRouteDecision, "hardWork"> {
  const descriptors = model.capabilities?.optionDescriptors;
  const selector = descriptors?.find(isReasoningEffortOption);
  const picked = withLegacyOptionSelections(descriptors, picks);
  if (selector && picked?.some(({ id }) => id === selector.id)) return {};
  const option = autoModelEffort(model, "frontier");
  return { hardWork: option ? { option, ...routeEffort(descriptors, [option]) } : {} };
}

/** `decision` at the effort for hard work. Undefined when that effort is not Auto's to raise. */
export function raisedRoute(decision: AutoRouteDecision): AutoRouteDecision | undefined {
  const { hardWork, ...route } = decision;
  if (!hardWork) return undefined;
  const raisedFrom = route.selection;
  const { option, effort } = hardWork;
  // The chat still counts as raised, so a model with efforts that it moves to starts at the top one.
  if (!option) return { ...route, raisedFrom };
  const { effort: _usual, ...unnamed } = route;
  const others = (raisedFrom.options ?? []).filter(({ id }) => id !== option.id);
  return {
    ...unnamed,
    ...(effort !== undefined && { effort }),
    selection: { ...raisedFrom, options: [option, ...others] },
    raisedFrom,
  };
}

type Chat = {
  readonly thread: Pick<OrchestrationV2ThreadProjection["thread"], "autoRouteOwnerRunId">;
  readonly runs: readonly Pick<
    OrchestrationV2ThreadProjection["runs"][number],
    "id" | "autoRoute"
  >[];
};

/** The decision an Auto chat runs on. */
export const chatRoute = ({ thread, runs }: Chat): AutoRouteDecision | undefined =>
  runs.find(({ id }) => id === thread.autoRouteOwnerRunId)?.autoRoute;

/**
 * `selection` at the effort Auto chose, where it has the raised one of `route`. Accounts are
 * compared by it: the turn is raised again where it lands, by what that account's model offers.
 */
export function withoutRaise(
  selection: ModelSelection,
  route: AutoRouteDecision | null | undefined,
): ModelSelection {
  return route?.raisedFrom &&
    modelSelectionsEqual(
      withModelSelectionOptions(route.selection, selection.options),
      route.selection,
    )
    ? withModelSelectionOptions(selection, route.raisedFrom.options)
    : selection;
}

/**
 * The route a turn starts on when its message, or the chat it moves, asks for hard work. A
 * delegated chat keeps the effort its parent's record holds.
 */
export function raiseRoute(
  { thread, runs }: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  decision: AutoRouteDecision,
  message: TurnMessage | undefined,
): AutoRouteDecision | undefined {
  if (isDelegatedAppThread(thread)) return undefined;
  return chatRoute({ thread, runs })?.raisedFrom || (message && asksForHardWork(message))
    ? raisedRoute(decision)
    : undefined;
}

/**
 * What a message that stays on the chat's route runs on, when it was sent or queued before that
 * route was raised. Its old selection would otherwise match no decision.
 */
export function followsRaise(chat: Chat, selection: ModelSelection): ModelSelection {
  const route = chatRoute(chat);
  return route?.raisedFrom && modelPicksEqual(route.raisedFrom, selection)
    ? route.selection
    : selection;
}
