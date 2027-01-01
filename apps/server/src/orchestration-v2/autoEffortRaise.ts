import type { RunId } from "@t3tools/contracts/baseSchemas";
import { isReasoningEffortOption } from "@t3tools/contracts/model";
import { type ModelSelection, statesAutoTier } from "@t3tools/contracts/modelSelection";
import type {
  AutoRouteDecision,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProviderModel } from "@t3tools/contracts/provider";
import type { ServerProvider } from "@t3tools/contracts/server";
import { modelPicksEqual, modelsBySlug, withLegacyOptionSelections } from "@t3tools/shared/model";
import { atTierEffort } from "@t3tools/shared/serverSettings";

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

/**
 * Whether a turn on `decision` starts at the effort for hard work. `chat` is the decision the chat
 * runs on, which hands its raise on when Auto moves the chat. A stated tier and a linked seat
 * already name their effort, and a delegated task keeps the one its parent's record holds.
 */
export const needsRaise = (
  decision: AutoRouteDecision,
  chat: AutoRouteDecision | undefined,
  message: TurnMessage | undefined,
): boolean =>
  decision.raisedFrom === undefined &&
  decision.linkedBinding === undefined &&
  decision.workClass !== "delegated" &&
  !statesAutoTier(decision.routingConstraints) &&
  (chat?.raisedFrom !== undefined || (message !== undefined && asksForHardWork(message)));

type OptionDescriptors = NonNullable<ServerProviderModel["capabilities"]>["optionDescriptors"];

const MAX_EFFORT_LABEL_LENGTH = 64;

/** The effort `selection` runs at, as its model names it. */
export function routeEffort(
  descriptors: OptionDescriptors,
  selection: ModelSelection,
): Pick<AutoRouteDecision, "effort"> {
  const selector = descriptors?.find(isReasoningEffortOption);
  const chosen = selection.options?.find(({ id }) => id === selector?.id)?.value;
  const effort = selector?.options.find(({ id }) => id === chosen)?.label;
  return effort && effort.length <= MAX_EFFORT_LABEL_LENGTH ? { effort } : {};
}

/**
 * `decision` at the effort for hard work, on the same account and model. Undefined when someone
 * picked its effort, or when the account no longer lists the model.
 */
export function raisedRoute(
  decision: AutoRouteDecision,
  providers: readonly ServerProvider[],
): AutoRouteDecision | undefined {
  const { effort: _effort, ...route } = decision;
  const account = providers.find(({ instanceId }) => instanceId === route.selection.instanceId);
  const model = modelsBySlug(account?.models ?? []).get(route.selection.model);
  if (!model) return undefined;
  const descriptors = model.capabilities?.optionDescriptors;
  const selector = descriptors?.find(isReasoningEffortOption);
  const picks = withLegacyOptionSelections(descriptors, route.requiredOptions);
  if (selector && picks?.some(({ id }) => id === selector.id)) return undefined;
  const selection = atTierEffort(model, route.selection, "frontier");
  return {
    ...route,
    ...routeEffort(descriptors, selection),
    selection,
    raisedFrom: route.selection,
  };
}

/**
 * What a message that stays on the chat's route runs on, when it was sent or queued before that
 * route was raised. Its old selection would otherwise match no decision.
 */
export function followsRaise(
  ownerId: RunId | undefined,
  selection: ModelSelection,
  runs: readonly Pick<OrchestrationV2Run, "id" | "autoRoute">[],
): ModelSelection {
  const route =
    ownerId === undefined ? undefined : runs.find(({ id }) => id === ownerId)?.autoRoute;
  return route?.raisedFrom && modelPicksEqual(route.raisedFrom, selection)
    ? route.selection
    : selection;
}
