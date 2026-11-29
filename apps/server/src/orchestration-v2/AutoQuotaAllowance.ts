import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageScope,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { canAccountRun, supportsAccountFailover } from "@t3tools/shared/serverSettings";
import {
  accountUsageTier,
  codexCreditStanding,
  exhaustedUsageWindow,
  isCodexCloudAccount,
  isPayPerUseAccount,
  isSubscriptionAccount,
  refusalScopeCoversModel,
  usageHoldMs,
  usageWindowAppliesToModel,
  usageWindowLimitEnd,
  usageWindowScope,
} from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";

import * as PrepaidCreditSpend from "./PrepaidCreditSpend.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

const APP_CAP_RETRY_MS = 60 * 60_000;
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const usesCursorAutoPool = (model: string) => /^(auto|default|grok|composer)/.test(model);

export type ResetTiming =
  | {
      readonly kind: "reported";
      readonly atMs: number;
      readonly resetsAt: string;
      readonly timeToResetMs: number;
    }
  | {
      readonly kind: "estimated";
      readonly atMs: number;
      readonly resetsAt: string;
      readonly timeToResetMs: number;
    }
  | { readonly kind: "unknown" };

export interface ApplicableWindowAllowance {
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly scope: ServerProviderUsageScope;
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly observedAtMs: number;
  readonly reset: ResetTiming;
}

export interface AccountBlocker {
  readonly source: "window" | "refusal" | "usage_disallowed" | "pay_per_use";
  readonly id: string;
  readonly recovery: ResetTiming;
  /** False when another blocker holds the account longer or for an unknown duration. */
  readonly restoresUsableWork: boolean;
}

export type AccountAllowanceEligibility =
  | "eligible"
  | "usage_limited"
  | "account_unavailable"
  | "metered"
  | "funding_unverified";

export type AccountRecovery =
  | { readonly kind: "ready" }
  | {
      readonly kind: "reported";
      readonly atMs: number;
      readonly resetsAt: string;
      readonly timeToResetMs: number;
      readonly bindingBlockerId: string;
    }
  | {
      readonly kind: "estimated";
      readonly atMs: number;
      readonly resetsAt: string;
      readonly timeToResetMs: number;
      readonly bindingBlockerId: string;
    }
  | {
      readonly kind: "unknown";
      readonly bindingBlockerId: string | null;
    }
  | {
      readonly kind: "ineligible";
      readonly reason: "account_unavailable" | "metered" | "funding_unverified";
    };

export type AccountMeterStatus = "metered" | "unmetered" | "unknown";

export interface AccountAllowanceSnapshot {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string | null;
  readonly entitlementKey: string;
  readonly executable: true;
  readonly eligibility: AccountAllowanceEligibility;
  readonly usableNow: boolean;
  readonly onCredits: boolean;
  readonly meterStatus: AccountMeterStatus;
  readonly windows: ReadonlyArray<ApplicableWindowAllowance>;
  readonly minRemainingPercent: number | null;
  readonly blockers: ReadonlyArray<AccountBlocker>;
  readonly recovery: AccountRecovery;
}

export type ObservationSource = "local" | "remote" | "hub";

export interface UsageAllowanceObservation {
  readonly source: ObservationSource;
  readonly id: string;
  readonly driver: ProviderDriverKind;
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly usageLimits?: ServerProviderUsageLimits | undefined;
  readonly model?: string | null | undefined;
}

export interface DistinctEntitlementAllowance {
  readonly entitlementKey: string;
  readonly driver: ProviderDriverKind;
  readonly executableInstanceIds: ReadonlyArray<ProviderInstanceId>;
  readonly observationSources: ReadonlyArray<ObservationSource>;
  readonly sightingCount: number;
  readonly usableNow: boolean;
  readonly windows: ReadonlyArray<ApplicableWindowAllowance>;
  readonly minRemainingPercent: number | null;
}

export interface CredibleRecoveryOpportunity {
  readonly kind: "reported" | "estimated";
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly entitlementKey: string;
  readonly atMs: number;
  readonly resetsAt: string;
  readonly timeToResetMs: number;
}

