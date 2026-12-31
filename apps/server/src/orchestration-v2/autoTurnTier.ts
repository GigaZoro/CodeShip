import { statesAutoTier, type AutoRouteConstraints } from "@t3tools/contracts/modelSelection";
import type {
  AutoRouteDecision,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import { pickedModelOptions } from "@t3tools/shared/model";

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

/**
 * Whether the owner typed a message that asks for hard or risky work, by its own words. Any other
 * message keeps the unstated tier, in every language, as do agents, schedules and guests.
 */
export function asksForHardWork(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "scheduledTaskId" | "text" | "context"
  >,
): boolean {
  return (
    typedByPersonInClient(message) &&
    message.context?.guest === undefined &&
    HARD_WORK.test(message.text)
  );
}

/** `constraints` for a turn that does hard work, unless someone asked for a tier. */
export const withHardWork = (constraints: AutoRouteConstraints | undefined): AutoRouteConstraints =>
  constraints && statesAutoTier(constraints)
    ? constraints
    : { ...constraints, turnTier: "frontier" };

type TurnDecision = Pick<AutoRouteDecision, "requiredOptions" | "routingConstraints">;

/**
 * The constraints for a started chat whose new message asks for hard work. Undefined when
 * `decision` already chose for hard work, or for a tier or option someone picked. `queued` is the
 * choice of a message waiting before this one: it may still be cancelled, so the new message
 * carries its own raise.
 */
export function raisedTurnConstraints(
  decision: TurnDecision,
  queued: TurnDecision = decision,
): AutoRouteConstraints | undefined {
  return pickedModelOptions(queued.requiredOptions) ||
    statesAutoTier(queued.routingConstraints) ||
    decision.routingConstraints?.turnTier === "frontier"
    ? undefined
    : withHardWork(queued.routingConstraints);
}
