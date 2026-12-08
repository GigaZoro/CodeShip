import type { AutoCapabilityTier, AutoRoutingConstraints } from "@t3tools/contracts/modelSelection";
import type { AutoRouteDecision } from "@t3tools/contracts/orchestrationV2";

export const CAPABILITY_TIERS = ["fast", "standard", "deep", "frontier"] as const;

const CAPABILITY_TIER_RANK: Readonly<Record<AutoCapabilityTier, number>> = {
  fast: 0,
  standard: 1,
  deep: 2,
  frontier: 3,
};

const HANDOFF_DIFF_LIMIT = 8_000;

const RISK_FLOOR_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:architect(?:ure|ural|ing)?|redesign(?:ed|ing)?|system\s+design)\b/i,
  /\b(?:distributed|concurrency|concurrent|race(?:\s+condition)?|deadlock|livelock|integration\s+(?:lock|lease)|merge\s+train)\b/i,
  /\b(?:security(?:\s+audit)?|vulnerabilit(?:y|ies)|threat\s+model|auth|authentication|authorization|secrets?|credentials?|encrypt\w*|private\s+keys?|signing|signatures?|path\s+traversal|resolves?\s+outside|nul\s+character|null\s+byte|sql\s+injection|command\s+injection|injection|xss|csrf|sandbox|permission\s+bypass|access\s+bypass)\b/i,
  /\b(?:data\s+loss|data\s+corruption|migrat(?:e|ed|ing|ions?)|schemas?|rollbacks?|push\s+gate|pre-push|deploy(?:ment)?s?)\b/i,
  /\b(?:money|currenc(?:y|ies)|payments?|payouts?|billing|invoices?|refunds?|funds|wallets?|withdraw(?:al)?s?|deposits?|settlements?|redeem|stake|bankroll|(?:bank|wire|fund|money|payment)\s+transfers?|balances?|ledgers?|accounting|trad(?:e|es|ing)|(?:live|placed|open|pending|cancel(?:led)?|market|limit|stop|trading|customer|purchase|sales?)\s+orders?|(?:cancel|place|submit|create)order|orderid|orderbook|risk\s+limits?|live\s+mode|guardrails?|kill\s+switch|emergency\s+stop|prices?|fees?)\b/i,
];

function maxCapabilityTier(a: AutoCapabilityTier, b: AutoCapabilityTier): AutoCapabilityTier {
  return CAPABILITY_TIER_RANK[a] >= CAPABILITY_TIER_RANK[b] ? a : b;
}

export function nextCapabilityTier(tier: AutoCapabilityTier): AutoCapabilityTier | undefined {
  return CAPABILITY_TIERS[CAPABILITY_TIER_RANK[tier] + 1];
}

export function defaultDelegatedCapabilityTier(role?: string | undefined): AutoCapabilityTier {
  return role === "review" ? "deep" : "standard";
}

export function autoRiskFloor(text: string): AutoCapabilityTier | undefined {
  return RISK_FLOOR_PATTERNS.some((pattern) => pattern.test(text)) ? "deep" : undefined;
}

export function withRiskFloor(
  constraints: AutoRoutingConstraints | undefined,
  text: string,
): AutoRoutingConstraints | undefined {
  const floor = autoRiskFloor(text);
  if (floor === undefined) return constraints;
  const minTier =
    constraints?.minTier !== undefined ? maxCapabilityTier(constraints.minTier, floor) : floor;
  return minTier === constraints?.minTier ? constraints : { ...constraints, minTier };
}

export function hasTierConstraints(constraints: AutoRoutingConstraints | undefined): boolean {
  return (
    constraints?.capabilityTier !== undefined ||
    constraints?.minTier !== undefined ||
    constraints?.escalateFrom !== undefined
  );
}

export function resolveEffectiveCapabilityTier(
  constraints?: AutoRoutingConstraints | undefined,
  defaultTier: AutoCapabilityTier = "standard",
): AutoCapabilityTier {
  const requested =
    constraints?.escalateFrom !== undefined
      ? (nextCapabilityTier(constraints.escalateFrom) ?? "frontier")
      : (constraints?.capabilityTier ?? defaultTier);
  return constraints?.minTier !== undefined
    ? maxCapabilityTier(requested, constraints.minTier)
    : requested;
}

export function effectiveCapabilityTierForRequest(input: {
  readonly workClass: AutoRouteDecision["workClass"];
  readonly role?: string | undefined;
  readonly routingConstraints?: AutoRoutingConstraints | undefined;
}): AutoCapabilityTier | undefined {
  if (input.workClass === "delegated") {
    return resolveEffectiveCapabilityTier(
      input.routingConstraints,
      defaultDelegatedCapabilityTier(input.role),
    );
  }
  return hasTierConstraints(input.routingConstraints)
    ? resolveEffectiveCapabilityTier(input.routingConstraints, "deep")
    : undefined;
}

/** Clean-slate handoff for an escalated worker: spec, current diff, failing output and blockers, never a transcript. */
export function cleanSlateHandoff(input: {
  readonly brief: string;
  readonly diff: string;
  readonly failure: string;
  readonly blockers: string | null;
}): string {
  const diff =
    input.diff.length > HANDOFF_DIFF_LIMIT
      ? `${input.diff.slice(0, HANDOFF_DIFF_LIMIT)}\n[diff truncated]`
      : input.diff;
  return [
    input.brief,
    "",
    "You are taking over this task. The workspace already holds an earlier attempt that did not pass the project's checks. You have not seen how it was made.",
    "",
    "Current diff against HEAD:",
    diff === "" ? "(no changes)" : diff,
    "",
    "Failing check output:",
    input.failure,
    "",
    `Blockers: ${input.blockers ?? "none reported"}`,
    "",
    "Finish the task so the checks pass, and verify the result.",
  ].join("\n");
}