export interface ProviderRecoverySummary {
  readonly usableNow: boolean;
  readonly usableAccountIds: ReadonlyArray<ProviderInstanceId>;
  readonly earliestReported: (CredibleRecoveryOpportunity & { readonly kind: "reported" }) | null;
  readonly earliestEstimated: (CredibleRecoveryOpportunity & { readonly kind: "estimated" }) | null;
  readonly unknownRecoveryAccountIds: ReadonlyArray<ProviderInstanceId>;
  readonly earliestKnown: CredibleRecoveryOpportunity | null;
}

export interface UsableAllowancesResult {
  readonly nowMs: number;
  readonly accounts: ReadonlyArray<AccountAllowanceSnapshot>;
  readonly usableAccounts: ReadonlyArray<AccountAllowanceSnapshot>;
  readonly distinctEntitlements: ReadonlyArray<DistinctEntitlementAllowance>;
  readonly byDriver: ReadonlyMap<ProviderDriverKind, ProviderRecoverySummary>;
  readonly overall: ProviderRecoverySummary;
}

export interface AccountAllowanceInput {
  readonly settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;
  readonly projectId: ProjectId;
  readonly model: string;
  readonly recordedLimits: ReadonlyMap<
    ProviderInstanceId,
    ReadonlyArray<ProjectionStore.RecordedUsageLimit>
  >;
  readonly nowMs: number;
  readonly creditAccess?: PrepaidCreditSpend.CreditAccess;
  readonly workspaceFunding?: ReadonlyMap<
    ProviderInstanceId,
    NonNullable<ServerProvider["auth"]["funding"]>
  >;
  readonly background?: boolean | undefined;
  readonly scheduled?: boolean | undefined;
  /** Automatic routing requires verified included/pay-per-use funding. Defaults to "verified". */
  readonly funding?: "verified" | "any";
}

export interface EvaluateUsableAllowancesInput extends Omit<AccountAllowanceInput, "model"> {
  readonly providers: ReadonlyArray<ServerProvider>;
  /** Target model per executable account; return null to exclude that provider from evaluation. */
  readonly modelForProvider: (provider: ServerProvider) => string | null;
  /** Optional non-executable sightings (local mirrors, remote environments, hub snapshots). */
  readonly observations?: ReadonlyArray<UsageAllowanceObservation>;
}

const isoFromMs = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const clampPercent = (value: number) => Math.max(0, Math.min(100, value));

const parseFiniteMs = (iso: string | undefined | null): number | null => {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
};

/** Stable entitlement identity so duplicate sightings never multiply capacity. */
export function providerEntitlementKey(
  provider: Pick<ServerProvider, "driver" | "instanceId" | "auth" | "usageLimits">,
): string {
  return entitlementKeyFromParts({
    driver: provider.driver,
    accountKey: provider.usageLimits?.accountKey,
    email: provider.auth.email,
    workspaceId: provider.auth.workspaceId,
    credentialFingerprint: provider.usageLimits?.credentialFingerprint,
    fallback: `instance:${provider.instanceId}`,
  });
}

function observationEntitlementKey(observation: UsageAllowanceObservation): string {
  return entitlementKeyFromParts({
    driver: observation.driver,
    accountKey: observation.usageLimits?.accountKey,
    email: observation.email,
    workspaceId: observation.workspaceId,
    credentialFingerprint: observation.usageLimits?.credentialFingerprint,
    fallback: `observation:${observation.source}:${observation.id}`,
  });
}

function entitlementKeyFromParts(parts: {
  readonly driver: ProviderDriverKind;
  readonly accountKey?: string | undefined;
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly credentialFingerprint?: string | undefined;
  readonly fallback: string;
}): string {
  const workspace = parts.workspaceId?.trim();
  const wsSuffix = workspace ? `:ws:${workspace}` : "";
  const accountKey = parts.accountKey?.trim();
  if (accountKey) return `${parts.driver}:account:${accountKey}${wsSuffix}`;
  const email = parts.email?.trim().toLowerCase();
  if (email) return `${parts.driver}:email:${email}${wsSuffix}`;
  const fingerprint = parts.credentialFingerprint?.trim();
  if (fingerprint) return `${parts.driver}:credential:${fingerprint}`;
  return `${parts.driver}:${parts.fallback}`;
}

