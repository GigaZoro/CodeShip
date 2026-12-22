import { AutoCapabilityTier, type AutoRouteConstraints } from "@t3tools/contracts/modelSelection";
import type {
  AutoRouteDecision,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import { UNSTATED_AUTO_TIER } from "@t3tools/shared/serverSettings";

import { isNativeMaintenanceCommand, typedByPersonInClient } from "./CommandPolicy.ts";

const SIMPLE_QUESTION_MAX_LENGTH = 200;

/** Work where a wrong answer costs most, or that usually needs long reasoning. */
const HARD_WORK = new RegExp(
  `\\b(?:${[
    "architect\\w*",
    "redesign\\w*",
    "rewrit(?:e|ing)",
    "migrat\\w*",
    "secur(?:e|ity)",
    "vulnerab\\w*",
    "exploit\\w*",
    "auth",
    "authenticat\\w*",
    "authoriz\\w*",
    "oauth",
    "credentials?",
    "secrets?",
    "encrypt\\w*",
    "money",
    "payments?",
    "billing",
    "trad(?:es?|ing)",
    "wallets?",
    "funds",
    "production",
    "incidents?",
    "outages?",
    "data[ -]loss",
    "corrupt\\w*",
    "race conditions?",
    "deadlocks?",
    "concurrency",
    "memory leaks?",
    "intermittent\\w*",
    "flak(?:y|iness)",
    "root[ -]causes?",
  ].join("|")})\\b`,
  "i",
);

const PLAIN_QUESTION =
  /^(?:what(?:'s| is| are| does| do| did| was| were)|which|where|when|who|is|are|does|do|did|can|how (?:many|much|long|often|do i|can i|to))\b[^\n]*\?$/i;

/** Signs that a question asks for work, a judgement or an explanation, or points at something to open. */
const NEEDS_MORE_THAN_AN_ANSWER = new RegExp(
  [
    "`|https?:|[#@/\\\\]|\\d{4,}",
    `\\b(?:${[
      "why",
      "wrong",
      "broken",
      "fail\\w*",
      "errors?",
      "bugs?",
      "crash\\w*",
      "issues?",
      "problems?",
      "you",
      "we",
      "should",
      "best",
      "better",
      "improv\\w*",
      "optimi[sz]\\w*",
      "recommend\\w*",
      "ideas?",
      "approach\\w*",
      "plan\\w*",
      "design\\w*",
      "compar\\w*",
      "trade-?offs?",
      "fix\\w*",
      "implement\\w*",
      "add",
      "chang(?:e|ing)",
      "updat(?:e|ing)",
      "remov(?:e|ing)",
      "delet(?:e|ing)",
      "refactor\\w*",
      "build",
      "creat(?:e|ing)",
      "writ(?:e|ing)",
      "investigat\\w*",
      "review\\w*",
      "analy[sz]\\w*",
      "debug\\w*",
      "test\\w*",
      "deploy\\w*",
      "ship",
      "merg(?:e|ing)",
    ].join("|")})\\b`,
  ].join("|"),
  "i",
);

/**
 * The tier of a person's message, from its own words. Only a short plain question is light. Hard or
 * risky work is frontier, and anything unclear, in any language, keeps the unstated tier.
 */
export function classifyTurnTier(message: {
  readonly text: string;
  readonly attachments: ReadonlyArray<unknown>;
}): AutoCapabilityTier {
  const text = message.text.trim();
  if (HARD_WORK.test(text)) return "frontier";
  return message.attachments.length === 0 &&
    text.length <= SIMPLE_QUESTION_MAX_LENGTH &&
    PLAIN_QUESTION.test(text) &&
    !NEEDS_MORE_THAN_AN_ANSWER.test(text)
    ? "standard"
    : UNSTATED_AUTO_TIER;
}

/** The tier of a message the owner typed; undefined for agents, schedules, guests and commands. */
export function personTurnTier(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "scheduledTaskId" | "text" | "attachments" | "context"
  >,
): AutoCapabilityTier | undefined {
  return typedByPersonInClient(message) &&
    message.context?.guest === undefined &&
    !isNativeMaintenanceCommand(message)
    ? classifyTurnTier(message)
    : undefined;
}

const statesTier = (constraints: AutoRouteConstraints | undefined) =>
  constraints?.capabilityTier !== undefined || constraints?.minTier !== undefined;

/** `constraints` for a new chat whose first message reads as `turnTier`. */
export function withTurnTier(
  constraints: AutoRouteConstraints | undefined,
  turnTier: AutoCapabilityTier | undefined,
): AutoRouteConstraints | undefined {
  return turnTier === undefined || turnTier === UNSTATED_AUTO_TIER || statesTier(constraints)
    ? constraints
    : { ...constraints, turnTier };
}

/**
 * The constraints for a started chat whose new message needs more than `decision` chose for.
 * Undefined keeps the choice: a chat is never lowered, and a tier or option someone picked stays.
 */
export function raisedTurnConstraints(
  decision: Pick<AutoRouteDecision, "requiredOptions" | "routingConstraints"> | undefined,
  turnTier: AutoCapabilityTier,
): AutoRouteConstraints | undefined {
  const constraints = decision?.routingConstraints;
  if (!decision || decision.requiredOptions?.length || statesTier(constraints)) return undefined;
  const tiers = AutoCapabilityTier.literals;
  const current = constraints?.turnTier ?? UNSTATED_AUTO_TIER;
  return tiers.indexOf(turnTier) > tiers.indexOf(current)
    ? { ...constraints, turnTier }
    : undefined;
}
