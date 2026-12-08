import type { AutoCapabilityTier, AutoRoutingConstraints } from "@t3tools/contracts/modelSelection";

const CAPABILITY_TIER_RANK: Readonly<Record<AutoCapabilityTier, number>> = {
  fast: 0,
  standard: 1,
  deep: 2,
  frontier: 3,
};

const RISK_FLOOR_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:architect(?:ure|ural|ing)?|redesign(?:ed|ing)?|system design)\b/i,
  /\b(?:distributed|concurrency|concurrent|race condition|deadlock|livelock)\b/i,
  /\b(?:security audit|vulnerabilit(?:y|ies)|threat model)\b/i,
  /\b(?:data loss|data corruption|schema migration|database migration|migration)\b/i,
  /\b(?:security|authentication|authorization|secrets?|credentials?|encrypt\w*)\b/i,
  /\b(?:money|currenc(?:y|ies)|payments?|payouts?|billing|invoices?|refunds?|funds|wallets?|(?:bank|wire|fund|money|payment)\s+transfers?|balances?|ledgers?|trading|live orders?|prices?|fees?)\b/i,
];

function maxCapabilityTier(a: AutoCapabilityTier, b: AutoCapabilityTier): AutoCapabilityTier {
  return CAPABILITY_TIER_RANK[a] >= CAPABILITY_TIER_RANK[b] ? a : b;
}

function nextCapabilityTier(tier: AutoCapabilityTier): AutoCapabilityTier {
  switch (tier) {
    case "fast":
      return "standard";
    case "standard":
      return "deep";
    case "deep":
    case "frontier":
      return "frontier";
  }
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
      ? nextCapabilityTier(constraints.escalateFrom)
      : (constraints?.capabilityTier ?? defaultTier);
  return constraints?.minTier !== undefined
    ? maxCapabilityTier(requested, constraints.minTier)
    : requested;
}