function observedAtMsOf(
  limits: ServerProviderUsageLimits,
  window: ServerProviderUsageWindow,
): number {
  return (
    parseFiniteMs(window.observedAt) ??
    parseFiniteMs(limits.accountReadAt) ??
    parseFiniteMs(limits.checkedAt) ??
    0
  );
}

function windowResetTiming(
  limits: ServerProviderUsageLimits,
  window: ServerProviderUsageWindow,
  nowMs: number,
): ResetTiming {
  const reportedMs = parseFiniteMs(window.resetsAt);
  if (reportedMs !== null && reportedMs > nowMs && window.resetsAt !== undefined) {
    return {
      kind: "reported",
      atMs: reportedMs,
      resetsAt: window.resetsAt,
      timeToResetMs: reportedMs - nowMs,
    };
  }
  // Only estimate when the provider supplied a real window duration; never treat a synthetic
  // fallback hold as a credible reset time.
  if (
    window.usedPercent >= 100 &&
    typeof window.windowDurationMins === "number" &&
    Number.isFinite(window.windowDurationMins) &&
    window.windowDurationMins > 0
  ) {
    const startMs = parseFiniteMs(window.exhaustedSince ?? window.observedAt ?? limits.checkedAt);
    if (startMs !== null) {
      const estimatedMs = startMs + window.windowDurationMins * 60_000;
      if (estimatedMs > nowMs) {
        return {
          kind: "estimated",
          atMs: estimatedMs,
          resetsAt: isoFromMs(estimatedMs),
          timeToResetMs: estimatedMs - nowMs,
        };
      }
    }
  }
  return { kind: "unknown" };
}

function collectApplicableWindows(
  provider: Pick<ServerProvider, "driver" | "models" | "usageLimits">,
  model: string | null,
  nowMs: number,
): ReadonlyArray<ApplicableWindowAllowance> {
  const limits = provider.usageLimits;
  if (limits === undefined) return [];
  const applicable: Array<ApplicableWindowAllowance> = [];
  for (const window of limits.windows) {
    const scope = usageWindowScope(provider.driver, window);
    if (scope === "spending-cap" || scope === "unknown") continue;
    if (!usageWindowAppliesToModel(provider as ServerProvider, window, model)) continue;
    const reportedMs = parseFiniteMs(window.resetsAt);
    if (reportedMs !== null && reportedMs <= nowMs) continue;
    if (reportedMs === null && window.usedPercent >= 100) {
      const endMs = usageWindowLimitEnd(limits, window);
      if (!Number.isFinite(endMs) || endMs <= nowMs) continue;
    }
    applicable.push({
      id: window.id,
      kind: window.kind,
      scope,
      usedPercent: window.usedPercent,
      remainingPercent: clampPercent(100 - window.usedPercent),
      observedAtMs: observedAtMsOf(limits, window),
      reset: windowResetTiming(limits, window, nowMs),
    });
  }
  return applicable;
}

function refusalTiming(
  provider: ServerProvider,
  refusal: ProjectionStore.RecordedUsageLimit,
  nowMs: number,
): ResetTiming | null {
  const refusedAt = parseFiniteMs(refusal.refusedAt);
  if (refusedAt === null) return null;
  if (refusal.appCap === true) {
    const resetMs = parseFiniteMs(refusal.resetAt) ?? Infinity;
    const endMs = Math.min(resetMs, refusedAt + APP_CAP_RETRY_MS);
    return endMs > nowMs
      ? {
          kind: "estimated",
          atMs: endMs,
          resetsAt: isoFromMs(endMs),
          timeToResetMs: endMs - nowMs,
        }
      : null;
  }
  const resetMs = parseFiniteMs(refusal.resetAt);
  if (resetMs !== null && refusal.resetAt !== null) {
    return resetMs > nowMs
      ? {
          kind: "reported",
          atMs: resetMs,
          resetsAt: refusal.resetAt,
          timeToResetMs: resetMs - nowMs,
        }
      : null;
  }
  const estimatedMs = refusedAt + usageHoldMs(provider.usageLimits);
  return estimatedMs > nowMs
    ? {
        kind: "estimated",
        atMs: estimatedMs,
        resetsAt: isoFromMs(estimatedMs),
        timeToResetMs: estimatedMs - nowMs,
      }
    : null;
}

function canSpendPrepaidCredits(
  provider: ServerProvider,
  input: Pick<AccountAllowanceInput, "settings" | "nowMs" | "creditAccess">,
  model: string,
): boolean {
  if (provider.driver !== CODEX_DRIVER || !isSubscriptionAccount(provider)) return false;
  if (codexCreditStanding(provider, input.nowMs) !== "usable") return false;
  if (exhaustedUsageWindow(provider, input.nowMs, model) === undefined) return false;
  return (
    PrepaidCreditSpend.creditGrantState(
      input.settings,
      provider.instanceId,
      input.creditAccess ?? PrepaidCreditSpend.NO_CREDIT_ACCESS,
    ) === "granted"
  );
}

interface RawBlocker {
  readonly source: AccountBlocker["source"];
  readonly id: string;
  readonly recovery: ResetTiming;
}

function collectAccountBlockers(
  provider: ServerProvider,
  model: string,
  input: Pick<AccountAllowanceInput, "settings" | "recordedLimits" | "nowMs" | "creditAccess">,
  onCredits: boolean,
): ReadonlyArray<RawBlocker> {
  const blockers: Array<RawBlocker> = [];
  if (isPayPerUseAccount(provider)) {
    if (accountUsageTier(provider, input.nowMs, model) === null) {
      const cycleEndMs = parseFiniteMs(provider.payPerUse?.cycleEnd);
      blockers.push({
        source: "pay_per_use",
        id: "pay_per_use_balance",
        recovery:
          cycleEndMs !== null && cycleEndMs > input.nowMs && provider.payPerUse?.cycleEnd
            ? {
                kind: "reported",
                atMs: cycleEndMs,
                resetsAt: provider.payPerUse.cycleEnd,
                timeToResetMs: cycleEndMs - input.nowMs,
              }
            : { kind: "unknown" },
      });
    }
    return blockers;
  }

  // Recorded runtime refusals always hold the account until lifted or expired.
  const refusals = input.recordedLimits.get(provider.instanceId) ?? [];
  for (let index = 0; index < refusals.length; index += 1) {
    const refusal = refusals[index]!;
    if (
      refusal.modelScope !== undefined &&
      !refusalScopeCoversModel(provider, refusal.modelScope, model)
    ) {
      continue;
    }
    const timing = refusalTiming(provider, refusal, input.nowMs);
    if (timing !== null) {
      blockers.push({
        source: "refusal",
        id: `refusal:${refusal.modelScope ?? "account"}:${index}`,
        recovery: timing,
      });
    }
  }

  // Prepaid credits or Claude extra usage (tier 2) allow running past exhausted plan windows.
  const bypassWindowLimits =
    onCredits ||
    (provider.driver === "claudeAgent" && accountUsageTier(provider, input.nowMs, model) === 2);
  if (bypassWindowLimits) return blockers;

  const limits = provider.usageLimits;
  if (limits !== undefined) {
    const live = limits.windows.filter((window) => {
      const scope = usageWindowScope(provider.driver, window);
      return (
        scope !== "spending-cap" &&
        scope !== "unknown" &&
        usageWindowLimitEnd(limits, window) > input.nowMs
      );
    });
    const usedUp = live.filter((window) => window.usedPercent >= 100);
    const accountWide = (window: ServerProviderUsageWindow) =>
      usageWindowAppliesToModel(provider, window, null);

    let blockingWindows: ReadonlyArray<ServerProviderUsageWindow>;
    if (limits.usageAllowed === true) {
      const allowedAt = parseFiniteMs(limits.accountReadAt ?? limits.checkedAt) ?? 0;
      blockingWindows = usedUp.filter(
        (window) =>
          !accountWide(window) &&
          (parseFiniteMs(window.exhaustedSince ?? window.observedAt) ?? 0) > allowedAt,
      );
    } else if (limits.usageAllowed !== false || usedUp.some(accountWide)) {
      blockingWindows = usedUp;
    } else {
      const held = live.filter(accountWide);
      if (held.length > 0) {
        const fullest = Math.max(...held.map((window) => window.usedPercent));
        blockingWindows = [...usedUp, ...held.filter((window) => window.usedPercent === fullest)];
      } else {
        blockingWindows = usedUp;
      }
    }

    const applicableBlocking = blockingWindows.filter((window) =>
      usageWindowAppliesToModel(provider, window, model),
    );

    if (provider.driver === "cursor") {
      const auto = applicableBlocking.find((window) => window.id === "autoPercentUsed");
      const api = applicableBlocking.find((window) => window.id === "apiPercentUsed");
      const pooled = !usesCursorAutoPool(model)
        ? api
        : auto && api
          ? usageWindowLimitEnd(limits, auto) < usageWindowLimitEnd(limits, api)
            ? auto
            : api
          : undefined;
      for (const window of applicableBlocking) {
        if (window === auto || window === api) {
          if (window !== pooled) continue;
        }
        blockers.push({
          source: "window",
          id: window.id,
          recovery: windowResetTiming(limits, window, input.nowMs),
        });
      }
    } else {
      for (const window of applicableBlocking) {
        blockers.push({
          source: "window",
          id: window.id,
          recovery: windowResetTiming(limits, window, input.nowMs),
        });
      }
    }

    if (limits.usageAllowed === false && blockers.length === 0) {
      blockers.push({
        source: "usage_disallowed",
        id: "usage_allowed_false",
        recovery: { kind: "unknown" },
      });
    }
  }

  if (
    blockers.length === 0 &&
    provider.driver === "claudeAgent" &&
    accountUsageTier(provider, input.nowMs, model) === null
  ) {
    blockers.push({
      source: "usage_disallowed",
      id: "claude_usage_tier_unavailable",
      recovery: { kind: "unknown" },
    });
  }

  return blockers;
}

function resolveAccountRecovery(
  rawBlockers: ReadonlyArray<RawBlocker>,
  nowMs: number,
): {
  readonly blockers: ReadonlyArray<AccountBlocker>;
  readonly recovery: AccountRecovery;
} {
  if (rawBlockers.length === 0) {
    return { blockers: [], recovery: { kind: "ready" } };
  }
  const unknownBlocker = rawBlockers.find((blocker) => blocker.recovery.kind === "unknown");
  if (unknownBlocker !== undefined) {
    return {
      blockers: rawBlockers.map((blocker) => ({
        ...blocker,
        restoresUsableWork: false,
      })),
      recovery: { kind: "unknown", bindingBlockerId: unknownBlocker.id },
    };
  }
  // All active blockers must clear before the account is usable again (max end).
  let binding = rawBlockers[0]!;
  let maxAtMs = (binding.recovery as Exclude<ResetTiming, { readonly kind: "unknown" }>).atMs;
  for (let i = 1; i < rawBlockers.length; i += 1) {
    const candidate = rawBlockers[i]!;
    const timing = candidate.recovery as Exclude<ResetTiming, { readonly kind: "unknown" }>;
    if (
      timing.atMs > maxAtMs ||
      (timing.atMs === maxAtMs &&
        timing.kind === "estimated" &&
        binding.recovery.kind === "reported")
    ) {
      binding = candidate;
      maxAtMs = timing.atMs;
    }
  }
  const bindingTiming = binding.recovery as Exclude<ResetTiming, { readonly kind: "unknown" }>;
  const blockers = rawBlockers.map((blocker) => {
    const timing = blocker.recovery as Exclude<ResetTiming, { readonly kind: "unknown" }>;
    return {
      ...blocker,
      restoresUsableWork: timing.atMs === maxAtMs,
    };
  });
  return {
    blockers,
    recovery: {
      kind: bindingTiming.kind,
      atMs: bindingTiming.atMs,
      resetsAt: bindingTiming.resetsAt,
      timeToResetMs: Math.max(0, bindingTiming.atMs - nowMs),
      bindingBlockerId: binding.id,
    },
  };
}

function classifyMeterStatus(
  provider: ServerProvider,
  windows: ReadonlyArray<ApplicableWindowAllowance>,
  funding: ServerProvider["auth"]["funding"] | undefined,
): AccountMeterStatus {
  if (windows.length > 0) return "metered";
  const limits = provider.usageLimits;
  if (limits?.credits?.unlimited === true) return "unmetered";
  if (limits?.unavailable?.reason === "unsupported") return "unmetered";
  if (limits?.unavailable?.reason === "probeFailed") return "unknown";
  if (funding === "included" && !supportsAccountFailover(provider.driver)) return "unmetered";
  return "unknown";
}

/**
 * Evaluates usable allowance and recovery timing for ONE executable account and model.
 * Never pools capacity across accounts.
 */
export function evaluateAccountAllowance(
  provider: ServerProvider,
  input: AccountAllowanceInput,
): AccountAllowanceSnapshot {
  const entitlementKey = providerEntitlementKey(provider);
  const background = input.background === true || input.scheduled === true;
  const runnable = canAccountRun(provider, input.settings, input.projectId, { background });
  const resolvedModel = runnable
    ? resolveSelectableModel(provider.driver, input.model, provider.models)
    : null;
  const loginExpired =
    provider.auth.loginExpiresAt !== undefined &&
    (parseFiniteMs(provider.auth.loginExpiresAt) ?? Infinity) <= input.nowMs;

  if (resolvedModel === null || loginExpired) {
    return {
      instanceId: provider.instanceId,
      driver: provider.driver,
      model: null,
      entitlementKey,
      executable: true,
      eligibility: "account_unavailable",
      usableNow: false,
      onCredits: false,
      meterStatus: "unknown",
      windows: [],
      minRemainingPercent: null,
      blockers: [],
      recovery: { kind: "ineligible", reason: "account_unavailable" },
    };
  }

  const requireVerifiedFunding = (input.funding ?? "verified") === "verified";
  const modelFunding = provider.models.find((entry) => entry.slug === resolvedModel)?.funding;
  const funding =
    provider.auth.fundingScope === "workspace"
      ? modelFunding === "metered" || modelFunding === "unknown"
        ? modelFunding
        : input.workspaceFunding?.get(provider.instanceId)
      : (modelFunding ?? provider.auth.funding);

  if (requireVerifiedFunding) {
    if (isCodexCloudAccount(provider)) {
      return {
        instanceId: provider.instanceId,
        driver: provider.driver,
        model: resolvedModel,
        entitlementKey,
        executable: true,
        eligibility: "metered",
        usableNow: false,
        onCredits: false,
        meterStatus: "unknown",
        windows: [],
        minRemainingPercent: null,
        blockers: [],
        recovery: { kind: "ineligible", reason: "metered" },
      };
    }
    if (!isPayPerUseAccount(provider) && funding !== "included") {
      const reason = funding === "metered" ? "metered" : "funding_unverified";
      return {
        instanceId: provider.instanceId,
        driver: provider.driver,
        model: resolvedModel,
        entitlementKey,
        executable: true,
        eligibility: reason,
        usableNow: false,
        onCredits: false,
        meterStatus: "unknown",
        windows: [],
        minRemainingPercent: null,
        blockers: [],
        recovery: { kind: "ineligible", reason },
      };
    }
  }

  const windows = collectApplicableWindows(provider, resolvedModel, input.nowMs);
  const minRemainingPercent =
    windows.length === 0 ? null : Math.min(...windows.map((window) => window.remainingPercent));
  const onCredits = canSpendPrepaidCredits(provider, input, resolvedModel);
  const rawBlockers = collectAccountBlockers(provider, resolvedModel, input, onCredits);
  const { blockers, recovery } = resolveAccountRecovery(rawBlockers, input.nowMs);
  const usableNow = recovery.kind === "ready";
  const meterStatus = classifyMeterStatus(provider, windows, funding);

  return {
    instanceId: provider.instanceId,
    driver: provider.driver,
    model: resolvedModel,
    entitlementKey,
    executable: true,
    eligibility: usableNow ? "eligible" : "usage_limited",
    usableNow,
    onCredits,
    meterStatus,
    windows,
    minRemainingPercent,
    blockers,
    recovery,
  };
}

function summarizeRecovery(
  accounts: ReadonlyArray<AccountAllowanceSnapshot>,
): ProviderRecoverySummary {
  const usableAccountIds: Array<ProviderInstanceId> = [];
  let earliestReported: (CredibleRecoveryOpportunity & { readonly kind: "reported" }) | null = null;
  let earliestEstimated: (CredibleRecoveryOpportunity & { readonly kind: "estimated" }) | null =
    null;
  const unknownRecoveryAccountIds: Array<ProviderInstanceId> = [];

  for (const account of accounts) {
    if (account.usableNow) {
      usableAccountIds.push(account.instanceId);
      continue;
    }
    if (account.eligibility !== "usage_limited" || account.model === null) continue;
    if (account.recovery.kind === "reported") {
      if (earliestReported === null || account.recovery.atMs < earliestReported.atMs) {
        earliestReported = {
          kind: "reported",
          instanceId: account.instanceId,
          driver: account.driver,
          model: account.model,
          entitlementKey: account.entitlementKey,
          atMs: account.recovery.atMs,
          resetsAt: account.recovery.resetsAt,
          timeToResetMs: account.recovery.timeToResetMs,
        };
      }
    } else if (account.recovery.kind === "estimated") {
      if (earliestEstimated === null || account.recovery.atMs < earliestEstimated.atMs) {
        earliestEstimated = {
          kind: "estimated",
          instanceId: account.instanceId,
          driver: account.driver,
          model: account.model,
          entitlementKey: account.entitlementKey,
          atMs: account.recovery.atMs,
          resetsAt: account.recovery.resetsAt,
          timeToResetMs: account.recovery.timeToResetMs,
        };
      }
    } else if (account.recovery.kind === "unknown") {
      unknownRecoveryAccountIds.push(account.instanceId);
    }
  }

  let earliestKnown: CredibleRecoveryOpportunity | null = null;
  if (earliestReported !== null && earliestEstimated !== null) {
    earliestKnown =
      earliestReported.atMs <= earliestEstimated.atMs ? earliestReported : earliestEstimated;
  } else {
    earliestKnown = earliestReported ?? earliestEstimated;
  }

  return {
    usableNow: usableAccountIds.length > 0,
    usableAccountIds,
    earliestReported,
    earliestEstimated,
    unknownRecoveryAccountIds,
    earliestKnown,
  };
}

function mergeDistinctWindows(
  existing: Map<string, ApplicableWindowAllowance>,
  incoming: ReadonlyArray<ApplicableWindowAllowance>,
): void {
  for (const window of incoming) {
    const prior = existing.get(window.id);
    if (prior === undefined || window.observedAtMs > prior.observedAtMs) {
      existing.set(window.id, window);
    }
  }
}

/**
 * Evaluates single-account usable allowance across any number of providers, deduplicating
 * duplicate local/remote/hub sightings per distinct entitlement and computing earliest credible
 * provider recovery while keeping reported, estimated, and unknown timings separate.
 */
export function evaluateUsableAllowances(
  input: EvaluateUsableAllowancesInput,
): UsableAllowancesResult {
  const accounts: Array<AccountAllowanceSnapshot> = [];
  const accountsByDriver = new Map<ProviderDriverKind, Array<AccountAllowanceSnapshot>>();

  interface EntitlementAccumulator {
    readonly entitlementKey: string;
    readonly driver: ProviderDriverKind;
    readonly executableInstanceIds: Set<ProviderInstanceId>;
    readonly observationSources: Set<ObservationSource>;
    sightingCount: number;
    usableNow: boolean;
    readonly windows: Map<string, ApplicableWindowAllowance>;
    representativeProvider?: Pick<ServerProvider, "driver" | "models">;
    representativeModel?: string | null;
  }
  const entitlements = new Map<string, EntitlementAccumulator>();

  const ensureEntitlement = (
    entitlementKey: string,
    driver: ProviderDriverKind,
  ): EntitlementAccumulator => {
    let entry = entitlements.get(entitlementKey);
    if (entry === undefined) {
      entry = {
        entitlementKey,
        driver,
        executableInstanceIds: new Set(),
        observationSources: new Set(),
        sightingCount: 0,
        usableNow: false,
        windows: new Map(),
      };
      entitlements.set(entitlementKey, entry);
    }
    return entry;
  };

  for (const provider of input.providers) {
    const targetModel = input.modelForProvider(provider);
    if (targetModel === null) continue;
    const snapshot = evaluateAccountAllowance(provider, {
      settings: input.settings,
      projectId: input.projectId,
      model: targetModel,
      recordedLimits: input.recordedLimits,
      nowMs: input.nowMs,
      ...(input.creditAccess === undefined ? {} : { creditAccess: input.creditAccess }),
      ...(input.workspaceFunding === undefined ? {} : { workspaceFunding: input.workspaceFunding }),
      ...(input.background === undefined ? {} : { background: input.background }),
      ...(input.scheduled === undefined ? {} : { scheduled: input.scheduled }),
      ...(input.funding === undefined ? {} : { funding: input.funding }),
    });
    accounts.push(snapshot);
    const list = accountsByDriver.get(provider.driver) ?? [];
    list.push(snapshot);
    accountsByDriver.set(provider.driver, list);

    const acc = ensureEntitlement(snapshot.entitlementKey, provider.driver);
    acc.executableInstanceIds.add(provider.instanceId);
    acc.observationSources.add("local");
    acc.sightingCount += 1;
    if (snapshot.usableNow) acc.usableNow = true;
    acc.representativeProvider ??= provider;
    acc.representativeModel ??= snapshot.model;
    mergeDistinctWindows(acc.windows, snapshot.windows);
  }

  for (const observation of input.observations ?? []) {
    const key = observationEntitlementKey(observation);
    const acc = ensureEntitlement(key, observation.driver);
    acc.observationSources.add(observation.source);
    acc.sightingCount += 1;
    const obsWindows = collectApplicableWindows(
      {
        driver: observation.driver,
        models: acc.representativeProvider?.models ?? [],
        usageLimits: observation.usageLimits,
      },
      observation.model !== undefined ? observation.model : (acc.representativeModel ?? null),
      input.nowMs,
    );
    // Observations deduplicate per entitlement and window without adding capacity or executability.
    mergeDistinctWindows(acc.windows, obsWindows);
  }

  const byDriver = new Map<ProviderDriverKind, ProviderRecoverySummary>();
  for (const [driver, driverAccounts] of accountsByDriver) {
    byDriver.set(driver, summarizeRecovery(driverAccounts));
  }

  const distinctEntitlements: Array<DistinctEntitlementAllowance> = [...entitlements.values()].map(
    (acc) => {
      const windows = [...acc.windows.values()];
      return {
        entitlementKey: acc.entitlementKey,
        driver: acc.driver,
        executableInstanceIds: [...acc.executableInstanceIds],
        observationSources: [...acc.observationSources],
        sightingCount: acc.sightingCount,
        usableNow: acc.usableNow,
        windows,
        minRemainingPercent:
          windows.length === 0
            ? null
            : Math.min(...windows.map((window) => window.remainingPercent)),
      };
    },
  );

  return {
    nowMs: input.nowMs,
    accounts,
    usableAccounts: accounts.filter((account) => account.usableNow),
    distinctEntitlements,
    byDriver,
    overall: summarizeRecovery(accounts),
  };
}
