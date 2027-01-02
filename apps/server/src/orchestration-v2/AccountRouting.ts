import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_MODEL_BY_PROVIDER,
  isReasoningEffortOption,
  REASONING_EFFORT_OPTION_IDS,
  type ServerProviderFunding,
} from "@t3tools/contracts/model";
import {
  statesAutoTier,
  type AutoCapabilityTier,
  type AutoRouteConstraints,
  type AutoRouteExclusion,
  type ModelSelection,
} from "@t3tools/contracts/modelSelection";
import { isDelegatedAppThread, type OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { isProviderAvailable } from "@t3tools/contracts/provider";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type {
  ProviderCreditGrant,
  ProviderCreditUse,
  ProviderRetryUsageLimitResult,
  ProviderThreadLimitWaitReason,
  ProviderUsageHold,
} from "@t3tools/contracts/providerUsageLimits";
import {
  scheduledWorkflowParticipants,
  type ProviderWorkflowParticipant,
} from "@t3tools/contracts/providerWorkflow";
import type { ScheduledTaskRunUnresolvedFallback } from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  CodexSettings,
  isProviderInstanceBackgroundAllowed,
  resolveProjectProviderInstanceEnabled,
  type ServerSettingsError,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import {
  fullReadAt,
  creditsReadAt,
  staleUsageObservations,
} from "@t3tools/provider-core/server/usageLimits";
import { mergedProviderInstanceEnvironmentName } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { newestInPlace, versionStandings } from "./autoModelVersions.ts";
import { usageHistoryForRoutingMs } from "./AutoQuotaHistory.ts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  acceptedOptionSelections,
  modelPicksEqual,
  modelsBySlug,
  pickedModelOptions,
  pinnedModelSelection,
  resolveSelectableModel,
  withLegacyThinkingLevelOption,
  withModelSelectionOptions,
} from "@t3tools/shared/model";
import {
  canAccountRun,
  isAccountReady,
  isMetaOrchestratorModel,
  isModelHiddenForProvider,
  orderProviderInstancesForFailover,
  compareModelVersions,
  prefersTieredAutoModel,
  quotaAwareAutoProfiles,
  quotaAwareAutoModelTier,
  quotaAwareAutoModelVersion,
  quotaAwareAutoTierDistance,
  resolveFallbackProviderDriver,
  resolveQuotaAwareAutoProfiles,
  supportsAccountFailover,
  supportsNativeAutoOptions,
  UNSTATED_AUTO_TIER,
} from "@t3tools/shared/serverSettings";
import {
  AUTH_REFRESH_FAILURE_COOLDOWN_MS,
  codexCreditStanding,
  compareAccountsByHeadroom,
  hasIncludedUsage,
  hasUnresolvedPlanRefusal,
  compareAccountUsagePriority,
  apiCreditExpiresAt,
  hasCurrentApiCreditConfirmation,
  hasKnownApiCreditSpend,
  hasUsableApiCredit,
  isPayPerUseAccount,
  exhaustedUsageWindow,
  accountReadiness,
  compareAccountReadiness,
  isCodexCloudAccount,
  isMeteredAntigravity,
  isSubscriptionAccount,
  meterReadingShowsRoom,
  planCapacityExpiresBeforeApiCredit,
  refusalScopeCoversModel,
  usageHoldMs,
  usageObservationFresh,
  usageWindowLimitEnd,
  usageWindowAppliesToModel,
  usageWindowRefusalScope,
  usageWindowScope,
} from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { RESTRICTED_REVIEW_DRIVERS } from "../mcp/ReviewAssignmentRegistry.ts";
import { autoProbeFailureReason } from "../provider/autoProbe.ts";
import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PrepaidCreditSpend from "./PrepaidCreditSpend.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { waitingRunId } from "./ResumeEligibility.ts";

/** Only isolated research sets planOnly. A saved fallback must also support its assignment. */
export function providersForBilling(
  providers: ReadonlyArray<ServerProvider>,
  planOnly: boolean | undefined,
) {
  if (!planOnly) return providers;
  return providers
    .filter((provider) => RESTRICTED_REVIEW_DRIVERS.has(provider.driver))
    .map((provider) => (provider.payPerUse ? { ...provider, payPerUse: undefined } : provider));
}

export interface AccountRoutingContext {
  readonly settings: Pick<
    ServerSettingsValue,
    | "providerInstanceFailoverOrder"
    | "providerInstances"
    | "projectSettingsOverrides"
    | "failoverLimitedThreads"
    | "fallbackModelSelection"
  > & {
    readonly providerModelPreferences?: ServerSettingsValue["providerModelPreferences"] | undefined;
  };
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly activeRuns?: ReadonlyMap<ProviderInstanceId, number>;
  /** Accounts with an uncleared usage refusal, including unknown resets. */
  readonly recordedLimits: ReadonlyMap<
    ProviderInstanceId,
    ReadonlyArray<ProjectionStore.RecordedUsageLimit>
  >;
  readonly nowMs: number;
  /** Who asks and what is spent, for the prepaid credits the user allowed; absent: none spend. */
  readonly creditAccess?: PrepaidCreditSpend.CreditAccess;
  /** The adapters' verdict for this destination and requested model, evaluated for this search only. */
  readonly workspaceFundingByModel?: ReadonlyMap<
    ProviderInstanceId,
    ReadonlyMap<string, ServerProviderFunding>
  >;
  readonly workspaceFunding?: ReadonlyMap<
    ProviderInstanceId,
    NonNullable<ServerProvider["auth"]["funding"]>
  >;
}

/**
 * The MCP servers each account must sign in to again. An account absent from the map is not known
 * to need any: its servers were not listed, or all of them are signed in.
 */
export type McpSignInsNeeded = ReadonlyMap<ProviderInstanceId, ReadonlyArray<string>>;

/** Required wherever an account is chosen, so every builder of a routing context decides. */
export interface McpSignIns {
  readonly mcpSignInsNeeded: McpSignInsNeeded;
}

const pendingSignIns = (input: McpSignIns, instanceId: ProviderInstanceId) =>
  input.mcpSignInsNeeded.get(instanceId) ?? [];

const canonicalModel = (provider: ServerProvider, slug: string) =>
  selectableModel(provider, slug) ?? slug;

const selectableModel = (provider: ServerProvider, model: string): string | null =>
  resolveSelectableModel(provider.driver, model, provider.models);

/**
 * Whether later work, completed or answered, lifts a model-scoped refusal: its model, aliases
 * resolved, is in the scope. A snapshot's `checkedAt` lifts none, since partial updates refresh it
 * without the window they omit; only a meter's own windows read after the refusal do (`refusalHolds`).
 */
export function runLiftsScope(
  providers: ReadonlyArray<ServerProvider>,
): ProjectionStore.UsageScopeMatcher {
  return (instanceId, scope, model) => {
    const provider = providers.find((entry) => entry.instanceId === instanceId);
    return refusalScopeCoversModel(
      provider,
      scope,
      provider === undefined ? model : canonicalModel(provider, model),
    );
  };
}

/**
 * ChatGPT's connected-app cap resets with the week, but the owner or ChatGPT can lift it any time,
 * and nothing says when. The account is held an hour, then its next turn tries it again.
 */
const APP_CAP_RETRY_MS = 60 * 60_000;

const limitEndIso = (end: number) =>
  Number.isFinite(end) ? DateTime.formatIso(DateTime.makeUnsafe(end)) : null;

/** The model a limit covers, unless the whole account, and whether it is a failed login renewal. */
export type LimitRefusal = Pick<
  ProjectionStore.RecordedUsageLimit,
  "modelScope" | "authRefreshFailure"
>;

/** When a limit stops holding, and whether that time is a guess rather than one the provider read. */
interface LimitEnd {
  readonly end: number;
  readonly estimated: boolean;
  readonly refusal?: LimitRefusal;
}

/** When a refusal stops holding: its future reset, else the bounded hold from the refusal. */
export function recordedUsageLimitEnd(
  provider: ServerProvider,
  refusal: ProjectionStore.RecordedUsageLimit,
): LimitEnd {
  const refusedAt = Date.parse(refusal.refusedAt);
  const parsedReset = refusal.resetAt === null ? NaN : Date.parse(refusal.resetAt);
  const validFutureReset =
    Number.isFinite(parsedReset) && (!Number.isFinite(refusedAt) || parsedReset > refusedAt);
  if (refusal.authRefreshFailure === true) {
    const reset = validFutureReset ? parsedReset : Infinity;
    return {
      end: Math.min(reset, refusedAt + AUTH_REFRESH_FAILURE_COOLDOWN_MS),
      estimated: true,
    };
  }
  if (refusal.appCap === true) {
    const reset = validFutureReset ? parsedReset : Infinity;
    return { end: Math.min(reset, refusedAt + APP_CAP_RETRY_MS), estimated: true };
  }
  return validFutureReset
    ? { end: parsedReset, estimated: false }
    : { end: refusedAt + usageHoldMs(provider.usageLimits), estimated: true };
}

/** Only a later reading of the same funding source can release a refusal. */
export function refusalHolds(
  provider: ServerProvider,
  refusal: ProjectionStore.RecordedUsageLimit,
) {
  if (refusal.apiCredit) {
    const credit = provider.payPerUse;
    return (
      credit?.balanceState !== "available" ||
      !(Date.parse(credit.checkedAt) > Date.parse(refusal.refusedAt))
    );
  }
  return (
    refusal.modelScope === undefined ||
    !meterReadingShowsRoom(provider, refusal.modelScope, refusal.refusedAt)
  );
}

/** Future ends of the refusals that hold `model`; a null model counts only account-wide ones. */
export function refusalEnds(
  provider: ServerProvider,
  refusals: ReadonlyArray<ProjectionStore.RecordedUsageLimit>,
  nowMs: number,
  model: string | null,
): Array<LimitEnd> {
  return refusals.flatMap((refusal) => {
    if (
      !refusalHolds(provider, refusal) ||
      (refusal.modelScope !== undefined &&
        !refusalScopeCoversModel(provider, refusal.modelScope, model))
    )
      return [];
    const end = recordedUsageLimitEnd(provider, refusal);
    if (!(end.end > nowMs)) return [];
    const { modelScope, authRefreshFailure } = refusal;
    if (modelScope === undefined && authRefreshFailure === undefined) return [end];
    return [
      {
        ...end,
        refusal: {
          ...(modelScope === undefined ? {} : { modelScope }),
          ...(authRefreshFailure === undefined ? {} : { authRefreshFailure }),
        },
      },
    ];
  });
}

const CODEX_DRIVER = ProviderDriverKind.make("codex");

/** What a usage limit is judged from: refusals, the provider's readings, and each account's settings. */
type LimitInput = Pick<
  AccountRoutingContext,
  "settings" | "recordedLimits" | "nowMs" | "creditAccess"
>;

const grantState = (provider: ServerProvider, input: LimitInput) =>
  PrepaidCreditSpend.creditGrantState(
    input.settings,
    provider.instanceId,
    input.creditAccess ?? PrepaidCreditSpend.NO_CREDIT_ACCESS,
  );

const canSpendCodexPlanCredits = (provider: ServerProvider) =>
  provider.driver === CODEX_DRIVER && isSubscriptionAccount(provider);

/** How an account's prepaid credits stand for new work; null without credits T3 could spend. */
export function creditUse(provider: ServerProvider, input: LimitInput): ProviderCreditUse | null {
  if (!canSpendCodexPlanCredits(provider)) return null;
  const standing = codexCreditStanding(provider, input.nowMs);
  if (standing === null) return null;
  if (standing === "used_up") return "used_up";
  const grant = grantState(provider, input);
  if (grant !== "granted") return grant;
  return exhaustedUsageWindow(provider, input.nowMs, null) === undefined ? "standby" : "spending";
}

/** Whether new work on this account would spend its prepaid credits rather than its plan. */
function runsOnCredits(provider: ServerProvider, input: LimitInput, model: string | null): boolean {
  return (
    canSpendCodexPlanCredits(provider) &&
    codexCreditStanding(provider, input.nowMs) === "usable" &&
    exhaustedUsageWindow(provider, input.nowMs, model) !== undefined &&
    grantState(provider, input) === "granted"
  );
}

/** When the used-up usage windows stop limiting `model` (null: account-wide), or null if none does. */
function usedUpWindowEnd(provider: ServerProvider, input: LimitInput, model: string | null) {
  const window = exhaustedUsageWindow(provider, input.nowMs, model);
  if (window === undefined || provider.usageLimits === undefined) return null;
  const modelScope = usageWindowRefusalScope(provider, window, model);
  return {
    end: usageWindowLimitEnd(provider.usageLimits, window),
    estimated: !Number.isFinite(Date.parse(window.resetsAt ?? "")),
    ...(modelScope ? { refusal: { modelScope } } : {}),
  };
}

/**
 * `usedUpWindowEnd`, or null while the account can run on prepaid credits the user allowed and
 * has left, or on included Claude API credits. Paid Claude extra usage is not plan room.
 */
function windowLimitEnd(provider: ServerProvider, input: LimitInput, model: string | null) {
  return runsOnCredits(provider, input, model) || hasUsableApiCredit(provider, input.nowMs)
    ? null
    : usedUpWindowEnd(provider, input, model);
}

/**
 * Providers that meter models strictly by quota pools (e.g. Antigravity's Gemini and third-party
 * pools) have no account-wide window. When every advertised model is limited, the account itself
 * has no room until the earliest model's limit ends.
 */
function allPooledModelsLimitedDetail(
  provider: ServerProvider,
  input: LimitInput,
  windowEndFor: typeof windowLimitEnd,
): LimitEnd | null {
  if (provider.models.length === 0) return null;
  const windows = provider.usageLimits?.windows ?? [];
  let hasPoolWindow = false;
  for (const window of windows) {
    const scope = usageWindowScope(provider.driver, window);
    if (scope === "account") return null;
    if (scope !== "model" && scope !== "spending-cap" && scope !== "unknown") {
      hasPoolWindow = true;
    }
  }
  if (!hasPoolWindow) return null;
  let earliest: LimitEnd | null = null;
  for (const entry of provider.models) {
    const modelDetail = usageLimitDetail(provider, input, entry.slug, windowEndFor);
    if (modelDetail === null) return null;
    if (
      earliest === null ||
      modelDetail.end < earliest.end ||
      (modelDetail.end === earliest.end && !modelDetail.estimated && earliest.estimated)
    ) {
      earliest = modelDetail;
    }
  }
  return earliest;
}

/** Active transient OAuth refresh cooldown end for this account, or null when none holds. */
function authRefreshCooldownDetail(
  provider: ServerProvider,
  input: Pick<AccountRoutingContext, "recordedLimits" | "nowMs">,
): LimitEnd | null {
  const ends = refusalEnds(
    provider,
    (input.recordedLimits.get(provider.instanceId) ?? []).filter(
      (refusal) => refusal.authRefreshFailure === true,
    ),
    input.nowMs,
    null,
  );
  return ends.length === 0 ? null : ends.reduce((last, end) => (end.end > last.end ? end : last));
}

/** Whether a recent transient OAuth refresh failure is currently cooling this account down. */
export function hasActiveAuthRefreshCooldown(
  provider: ServerProvider,
  recordedLimits: AccountRoutingContext["recordedLimits"],
  nowMs: number,
): boolean {
  return authRefreshCooldownDetail(provider, { recordedLimits, nowMs }) !== null;
}

/** The last refusal or used-up window holding `model` (omitted: account-wide), or null if none does. */
function accountLimitDetail(
  provider: ServerProvider,
  input: LimitInput,
  model?: string,
  windowEndFor = windowLimitEnd,
): LimitEnd | null {
  const refreshCooldown = authRefreshCooldownDetail(provider, input);
  if (isPayPerUseAccount(provider)) {
    if (hasUsableApiCredit(provider, input.nowMs)) return refreshCooldown;
    const credit = provider.payPerUse;
    // Only exhaustion has a cycle reset. An incomplete meter can recover on the next
    // reading, and no date releases a charge stop.
    const cycleEnd =
      credit &&
      hasKnownApiCreditSpend(credit) &&
      !credit.chargeStopped &&
      credit.stopKind !== "charge_reported" &&
      (credit.balanceState === "exhausted" || credit.grantStopped)
        ? Date.parse(credit.cycleEnd)
        : Infinity;
    const payEnd: LimitEnd = {
      end: cycleEnd > input.nowMs ? cycleEnd : Infinity,
      estimated: false,
    };
    return refreshCooldown !== null && refreshCooldown.end > payEnd.end ? refreshCooldown : payEnd;
  }
  if (!isSubscriptionAccount(provider)) return refreshCooldown;
  const direct = usageLimitDetail(provider, input, model, windowEndFor);
  const usageDetail =
    direct !== null || model !== undefined
      ? direct
      : allPooledModelsLimitedDetail(provider, input, windowEndFor);
  if (usageDetail === null) return refreshCooldown;
  return refreshCooldown !== null && refreshCooldown.end > usageDetail.end
    ? refreshCooldown
    : usageDetail;
}

function usageLimitDetail(
  provider: ServerProvider,
  input: LimitInput,
  model?: string,
  windowEndFor = windowLimitEnd,
): LimitEnd | null {
  const canonical = model === undefined ? null : canonicalModel(provider, model);
  const allRefusals = input.recordedLimits.get(provider.instanceId) ?? [];
  const apiCreditAvailable = hasUsableApiCredit(provider, input.nowMs);
  const planEnds = refusalEnds(
    provider,
    allRefusals.filter((refusal) => refusal.apiCredit !== true),
    input.nowMs,
    canonical,
  );
  const windowEnd = windowEndFor(provider, input, canonical);
  if (windowEnd !== null) planEnds.push(windowEnd);
  if (apiCreditAvailable) {
    const apiEnds = refusalEnds(
      provider,
      allRefusals.filter(
        (refusal) => refusal.apiCredit === true || refusal.authRefreshFailure === true,
      ),
      input.nowMs,
      canonical,
    );
    return apiEnds.length === 0
      ? null
      : apiEnds.reduce((last, end) => (end.end > last.end ? end : last));
  }
  if (
    planEnds.length === 0 &&
    hasUnresolvedPlanRefusal(provider, canonical) &&
    !runsOnCredits(provider, input, canonical)
  )
    return { end: Infinity, estimated: false };
  return planEnds.length === 0
    ? null
    : planEnds.reduce((last, end) => (end.end > last.end ? end : last));
}

/** When the last refusal or used-up window holding `model` (omitted: account-wide) ends, or null if none does. */
function accountLimitEnd(
  provider: ServerProvider,
  input: LimitInput,
  model?: string,
): number | null {
  return accountLimitDetail(provider, input, model)?.end ?? null;
}

function accountLimit(
  provider: ServerProvider,
  input: LimitInput,
  model?: string,
): LaunchLimit | null {
  const end = accountLimitEnd(provider, input, model);
  if (end === null) return null;
  const credits = creditUse(provider, input);
  return {
    instanceId: provider.instanceId,
    limitedUntil: limitEndIso(end),
    ...(credits === null ? {} : { credits }),
  };
}

/** Whether new work can start on an account now, judged as every launch and delegation judges it. */
function accountAdmission(
  provider: ServerProvider,
  input: LimitInput,
): ProviderRetryUsageLimitResult {
  const limit = accountLimitDetail(provider, input);
  const credits = creditUse(provider, input);
  return {
    ...(limit === null
      ? {}
      : {
          limitedUntil: limitEndIso(limit.end),
          ...(limit.estimated ? { estimated: true as const } : {}),
        }),
    ...(credits === null ? {} : { credits }),
  };
}

function apiCreditCheckableHold(
  providers: ReadonlyArray<ServerProvider>,
  provider: ServerProvider,
  nowMs: number,
): boolean {
  const credit = provider.payPerUse;
  if (
    !provider.installed ||
    provider.auth.status !== "authenticated" ||
    credit === undefined ||
    credit.enabled === false ||
    credit.configurationError !== undefined ||
    credit.balanceState !== "exhausted" ||
    credit.grantStopped === true ||
    credit.chargeStopped === true ||
    !hasCurrentApiCreditConfirmation(credit, nowMs) ||
    !hasKnownApiCreditSpend(credit) ||
    (credit.stopKind !== undefined && credit.stopKind !== "provider_refused") ||
    !(credit.grantUsd > 0)
  )
    return false;
  const linkedPlan = providers.find((entry) => entry.instanceId === credit.linkedPlanInstanceId);
  if (
    linkedPlan?.driver !== provider.driver ||
    !linkedPlan.enabled ||
    isPayPerUseAccount(linkedPlan) ||
    (isPayPerUseAccount(provider) && linkedPlan.instanceId === provider.instanceId)
  )
    return false;
  const cycleEndMs = Date.parse(apiCreditExpiresAt(credit));
  return (
    cycleEndMs > nowMs &&
    !planCapacityExpiresBeforeApiCredit(providers, provider.driver, cycleEndMs, nowMs)
  );
}

function accountUsageHold(
  provider: ServerProvider,
  providers: ReadonlyArray<ServerProvider>,
  input: LimitInput,
): ProviderUsageHold | null {
  // A charge remains actionable even after the meter has disabled this account.
  if (provider.payPerUse?.chargeStopped)
    return { instanceId: provider.instanceId, chargeStopped: true };
  if (
    !provider.enabled ||
    !isProviderAvailable(provider) ||
    provider.auth.status === "unauthenticated"
  )
    return null;
  if (isPayPerUseAccount(provider)) {
    return apiCreditCheckableHold(providers, provider, input.nowMs)
      ? { instanceId: provider.instanceId, apiCredit: true }
      : null;
  }
  if (!isSubscriptionAccount(provider)) return null;
  if (hasUsableApiCredit(provider, input.nowMs)) {
    // Mirrors usageLimitDetail: while API credits are usable, only account-wide API-credit
    // refusals hold the account and plan refusals do not block routing.
    const apiRefusals = (input.recordedLimits.get(provider.instanceId) ?? []).filter(
      (refusal) => refusal.modelScope === undefined && refusal.apiCredit === true,
    );
    const last = refusalEnds(provider, apiRefusals, input.nowMs, null).reduce<LimitEnd | null>(
      (latest, end) => (latest === null || end.end > latest.end ? end : latest),
      null,
    );
    return last === null
      ? null
      : {
          instanceId: provider.instanceId,
          heldUntil: DateTime.formatIso(DateTime.makeUnsafe(last.end)),
          ...(last.estimated ? { estimated: true as const } : {}),
        };
  }
  const windowBlocked = windowLimitEnd(provider, input, null) !== null;
  if (!windowBlocked) {
    const refusals = (input.recordedLimits.get(provider.instanceId) ?? []).filter(
      (refusal) =>
        refusal.modelScope === undefined &&
        refusal.apiCredit !== true &&
        refusal.authRefreshFailure !== true,
    );
    const appCap = refusals.some((refusal) => refusal.appCap === true);
    const last = refusalEnds(provider, refusals, input.nowMs, null).reduce<LimitEnd | null>(
      (latest, end) => (latest === null || end.end > latest.end ? end : latest),
      null,
    );
    if (last !== null || appCap) {
      return {
        instanceId: provider.instanceId,
        ...(last === null
          ? {}
          : {
              heldUntil: DateTime.formatIso(DateTime.makeUnsafe(last.end)),
              ...(last.estimated ? { estimated: true as const } : {}),
            }),
        ...(appCap ? { appCap: true as const } : {}),
      };
    }
    if (hasIncludedUsage(provider, input.nowMs, null)) return null;
  }
  return apiCreditCheckableHold(providers, provider, input.nowMs)
    ? { instanceId: provider.instanceId, apiCredit: true }
    : null;
}

/**
 * Billing warnings, accounts a retry or explicit credit check can release, or ChatGPT app caps with no
 * turn run since. Disabled/unavailable/signed-out accounts and used-up plan windows with no
 * checkable API-credit hold are omitted.
 */
function usageHolds(
  providers: ReadonlyArray<ServerProvider>,
  input: LimitInput,
): Array<ProviderUsageHold> {
  return providers.flatMap<ProviderUsageHold>((provider) => {
    const hold = accountUsageHold(provider, providers, input);
    return hold === null ? [] : [hold];
  });
}

/** Whether a recorded usage refusal still holds `model` on this account. */
export function recordedLimitHolds(
  provider: ServerProvider,
  recordedLimits: AccountRoutingContext["recordedLimits"],
  nowMs: number,
  model: string,
): boolean {
  return (
    refusalEnds(
      provider,
      recordedLimits.get(provider.instanceId) ?? [],
      nowMs,
      canonicalModel(provider, model),
    ).length > 0
  );
}
const isBackgroundContext = (input: {
  readonly background?: boolean | undefined;
  readonly scheduled?: boolean | undefined;
}): boolean => input.background === true || input.scheduled === true;

/** Checks of a chat's own account, where only a chat that names its model keeps a hidden one. */
interface OwnAccountAdmission {
  /** False for an Auto chat, which picks again instead. */
  readonly allowHidden: boolean;
}

/** The model this account would run for `model`, usage limits aside, or null when it cannot. */
type ModelAdmissionInput = Pick<AccountRoutingContext, "settings"> & {
  readonly projectId: ProjectId;
  readonly model: string;
  readonly background?: boolean | undefined;
  readonly scheduled?: boolean | undefined;
  /** A model Auto proposed, which never runs as one Auto never picks, such as an orchestrator. */
  readonly automatic?: boolean | undefined;
  /** Keeps an explicit non-Auto chat on its own account (or diagnoses hidden blocks); defaults closed. */
  readonly allowHidden?: boolean | undefined;
};

function runnableModel(provider: ServerProvider, input: ModelAdmissionInput): string | null {
  if (
    !canAccountRun(provider, input.settings, input.projectId, {
      background: isBackgroundContext(input),
    })
  )
    return null;
  const model = selectableModel(provider, input.model);
  if (model === null) return null;
  const listed = listedModel(provider, model);
  if (
    input.allowHidden !== true &&
    isModelHiddenForProvider(input.settings, provider.instanceId, listed)
  ) {
    return null;
  }
  // Another account's slug can be this account's name for an orchestrator.
  return input.automatic === true && isMetaOrchestratorModel(listed) ? null : model;
}

/** The model this subscription account would run for `model`, usage limits aside, or null when it cannot. */
function usableModel(provider: ServerProvider, input: ModelAdmissionInput): string | null {
  return isSubscriptionAccount(provider) ? runnableModel(provider, input) : null;
}

/** A limit whose end is known; Infinity marks a refusal or lapsed grant with no reset. */
const knownLimitEnd = (limit: LimitEnd | null) =>
  limit !== null && Number.isFinite(limit.end) ? limit : null;

export function autoFundingEvidence(
  provider: ServerProvider,
  model: string | null,
  context: Pick<AccountRoutingContext, "workspaceFunding" | "workspaceFundingByModel">,
): { funding: ServerProviderFunding | undefined; source: AutoRouteExclusion["fundingSource"] } {
  if (isMeteredAntigravity(provider)) return { funding: "metered", source: "snapshot" };
  const modelFunding =
    model === null ? undefined : modelsBySlug(provider.models).get(model)?.funding;
  if (provider.auth.fundingScope === "workspace") {
    if (modelFunding === "metered" || modelFunding === "unknown")
      return { funding: modelFunding, source: "model" };
    const funding = context.workspaceFundingByModel
      ? model === null
        ? undefined
        : context.workspaceFundingByModel.get(provider.instanceId)?.get(model)
      : context.workspaceFunding?.get(provider.instanceId);
    return { funding, source: "workspace" };
  }
  if (modelFunding !== undefined) return { funding: modelFunding, source: "model" };
  const funding = provider.auth.funding;
  return { funding, source: funding === undefined ? "none" : "snapshot" };
}

export function isExplicitWorkspaceFundingReading(
  provider: ServerProvider,
  model: string | null,
  context: Pick<AccountRoutingContext, "workspaceFunding" | "workspaceFundingByModel">,
): boolean {
  if (provider.auth.fundingScope !== "workspace") return false;
  if (context.workspaceFundingByModel) {
    return (
      model !== null &&
      context.workspaceFundingByModel.get(provider.instanceId)?.has(model) === true
    );
  }
  return context.workspaceFunding?.has(provider.instanceId) === true;
}

export function autoDiagnosticModel(provider: ServerProvider, model: string | null): string | null {
  return model !== null &&
    /^[a-z0-9][a-z0-9_.:/-]{0,95}$/i.test(model) &&
    modelsBySlug(provider.models).get(model)?.isCustom === false
    ? model
    : null;
}

/** The limit that holds `model` on this account, and whether its provider allows more usage at all. */
export function usageStanding(provider: ServerProvider, input: LimitInput, model: string) {
  const onCredits = runsOnCredits(provider, input, model);
  const limit = usageLimitDetail(provider, input, model);
  const usageAllowed =
    onCredits ||
    hasUsableApiCredit(provider, input.nowMs) ||
    provider.usageLimits?.usageAllowed !== false;
  return { limit, onCredits, usageAllowed, limited: limit !== null || !usageAllowed };
}

/** Checks a proposed automatic pick before ranking it or waiting for its usage to reset. */
export function automaticAccountEligibility(
  provider: ServerProvider,
  input: LimitInput &
    ModelAdmissionInput &
    Pick<AccountRoutingContext, "workspaceFunding" | "workspaceFundingByModel">,
) {
  const model = runnableModel(provider, input);
  if (
    model === null ||
    (provider.auth.loginExpiresAt && Date.parse(provider.auth.loginExpiresAt) <= input.nowMs)
  )
    return { kind: "account_unavailable" } as const;
  if (isCodexCloudAccount(provider)) return { kind: "metered" } as const;
  const { funding, source } = autoFundingEvidence(provider, model, input);
  if (isPayPerUseAccount(provider)) return { kind: "metered" } as const;
  if (funding === "metered") return { kind: "metered" } as const;
  const { limit, onCredits, usageAllowed, limited } = usageStanding(provider, input, model);
  // Neither a login cooldown nor a guessed hold establishes when the account reopens.
  const recovery =
    usageAllowed || knownLimitEnd(usageLimitDetail(provider, input))?.estimated === false
      ? knownLimitEnd(limit)
      : null;
  const standing = {
    model,
    onCredits,
    limitedUntilMs: recovery?.end ?? null,
    ...(recovery?.estimated ? { limitedUntilEstimated: true as const } : {}),
    ...(recovery?.refusal ? { refusal: recovery.refusal } : {}),
  };
  if (funding !== "included") {
    // An unprobed workspace-scoped account that is already out of usage reports `usage_limited`
    // (preserving reset wake-ups and truthful stop evidence) without spawning a workspace probe.
    // Any workspace-scoped account with room still requires an explicit `"included"` proof.
    if (
      source === "workspace" &&
      funding === undefined &&
      limited &&
      !isExplicitWorkspaceFundingReading(provider, model, input)
    ) {
      return { kind: "usage_limited", ...standing } as const;
    }
    return { kind: "funding_unverified" } as const;
  }
  return { kind: !limited ? "eligible" : "usage_limited", ...standing } as const;
}

/** The model this subscription account would run for `model` now, or null when it cannot take the turn. */
export function modelWithRoom(
  provider: ServerProvider,
  input: AccountRoutingContext &
    OwnAccountAdmission & { readonly projectId: ProjectId; readonly model: string },
): string | null {
  const model = usableModel(provider, input);
  return model === null || accountLimitEnd(provider, input, model) !== null ? null : model;
}

/** A refusal from a different funding source cannot hold a subscription-only resume. */
export function recoveryRefusals(
  input: Pick<AccountRoutingContext, "recordedLimits"> & { readonly planOnly: true | undefined },
  instanceId: ProviderInstanceId,
) {
  const refusals = input.recordedLimits.get(instanceId) ?? [];
  return input.planOnly ? refusals.filter((refusal) => !refusal.apiCredit) : refusals;
}

/**
 * When a stopped run's next turn on `selection` can start: now if that account has room for it,
 * else when the last limit holding it ends. Where the run stopped, Infinity while any refusal
 * recorded there holds it, whatever its end: only a lift shows room there, since resuming when a
 * guessed end passes would refuse again every hour. Null when that account cannot run it.
 */
export function recoveryRoomAt(
  input: AccountRoutingContext &
    OwnAccountAdmission & {
      readonly planOnly: true | undefined;
      readonly selection: ModelSelection;
      readonly projectId: ProjectId;
      readonly stopped: { readonly instanceId: ProviderInstanceId; readonly model: string };
    },
): number | null {
  const provider = providersForBilling(input.providers, input.planOnly).find(
    (candidate) => candidate.instanceId === input.selection.instanceId,
  );
  if (provider === undefined) return null;
  const model = usableModel(provider, { ...input, model: input.selection.model });
  if (model === null) return null;
  if (
    provider.instanceId === input.stopped.instanceId &&
    model === canonicalModel(provider, input.stopped.model) &&
    recoveryRefusals(input, provider.instanceId).some(
      (refusal) =>
        refusal.authRefreshFailure !== true &&
        (!hasUsableApiCredit(provider, input.nowMs) || refusal.apiCredit === true) &&
        refusalHolds(provider, refusal) &&
        (refusal.modelScope === undefined ||
          refusalScopeCoversModel(provider, refusal.modelScope, model)),
    )
  )
    return Infinity;
  return accountLimitEnd(provider, input, model) ?? input.nowMs;
}

interface AccountSearch extends AccountRoutingContext, Pick<ModelAdmissionInput, "automatic"> {
  readonly driver: ProviderDriverKind;
  readonly projectId: ProjectId;
  readonly model: string;
  readonly profiles?: ReadonlyMap<ProviderInstanceId, ModelSelection> | undefined;
  /** What the turn runs with now. An account that cannot give a tiered model its effort comes later. */
  readonly savedOptions?: ModelSelection["options"];
  /** Order each health tier by soonest weekly reset on `model` first, then headroom and saved order. */
  readonly preferEarliestReset?: boolean;
  /** Auto requires verified funding. Pinned recovery also respects model and workspace restrictions. */
  readonly funding?: "verified" | "recovery";
  readonly background?: boolean | undefined;
}

export interface AutoQuotaCandidateRequest {
  readonly planOnly?: true | undefined;
  readonly projectId: ProjectId;
  readonly requesterThreadId?: ThreadId;
  readonly cwd: string | null;
  readonly registered: ReadonlySet<ProviderInstanceId>;
  readonly acceptsAccount?: (provider: ServerProvider) => boolean;
  readonly requiredOptions?: ModelSelection["options"];
  /** The ways to go on with a started chat, instead of `requiredOptions`. */
  readonly continuation?: ReturnType<typeof autoContinuationWays>;
  readonly acceptsSelection?: (provider: ServerProvider, selection: ModelSelection) => boolean;
  readonly includeTierAlternatives?: boolean;
  readonly effortTier?: AutoCapabilityTier;
  readonly seats: readonly ProviderWorkflowParticipant[];
  /**
   * The account a pending first prompt starts on, with the catalog the registry just observed for
   * it. Its credits are counted now, while `cachedOnly` still serves its peers.
   */
  readonly starting?: {
    readonly instanceId: ProviderInstanceId;
    readonly models: ServerProvider["models"] | null | undefined;
  };
  /** An excluded fallback cannot cover a stale negative snapshot on another provider. */
  readonly refreshUnavailable?: boolean;
  readonly retrying?: boolean;
  readonly cachedOnly?: boolean;
  readonly background?: boolean;
}

export interface AutoQuotaCandidateContext extends AccountRoutingContext {
  readonly catalogEvidence?: "known" | "unknown";
  readonly dropped?: readonly AutoRouteExclusion[];
  readonly settings: AccountRoutingContext["settings"] &
    Pick<ServerSettingsValue, "delegatedTaskModelSelections">;
  readonly projectId: ProjectId;
  readonly selections: ReadonlyArray<ModelSelection>;
  readonly executableInstanceIds: ReadonlySet<ProviderInstanceId>;
  readonly mcpSignInsNeeded: McpSignInsNeeded;
}

export type ObserveAccount = (id: ProviderInstanceId, reason: AccountEligibility) => void;

export type AccountEligibility =
  | "eligible"
  | "driver_pinned"
  | "unsupported_driver"
  | "account_unavailable"
  | "metered"
  | "funding_unverified"
  | "usage_limited";

/**
 * Whether T3 can tell an account's room for `model`: either the driver reports usage resets and
 * rejected logins directly, or this account already carries live usage windows or active usage
 * refusals covering `model` (AB#7597).
 */
function providerKnowsModelRoom(
  provider: ServerProvider,
  input: Pick<AccountRoutingContext, "nowMs"> & {
    readonly recordedLimits?: AccountRoutingContext["recordedLimits"];
  },
  model: string | null = null,
): boolean {
  if (supportsAccountFailover(provider.driver)) return true;
  const canonical = model === null ? null : canonicalModel(provider, model);
  const windows = provider.usageLimits?.windows ?? [];
  if (
    windows.some(
      (window) =>
        window.resetsAt !== undefined &&
        Date.parse(window.resetsAt) > input.nowMs &&
        (canonical === null || usageWindowAppliesToModel(provider, window, canonical)),
    )
  ) {
    return true;
  }
  const refusals = input.recordedLimits?.get(provider.instanceId) ?? [];
  return refusals.some((refusal) => {
    if (
      canonical !== null &&
      refusal.modelScope !== undefined &&
      !refusalScopeCoversModel(provider, refusal.modelScope, canonical)
    ) {
      return false;
    }
    return recordedUsageLimitEnd(provider, refusal).end > input.nowMs;
  });
}

function driverKnowsModelRoom(
  input: Pick<AccountRoutingContext, "providers" | "nowMs"> & {
    readonly recordedLimits?: AccountRoutingContext["recordedLimits"];
  },
  driver: ProviderDriverKind,
  model: string | null = null,
): boolean {
  return (
    supportsAccountFailover(driver) ||
    input.providers.some(
      (provider) => provider.driver === driver && providerKnowsModelRoom(provider, input, model),
    )
  );
}

/** An API account that cannot take the work must not change how the others are chosen. */
const hasRunnableApiAccount = (
  providers: ReadonlyArray<ServerProvider>,
  driver: ProviderDriverKind,
  work: Omit<ModelAdmissionInput, "model"> & { readonly nowMs: number },
) =>
  providers.some(
    (provider) =>
      provider.driver === driver &&
      (isPayPerUseAccount(provider) || hasUsableApiCredit(provider, work.nowMs)) &&
      canAccountRun(provider, work.settings, work.projectId, {
        background: isBackgroundContext(work),
      }),
  );

/** Weekly resets nearer than this count as this far, so an account about to reset does not run away with the score. */
const SCHEDULED_MIN_RESET_HOURS = 6;
/** An account that reports no weekly reset is scored as if it were a week away. */
const SCHEDULED_UNKNOWN_RESET_HOURS = 168;

/** Allowance left per hour until it is lost: spends the plan that would otherwise expire unused. */
function scheduledAccountScore(room: number, reset: number | null, nowMs: number): number {
  const hours = reset === null ? SCHEDULED_UNKNOWN_RESET_HOURS : (reset - nowMs) / 3_600_000;
  return room / Math.max(hours, SCHEDULED_MIN_RESET_HOURS);
}

/** Eligible accounts by funding, tool access and health, then final-day allowance and headroom. */
export function accountsWithRoom(
  input: AccountSearch & McpSignIns,
  observe?: ObserveAccount,
): ReadonlyArray<{
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  /** New work on it spends the prepaid credits the user allowed, not plan usage. */
  readonly onCredits: boolean;
}> {
  if (input.funding !== "verified" && !driverKnowsModelRoom(input, input.driver, input.model)) {
    if (observe)
      for (const provider of input.providers) observe(provider.instanceId, "unsupported_driver");
    return [];
  }
  const eligible = input.providers.flatMap((provider) => {
    const admission = accountSearchEligibility(provider, input);
    observe?.(provider.instanceId, admission.kind);
    if (admission.kind !== "eligible") return [];
    const readiness = accountReadiness(
      provider,
      input.nowMs,
      admission.model,
      admission.onCredits,
      input.activeRuns?.get(provider.instanceId),
    );
    return [
      {
        provider,
        instanceId: provider.instanceId,
        model: admission.model,
        onCredits: admission.onCredits,
        lacksEffort: lacksSavedEffort(provider, admission.model, input.savedOptions),
        ...readiness,
        score:
          input.preferEarliestReset && readiness.room !== null
            ? scheduledAccountScore(readiness.room, readiness.reset, input.nowMs)
            : 0,
      },
    ];
  });
  const billingPriority = hasRunnableApiAccount(input.providers, input.driver, input);
  const needsSignIn = (account: { readonly instanceId: ProviderInstanceId }) =>
    pendingSignIns(input, account.instanceId).length > 0;
  return orderProviderInstancesForFailover(input.settings.providerInstanceFailoverOrder, eligible)
    .toSorted((a, b) => {
      if (a.onCredits !== b.onCredits) return Number(a.onCredits) - Number(b.onCredits);
      // Expiring plan windows and API grants are spent before capacity that keeps.
      const billing = billingPriority
        ? compareAccountUsagePriority(a.provider, b.provider, input.nowMs, a.model)
        : 0;
      if (billing !== 0) return billing;
      if (needsSignIn(a) !== needsSignIn(b)) return Number(needsSignIn(a)) - Number(needsSignIn(b));
      if (a.lacksEffort !== b.lacksEffort) return Number(a.lacksEffort) - Number(b.lacksEffort);
      const readiness = compareAccountReadiness(a, b);
      if (readiness) return readiness;
      if (input.preferEarliestReset && a.score !== b.score) return b.score - a.score;
      return compareAccountsByHeadroom(a, b);
    })
    .map(({ instanceId, model, onCredits }) => ({ instanceId, model, onCredits }));
}

/** Whether a model whose tier is its effort cannot run natively at the saved one on `provider`. */
function lacksSavedEffort(
  provider: ServerProvider,
  slug: string,
  saved: ModelSelection["options"],
): boolean {
  const effort = saved?.filter(({ id }) => REASONING_EFFORT_OPTION_IDS.includes(id));
  if (!effort?.length || !prefersTieredAutoModel(provider.driver, slug)) return false;
  const model = provider.models.find((entry) => entry.slug === slug);
  return model === undefined || !supportsNativeAutoOptions(model, effort);
}

function accountSearchEligibility(provider: ServerProvider, input: AccountSearch) {
  if (provider.driver !== input.driver) return { kind: "driver_pinned" } as const;
  if (input.profiles && !input.profiles.has(provider.instanceId))
    return { kind: "account_unavailable" } as const;
  if (input.funding === "verified") return automaticAccountEligibility(provider, input);
  if (!providerKnowsModelRoom(provider, input, input.model))
    return { kind: "unsupported_driver" } as const;
  const model = usableModel(provider, input);
  if (model === null) return { kind: "account_unavailable" } as const;
  const limitedUntilMs = accountLimitEnd(provider, input, model);
  if (input.funding === "recovery") {
    const evidence = autoFundingEvidence(provider, model, input);
    if (evidence.source !== "none" && evidence.funding !== "included") {
      if (evidence.funding === "metered") return { kind: "metered" } as const;
      if (
        !(
          evidence.source === "workspace" &&
          evidence.funding === undefined &&
          limitedUntilMs !== null &&
          !isExplicitWorkspaceFundingReading(provider, model, input)
        )
      ) {
        return { kind: "funding_unverified" } as const;
      }
    }
  }
  return {
    kind: limitedUntilMs === null ? "eligible" : "usage_limited",
    model,
    onCredits: runsOnCredits(provider, input, model),
    limitedUntilMs,
  } as const;
}

/** Accounts of `driver` that could run `model` but for usage, each with when its limits on it end. */
function accountsByLimitEnd(input: AccountSearch) {
  if (input.funding !== "verified" && !driverKnowsModelRoom(input, input.driver, input.model)) {
    return [];
  }
  return input.providers.flatMap((provider) => {
    const admission = accountSearchEligibility(provider, input);
    return admission.kind === "eligible" ||
      (admission.kind === "usage_limited" && admission.limitedUntilMs !== null)
      ? [{ instanceId: provider.instanceId, model: admission.model, end: admission.limitedUntilMs }]
      : [];
  });
}

/** When a waiting thread can switch accounts of its provider. */
export function nextAccountRoomAt(
  input: AccountSearch & { readonly exceptInstanceId: ProviderInstanceId },
): number | null {
  const ends = accountsByLimitEnd(input).flatMap(({ instanceId, end }) =>
    instanceId === input.exceptInstanceId || end === null ? [] : [end],
  );
  return ends.length === 0 ? null : Math.min(...ends);
}

export function autoEffortTier(
  routing?: AutoRouteConstraints,
  role?: ProviderWorkflowParticipant["role"],
): AutoCapabilityTier {
  const { capabilityTier, minTier } = routing ?? {};
  // A deep minimum distinguishes risk-sensitive work from a request for a complex task.
  if (capabilityTier === "frontier" || minTier === "frontier" || minTier === "deep") {
    return "frontier";
  }
  if ((role ?? routing?.role) === "review") return "deep";
  if (minTier === "standard" && capabilityTier === "fast") return "standard";
  return capabilityTier ?? minTier ?? UNSTATED_AUTO_TIER;
}

/**
 * The models a cross-provider failover tries on `driver`: its built-in Auto profiles ranked across
 * its accounts in the saved order, else what each account runs for the provider's default model,
 * never an orchestrator. A task that asked for a tier or a floor also tries the catalog's other
 * models, nearest tier first and none below the floor.
 */
function driverFailoverModels(
  settings: AccountRoutingContext["settings"],
  providers: ReadonlyArray<ServerProvider>,
  driver: ProviderDriverKind,
  constraints: AutoRouteConstraints | undefined,
): ReadonlyArray<
  Pick<ModelSelection, "model" | "options"> &
    Pick<AccountSearch, "profiles"> & { readonly tierDistance: number }
> {
  const tiered = statesAutoTier(constraints);
  const effort = autoEffortTier(constraints);
  const profileLists = orderProviderInstancesForFailover(
    settings.providerInstanceFailoverOrder,
    providers.filter((provider) => provider.driver === driver),
  ).map((account) => {
    const visible = (slug: string) =>
      !isModelHiddenForProvider(settings, account.instanceId, listedModel(account, slug));
    return {
      account,
      visible,
      profiles: tiered
        ? resolveQuotaAwareAutoProfiles(account, visible, [], true, effort).map(
            (choice) => () => choice,
          )
        : quotaAwareAutoProfiles(account, visible, [], effort),
    };
  });
  const maxRank = Math.max(0, ...profileLists.map(({ profiles }) => profiles.length));
  const candidates: Array<ReturnType<typeof driverFailoverModels>[number]> = [];
  const byModel = new Map<string, Map<ProviderInstanceId, ModelSelection>>();
  for (let rank = 0; rank < maxRank; rank += 1) {
    for (const { account, profiles } of profileLists) {
      const choice = profiles[rank]?.();
      if (!choice) continue;
      const model = modelsBySlug(account.models).get(choice.model);
      const tierDistance = quotaAwareAutoTierDistance(model ?? { slug: choice.model }, constraints);
      if (tierDistance === null) continue;
      let byInstance = byModel.get(choice.model);
      if (!byInstance) {
        byInstance = new Map();
        byModel.set(choice.model, byInstance);
        // Every Auto profile keeps per-account options, since sibling accounts can offer different efforts.
        candidates.push({
          model: choice.model,
          profiles: byInstance,
          tierDistance: prefersTieredAutoModel(driver, choice.model) ? 0 : tierDistance,
        });
      }
      if (!byInstance.has(account.instanceId)) byInstance.set(account.instanceId, choice);
    }
  }
  // An account whose top rank picked a newer sibling may still offer this model with its own effort.
  for (const [slug, byInstance] of byModel) {
    for (const { account, visible } of profileLists) {
      const model = modelsBySlug(account.models).get(slug);
      if (!model || byInstance.has(account.instanceId)) continue;
      if (quotaAwareAutoTierDistance(model, constraints) === null) continue;
      // Only this model, so an account is not ranked again for each one it shares.
      const [choice] = resolveQuotaAwareAutoProfiles(
        { ...account, models: [model] },
        visible,
        [],
        tiered,
        effort,
      );
      if (choice) byInstance.set(account.instanceId, choice);
    }
  }
  if (candidates.length > 0) {
    return candidates.sort(
      (a, b) =>
        a.tierDistance - b.tierDistance ||
        Number(prefersTieredAutoModel(driver, b.model)) -
          Number(prefersTieredAutoModel(driver, a.model)),
    );
  }
  const seen = new Set<string>();
  const fallback = DEFAULT_MODEL_BY_PROVIDER[driver];
  if (fallback === undefined) return [];
  // The default can be an alias (`antigravity-default`): rank the model each account runs for it.
  for (const { account } of profileLists) {
    const slug = resolveSelectableModel(driver, fallback, account.models);
    const model = slug === null ? undefined : modelsBySlug(account.models).get(slug);
    if (
      model === undefined ||
      seen.has(model.slug) ||
      isMetaOrchestratorModel(model) ||
      isModelHiddenForProvider(settings, account.instanceId, model)
    )
      continue;
    seen.add(model.slug);
    const tierDistance = quotaAwareAutoTierDistance(model, constraints);
    if (tierDistance !== null) candidates.push({ model: model.slug, tierDistance });
  }
  return candidates.sort((a, b) => a.tierDistance - b.tierDistance);
}

export interface AccountRouteInput extends AccountRoutingContext, McpSignIns {
  readonly selection: ModelSelection;
  readonly projectId: ProjectId;
  /** The account the thread already runs on; null for a thread with no run yet. */
  readonly currentInstanceId: ProviderInstanceId | null;
  /** The current account produced thinking in the thread's history, which no other may replay. */
  readonly currentHoldsThinking?: boolean | undefined;
  /** A scheduled task's run, which spends the room that would be lost first. */
  readonly scheduled?: boolean | undefined;
  /** A background/automated/delegated run, which must never consume interactive-only accounts. */
  readonly background?: boolean | undefined;
  readonly observe?: ObserveAccount;
}

/**
 * Where a selection that names a pay-per-use account runs: a thread keeps an account with room
 * unless a better-billed one ranks above it, or while it has plan room and holds its thinking; else
 * the top one with room. A named plan account is the caller's choice and stays. With none, it keeps
 * a plan account that can still run, else the one whose limit ends first. Auto selections resolve through `AutoQuotaRouting` instead.
 */
export function routeAccount(input: AccountRouteInput): ModelSelection {
  const selection = input.selection;
  if (selection.quotaAwareAuto === true) return selection;
  const named = input.providers.find((provider) => provider.instanceId === selection.instanceId);
  if (named === undefined || !isPayPerUseAccount(named)) return selection;
  const driver = named.driver;
  const background = isBackgroundContext(input);
  const current = input.providers.find(
    (provider) =>
      provider.instanceId === input.currentInstanceId &&
      provider.driver === driver &&
      (!background || isProviderInstanceBackgroundAllowed(input.settings, provider.instanceId)),
  );
  const search = {
    ...input,
    background,
    driver,
    model: selection.model,
    preferEarliestReset: input.scheduled === true,
  };
  const backgroundSearch = { ...search, background: true };
  const withRoom =
    input.observe && input.settings.failoverLimitedThreads
      ? accountsWithRoom(backgroundSearch, input.observe)
      : accountsWithRoom(backgroundSearch);
  const pickWithRoom = () => {
    if (current !== undefined && !isPayPerUseAccount(current)) {
      const model = modelWithRoom(current, { ...search, allowHidden: true });
      if (model !== null) {
        const keep = { instanceId: current.instanceId, model };
        // Moving a thread with saved thinking starts it fresh, so plan room outweighs rank.
        const pinned =
          input.currentHoldsThinking === true && hasIncludedUsage(current, input.nowMs, model);
        if (pinned) return keep;
        // Plan usage comes first, then no sign-in, so the top one is the move or there is none.
        const top = withRoom[0];
        if (top === undefined || top.instanceId === current.instanceId) return keep;
        const better = input.providers.find((provider) => provider.instanceId === top.instanceId);
        if (better && compareAccountUsagePriority(better, current, input.nowMs, model) < 0) {
          return top;
        }
        const onCredits = runsOnCredits(current, input, canonicalModel(current, model));
        if (onCredits && !top.onCredits) return top;
        const signedIn = pendingSignIns(input, current.instanceId).length === 0;
        return !signedIn &&
          pendingSignIns(input, top.instanceId).length === 0 &&
          (onCredits || !top.onCredits)
          ? top
          : keep;
      }
    }
    const top = withRoom[0];
    if (top === undefined) return undefined;
    const namedModel = runnableModel(named, { ...search, allowHidden: true });
    if (namedModel !== null && accountLimitEnd(named, input, namedModel) === null) {
      const topProvider = input.providers.find(
        (provider) => provider.instanceId === top.instanceId,
      );
      if (
        topProvider &&
        compareAccountUsagePriority(topProvider, named, input.nowMs, namedModel) > 0
      ) {
        return { instanceId: named.instanceId, model: namedModel };
      }
    }
    return top;
  };
  const pickTarget = () => {
    const picked = pickWithRoom();
    if (picked !== undefined) return picked;
    // No plan account has room. A thread keeps a plan account that can still run, else stays on
    // the pay-per-use account the caller explicitly named.
    const keep = current !== undefined && !isPayPerUseAccount(current) ? current : undefined;
    const kept = keep === undefined ? null : runnableModel(keep, { ...search, allowHidden: true });
    if (keep !== undefined && kept !== null) return { instanceId: keep.instanceId, model: kept };
    return undefined;
  };
  const target = pickTarget();
  if (
    target === undefined ||
    (target.instanceId === selection.instanceId && target.model === selection.model)
  ) {
    return selection;
  }
  const routed = { ...selection, instanceId: target.instanceId, model: target.model };
  return modelPicksEqual(routed, selection) ? selection : routed;
}

/** Why a launch started on another account than the one it named. */
export type LaunchFailover =
  | { readonly reason: "usageLimit"; readonly crossProviderFrom?: ProviderInstanceId }
  | { readonly reason: "signedOut" }
  | { readonly reason: "mcpSignIn"; readonly mcpServers: ReadonlyArray<string> };

/** What decides how far a usage limit may move one turn. */
export type LimitedTurn =
  | {
      readonly auto: true;
      /** Its provider must enforce the review's tool limits. */
      readonly restrictedReview: boolean;
    }
  | {
      readonly auto: false;
      /** Another agent drives the chat (`isDelegatedAppThread`), restricted reviews included. */
      readonly delegated: boolean;
      /** The saved fallbacks of the scheduled run this turn belongs to, if it has any. */
      readonly scheduled: ProjectionStore.ScheduledRunFallbacks | undefined;
    };

export type LimitReach =
  | { readonly kind: "own_provider" }
  | { readonly kind: "any_provider" }
  | { readonly kind: "saved_fallbacks"; readonly selections: ReadonlyArray<ModelSelection> };

/**
 * Where a turn stopped by a usage limit may run besides its own provider. Recovery, queued and
 * direct messages and the limit notice all ask here: a path that decided for itself would move a
 * chat the others keep, or hide the notice of one that stays.
 */
export function limitReach(turn: LimitedTurn): LimitReach {
  if (turn.auto) return { kind: turn.restrictedReview ? "own_provider" : "any_provider" };
  if (turn.scheduled !== undefined)
    return turn.scheduled.workDone
      ? { kind: "own_provider" }
      : { kind: "saved_fallbacks", selections: turn.scheduled.selections };
  return { kind: turn.delegated ? "own_provider" : "any_provider" };
}

export function isAutoThread(
  thread: Pick<
    ProjectionStore.ProjectionLimitRecoveryCandidate,
    "modelSelection" | "autoRouteOwnerRunId"
  >,
): boolean {
  return thread.modelSelection.quotaAwareAuto === true || thread.autoRouteOwnerRunId !== undefined;
}

/** Where recovery may move the limited run it works on. */
export function recoveryReach(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
): LimitReach {
  return limitReach(
    isAutoThread(thread)
      ? { auto: true, restrictedReview: thread.restrictedReview === true }
      : {
          auto: false,
          delegated: thread.delegated === true,
          scheduled: thread.scheduledFallbacks,
        },
  );
}

interface LaunchInput {
  /** A queued research assignment still requires subscription capacity on every recheck. */
  readonly planOnly?: true | undefined;
  /** Moves an existing chat's selection only for exhaustion, preserving its other launch choices. */
  readonly recheck?: {
    /** The thread's last run on this account stopped on its usage limit. */
    readonly threadLimited: boolean;
    /** Work that belongs to this account waits for it instead of moving. */
    readonly staysOnAccount: boolean;
    readonly runtimeMode: RuntimeMode | undefined;
    readonly reach: LimitReach;
    /** The run whose Auto request this is; a chat that names its provider has none. */
    readonly autoRunId?: RunId;
  };
  readonly selection: ModelSelection;
  readonly projectId: ProjectId;
  readonly cwd?: string | null | undefined;
  /** What the task asked Auto for; a move to another model keeps it. */
  readonly routingConstraints?: AutoRouteConstraints | undefined;
  readonly scheduled?: boolean | undefined;
  readonly background?: boolean | undefined;
  readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
}

export interface LaunchRoute {
  /** A known limit with no eligible destination must leave the message in the queue. */
  readonly queueBlocked?: true;
  readonly selection: ModelSelection;
  /** Null when the launch stays on the account it named. */
  readonly failover: LaunchFailover | null;
}

/**
 * Routes a named launch within its provider, or to the saved sign-out fallback.
 */
function routeNamedLaunch(input: AccountRoutingContext & McpSignIns & LaunchInput): LaunchRoute {
  const stay: LaunchRoute = { selection: input.selection, failover: null };
  if (input.selection.quotaAwareAuto === true) return stay;
  const current = input.providers.find(
    (provider) => provider.instanceId === input.selection.instanceId,
  );
  if (current === undefined) return stay;
  const disallowedForBackground =
    isBackgroundContext(input) &&
    !isProviderInstanceBackgroundAllowed(input.settings, current.instanceId);
  if (!disallowedForBackground) {
    const selection = routeAccount({ ...input, currentInstanceId: input.selection.instanceId });
    if (selection !== input.selection) {
      return { selection, failover: null };
    }
  }
  if (!input.settings.failoverLimitedThreads && !disallowedForBackground) {
    return stay;
  }
  const signedOut = current.enabled && current.auth.status === "unauthenticated";
  const limited = accountLimitEnd(current, input, input.selection.model) !== null;
  const onCredits =
    !limited && runsOnCredits(current, input, canonicalModel(current, input.selection.model));
  const mcpServers = pendingSignIns(input, current.instanceId);
  if (!disallowedForBackground && !signedOut && !limited && !onCredits && mcpServers.length === 0)
    return stay;
  const others = accountsWithRoom({
    ...input,
    background: true,
    driver: current.driver,
    model: input.selection.model,
    preferEarliestReset: input.scheduled === true,
  }).filter((account) => account.instanceId !== current.instanceId);
  const onPlan = (account: (typeof others)[number]) => !account.onCredits;
  const signedIn = (account: (typeof others)[number]) =>
    pendingSignIns(input, account.instanceId).length === 0;
  const target =
    disallowedForBackground || signedOut || limited
      ? others[0]
      : onCredits
        ? (others.find(onPlan) ?? (mcpServers.length > 0 ? others.find(signedIn) : undefined))
        : others.find((account) => signedIn(account) && onPlan(account));
  if (target !== undefined) {
    return {
      selection: { ...input.selection, instanceId: target.instanceId, model: target.model },
      failover: signedOut
        ? { reason: "signedOut" }
        : disallowedForBackground || limited || (onCredits && onPlan(target))
          ? { reason: "usageLimit" }
          : { reason: "mcpSignIn", mcpServers },
    };
  }
  const fallback =
    signedOut || disallowedForBackground
      ? fallbackLaunch({ ...input, background: true }, current)
      : null;
  return fallback === null
    ? stay
    : { selection: fallback, failover: { reason: signedOut ? "signedOut" : "usageLimit" } };
}

function alternateLaunches(
  input: AccountRoutingContext & LaunchInput,
  primaryDriver: ProviderDriverKind,
  options?: { readonly allowWhenFailoverOff?: boolean },
) {
  if (!input.settings.failoverLimitedThreads && options?.allowWhenFailoverOff !== true) return [];
  return crossProviderSearches(input, primaryDriver, { background: true });
}

/**
 * Saved fallbacks that cannot resolve to any eligible subscription account on this machine,
 * with why each was dropped. Evaluated regardless of current usage limits so broken fallbacks
 * surface on runs before every other provider runs out of usage.
 */
export function unresolvedFallbackSelections(
  input: AccountRoutingContext & {
    readonly projectId: ProjectId;
    readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
    readonly background?: boolean | undefined;
    readonly scheduled?: boolean | undefined;
  },
): ReadonlyArray<ScheduledTaskRunUnresolvedFallback> {
  const fallbacks = input.fallbackModelSelections;
  if (!fallbacks?.length) return [];
  const background = isBackgroundContext(input);
  const unresolved: Array<ScheduledTaskRunUnresolvedFallback> = [];
  const seen = new Set<string>();
  const push = (entry: ScheduledTaskRunUnresolvedFallback) => {
    const key = `${entry.instanceId}\0${entry.model}\0${entry.reason}`;
    if (seen.has(key)) return;
    seen.add(key);
    unresolved.push(entry);
  };
  for (const selection of fallbacks) {
    const driver = resolveFallbackProviderDriver({
      instanceId: selection.instanceId,
      providers: input.providers,
      providerInstances: input.settings.providerInstances,
    });
    if (driver === undefined) {
      push({
        instanceId: selection.instanceId,
        model: selection.model,
        reason: "account_not_found",
      });
      continue;
    }
    const driverProviders = input.providers.filter((provider) => provider.driver === driver);
    if (driverProviders.length === 0) {
      push({
        instanceId: selection.instanceId,
        driver,
        model: selection.model,
        reason: "account_not_found",
      });
      continue;
    }
    const eligibleOfDriver = driverProviders.filter(
      (provider) =>
        isSubscriptionAccount(provider) &&
        canAccountRun(provider, input.settings, input.projectId, { background }),
    );
    if (eligibleOfDriver.length === 0) {
      push({
        instanceId: selection.instanceId,
        driver,
        model: selection.model,
        reason: "no_eligible_account",
      });
      continue;
    }
    const observable = eligibleOfDriver.filter((provider) =>
      providerKnowsModelRoom(provider, input, selection.model),
    );
    if (!driverKnowsModelRoom(input, driver, selection.model) || observable.length === 0) {
      push({
        instanceId: selection.instanceId,
        driver,
        model: selection.model,
        reason: "unsupported_driver",
      });
      continue;
    }
    const supportsModel = observable.some((provider) => {
      const slug = resolveSelectableModel(provider.driver, selection.model, provider.models);
      return (
        slug !== null &&
        !isModelHiddenForProvider(input.settings, provider.instanceId, listedModel(provider, slug))
      );
    });
    if (!supportsModel) {
      push({
        instanceId: selection.instanceId,
        driver,
        model: selection.model,
        reason: "model_unavailable",
      });
    }
  }
  return unresolved;
}

/** The other providers a launch could run on, each with the model it would search for. */
function crossProviderSearches(
  input: AccountRoutingContext & LaunchInput,
  primaryDriver: ProviderDriverKind,
  options?: { readonly background?: boolean },
) {
  const eligible = input.providers.filter(
    (provider) =>
      provider.driver !== primaryDriver &&
      canAccountRun(provider, input.settings, input.projectId, options),
  );
  const searches = (input.fallbackModelSelections ?? []).flatMap<{
    selection: ModelSelection;
    driver: ProviderDriverKind;
    preferNamed: boolean;
    automatic: boolean;
    tierDistance: number;
    profiles?: AccountSearch["profiles"];
  }>((selection) => {
    const named = eligible.find((provider) => provider.instanceId === selection.instanceId);
    if (named !== undefined) {
      return [
        { selection, driver: named.driver, preferNamed: true, automatic: false, tierDistance: 0 },
      ];
    }
    const driver = resolveFallbackProviderDriver({
      instanceId: selection.instanceId,
      providers: input.providers,
      providerInstances: input.settings.providerInstances,
    });
    if (driver === undefined || driver === primaryDriver) return [];
    const fallbackAccount = orderProviderInstancesForFailover(
      input.settings.providerInstanceFailoverOrder,
      eligible.filter((provider) => provider.driver === driver),
    )[0];
    return fallbackAccount === undefined
      ? []
      : [
          {
            selection: { ...selection, instanceId: fallbackAccount.instanceId },
            driver,
            preferNamed: false,
            automatic: false,
            tierDistance: 0,
          },
        ];
  });
  const drivers = new Set<ProviderDriverKind>();
  const autoSearches: typeof searches = [];
  for (const provider of orderProviderInstancesForFailover(
    input.settings.providerInstanceFailoverOrder,
    eligible,
  )) {
    if (!providerKnowsModelRoom(provider, input) || drivers.has(provider.driver)) continue;
    drivers.add(provider.driver);
    for (const { tierDistance, profiles, ...model } of driverFailoverModels(
      input.settings,
      eligible,
      provider.driver,
      input.routingConstraints,
    )) {
      autoSearches.push({
        selection: { instanceId: provider.instanceId, ...model },
        profiles,
        driver: provider.driver,
        preferNamed: false,
        automatic: true,
        tierDistance,
      });
    }
  }
  return [...searches, ...autoSearches.sort((a, b) => a.tierDistance - b.tierDistance)];
}

/**
 * Accounts of other providers that can take the turn now, as selections to run it on: plan usage
 * on any of them before prepaid credits on any. Each provider runs a configured alternative or
 * its Auto model, on the named account when it is signed in to its MCP servers, else on its first
 * account, which puts accounts that must sign in to an MCP server again last.
 */
function crossProviderRoutes(
  input: AccountRoutingContext & McpSignIns & LaunchInput,
  primaryDriver: ProviderDriverKind,
  options?: { readonly allowWhenFailoverOff?: boolean; readonly observe?: ObserveAccount },
): ReadonlyArray<{
  readonly selection: ModelSelection;
  readonly driver: ProviderDriverKind;
  readonly onCredits: boolean;
  readonly tierDistance: number;
}> {
  const searches = alternateLaunches(input, primaryDriver, options).map(
    ({ selection, driver, ...search }) => ({
      ...search,
      selection,
      driver,
      accounts: accountsWithRoom(
        {
          ...input,
          profiles: search.profiles,
          background: true,
          driver,
          model: selection.model,
          automatic: search.automatic,
          preferEarliestReset: input.scheduled === true,
        },
        options?.observe
          ? (instanceId, reason) => {
              if (reason !== "driver_pinned") options.observe?.(instanceId, reason);
            }
          : undefined,
      ),
    }),
  );
  return [false, true].flatMap((onCredits) =>
    searches.flatMap(({ selection, driver, preferNamed, tierDistance, accounts, profiles }) => {
      const tier = accounts.filter((account) => account.onCredits === onCredits);
      const named = preferNamed
        ? tier.find(
            (candidate) =>
              candidate.instanceId === selection.instanceId &&
              pendingSignIns(input, candidate.instanceId).length === 0,
          )
        : undefined;
      const account = named ?? tier[0];
      if (account === undefined) return [];
      const profile = profiles?.get(account.instanceId);
      if (profile) return [{ selection: profile, driver, onCredits, tierDistance }];
      const targetProvider = input.providers.find(
        (candidate) => candidate.instanceId === account.instanceId,
      );
      const targetDescriptors = modelsBySlug(targetProvider?.models ?? []).get(account.model)
        ?.capabilities?.optionDescriptors;
      // A cross-provider route names its account, so it never carries an Auto flag on.
      const routedBase = pinnedModelSelection({
        ...selection,
        instanceId: account.instanceId,
        model: account.model,
      });
      const routedSelection = withModelSelectionOptions(
        routedBase,
        acceptedOptionSelections(targetDescriptors, selection.options),
      );
      return [
        {
          selection: routedSelection,
          driver,
          onCredits,
          tierDistance,
        },
      ];
    }),
  );
}

/**
 * Where a turn goes when its provider has no plan usage left, and when that comes back. Plan usage on
 * any provider beats prepaid credits (`runsOnCredits`, Codex), and other providers' credits beat
 * none; null keeps the turn. Claude's expiring API-credit grants (AB#5624) count as plan windows.
 */
function planFirstMove(
  input: AccountRoutingContext & McpSignIns & LaunchInput,
  selection: ModelSelection,
  options?: { readonly allowWhenFailoverOff?: boolean },
): { readonly selection: ModelSelection; readonly until: number } | null {
  const own = selectionAccounts(input, selection);
  if (own === null) return null;
  const planWait = waitForRoom(
    own.driver,
    own.accounts.map(({ instanceId, planEnd }) => ({ instanceId, end: planEnd })),
  );
  if (planWait === null) return null;
  const onOwnCredits = own.accounts.some((account) => account.end === null);
  const eligible = crossProviderRoutes(input, own.driver, options).filter(
    (candidate) => !(onOwnCredits && candidate.onCredits),
  );
  const picked = eligible[0];
  return picked === undefined ? null : { selection: picked.selection, until: planWait.end };
}

// A cooldown this short is cheaper to wait out than to move the thread to another account for good.
export const MIN_FAILOVER_WAIT_MS = 5 * 60_000;

function recheckLaunch(
  input: AccountRoutingContext & McpSignIns & LaunchInput,
  { threadLimited, staysOnAccount, runtimeMode, reach }: NonNullable<LaunchInput["recheck"]>,
  observe?: ObserveAccount,
): LaunchRoute {
  const { selection } = input;
  const current = input.providers.find((provider) => provider.instanceId === selection.instanceId);
  const canMove = input.settings.failoverLimitedThreads && !staysOnAccount;
  if (!current || (!canMove && !threadLimited)) return { selection, failover: null };
  const end = accountLimitEnd(current, input, selection.model);
  // The account's own limits decide, not the thread's old failure: it can have room again.
  if (
    end === null &&
    (!threadLimited ||
      runnableModel(current, {
        ...input,
        model: selection.model,
        allowHidden: input.recheck?.autoRunId === undefined,
      }) !== null)
  )
    return { selection, failover: null };
  const blocked = { selection, failover: null, queueBlocked: true } as const;
  if (!canMove || (end !== null && end <= input.nowMs + MIN_FAILOVER_WAIT_MS)) return blocked;
  // A saved fallback can be another model of this account.
  const target =
    reach.kind === "saved_fallbacks"
      ? scheduledRunTarget(
          { ...input, runtimeMode, fallbackModelSelections: reach.selections },
          current.driver,
          "recovery",
        )
      : autoLimitFailoverTarget(
          { ...input, runtimeMode, ownProviderOnly: reach.kind === "own_provider" },
          observe,
        );
  if (!target) return blocked;
  const destination = input.providers.find((provider) => provider.instanceId === target.instanceId);
  return {
    selection: pinnedModelSelection(target),
    failover:
      destination?.driver === current.driver
        ? { reason: "usageLimit" }
        : { reason: "usageLimit", crossProviderFrom: current.instanceId },
  };
}

/**
 * A fresh launch whose provider has no plan usage left can use a configured or Auto alternative,
 * as `planFirstMove` orders them.
 */
export function failoverLimitedLaunch(
  input: AccountRoutingContext & McpSignIns & LaunchInput,
  observe?: ObserveAccount,
): LaunchRoute {
  if (input.selection.quotaAwareAuto === true)
    return { selection: input.selection, failover: null };
  if (input.recheck) return recheckLaunch(input, input.recheck, observe);
  const primary = routeNamedLaunch(input);
  const backgroundDisallowed =
    isBackgroundContext(input) &&
    !isProviderInstanceBackgroundAllowed(input.settings, primary.selection.instanceId);
  const moved = planFirstMove(input, primary.selection, {
    allowWhenFailoverOff: backgroundDisallowed,
  });
  if (moved !== null) {
    return {
      selection: moved.selection,
      failover: { reason: "usageLimit", crossProviderFrom: primary.selection.instanceId },
    };
  }
  if (!backgroundDisallowed) return primary;
  const primaryDriver = input.providers.find(
    (provider) => provider.instanceId === primary.selection.instanceId,
  )?.driver;
  if (primaryDriver === undefined) return primary;
  const picked = crossProviderRoutes(input, primaryDriver, { allowWhenFailoverOff: true })[0];
  return picked === undefined
    ? primary
    : {
        selection: picked.selection,
        failover: { reason: "usageLimit", crossProviderFrom: primary.selection.instanceId },
      };
}

function supportsRuntimeMode(
  provider: ServerProvider | undefined,
  runtimeMode: RuntimeMode | undefined,
): boolean {
  return (
    runtimeMode === undefined ||
    !provider?.supportedRuntimeModes?.length ||
    provider.supportedRuntimeModes.includes(runtimeMode)
  );
}

function selectionForAccount(
  providers: ReadonlyArray<ServerProvider>,
  account: Pick<ModelSelection, "instanceId" | "model">,
  options: ModelSelection["options"],
): ModelSelection {
  const provider = providers.find(({ instanceId }) => instanceId === account.instanceId);
  const descriptors = modelsBySlug(provider?.models ?? []).get(account.model)?.capabilities
    ?.optionDescriptors;
  return withModelSelectionOptions(
    { instanceId: account.instanceId, model: account.model },
    acceptedOptionSelections(descriptors, options),
  );
}

/** Accepts the models the account's plan covers; a workspace proves its own funding later. */
function planIncludesModel(provider: ServerProvider): (slug: string) => boolean {
  return (slug) => {
    const model = modelsBySlug(provider.models).get(slug);
    return (
      model !== undefined &&
      (provider.auth.fundingScope === "workspace"
        ? model.funding !== "metered" && model.funding !== "unknown"
        : (model.funding ?? provider.auth.funding) === "included")
    );
  };
}

/** The model as the account lists it, or by its name alone. */
export const listedModel = (provider: ServerProvider | undefined, slug: string) =>
  (provider && modelsBySlug(provider.models).get(slug)) ?? { slug };

/** Whether Settings hides the model a chat was saved on, also under an older name for it. */
const savedModelHidden = (
  settings: Pick<ServerSettingsValue, "providerModelPreferences">,
  provider: ServerProvider | undefined,
  { instanceId, model }: ModelSelection,
) =>
  isModelHiddenForProvider(
    settings,
    instanceId,
    listedModel(provider, provider ? canonicalModel(provider, model) : model),
  );

const modelFamily = (provider: ServerProvider, slug: string) =>
  quotaAwareAutoModelVersion(listedModel(provider, slug))?.family;

const isContinuationModelVisible = (
  provider: ServerProvider,
  ask: Pick<AutoContinuationAsk, "providerModelPreferences">,
  slug: string,
) =>
  !isModelHiddenForProvider(
    { providerModelPreferences: ask.providerModelPreferences },
    provider.instanceId,
    listedModel(provider, slug),
  );

/**
 * Whether a model of the account carries on a chat saved on `saved`: that model, or another version
 * of it once Auto offers the saved one there no more. A name Auto cannot place in a family
 * continues only as itself.
 */
function continuesSavedModel(
  provider: ServerProvider,
  saved: ModelSelection,
  ask: Pick<
    AutoContinuationAsk,
    "requiredOptions" | "routingConstraints" | "providerModelPreferences"
  >,
): (model: string) => boolean {
  const savedModel = canonicalModel(provider, saved.model);
  const family = modelFamily(provider, savedModel);
  const visible = (slug: string) =>
    planIncludesModel(provider)(slug) && isContinuationModelVisible(provider, ask, slug);
  const replaced =
    family !== undefined &&
    !resolveQuotaAwareAutoProfiles(
      provider,
      visible,
      ask.requiredOptions,
      statesAutoTier(ask.routingConstraints),
      autoEffortTier(ask.routingConstraints),
    ).some((profile) => profile.model === savedModel);
  return (model) =>
    isContinuationModelVisible(provider, ask, model) &&
    (model === savedModel || (replaced && modelFamily(provider, model) === family));
}

/** What the next message of a started Auto chat needs from the account the chat stays on. */
export interface AutoContinuationAsk {
  /** The account rules of the chat; left out where the chat can still change them. */
  readonly accepts?: ((provider: ServerProvider, profile: ModelSelection) => boolean) | undefined;
  readonly routingConstraints?: AutoRouteConstraints | undefined;
  /** Options the message must run on. Without them the saved ones hold as far as the model has them. */
  readonly requiredOptions?: ModelSelection["options"];
  /** Prefers the saved options to the ones Auto would pick itself. */
  readonly keepsOptions?: boolean | undefined;
  readonly providerModelPreferences?: ServerSettingsValue["providerModelPreferences"] | undefined;
}

export type AutoContinuation =
  /** Nothing in the catalog rules it out. */
  | { readonly kind: "allowed" }
  | {
      readonly kind: "refused";
      readonly reason: "account" | "model" | "options" | "tier";
      readonly detail: string;
      readonly hiddenModelsBlocked?: true | undefined;
    };

/** The order in which a chat goes on with the versions of its model. */
const savedThenNewest = (
  left: { readonly isSaved: boolean; readonly version: string },
  right: { readonly isSaved: boolean; readonly version: string },
) =>
  Number(right.isSaved) - Number(left.isSaved) || compareModelVersions(right.version, left.version);

/** The versions of `saved`'s model that its account lists. */
function listedVersions(provider: ServerProvider, saved: ModelSelection) {
  const savedModel = canonicalModel(provider, saved.model);
  const family = modelFamily(provider, savedModel);
  return provider.models
    .flatMap((model) => {
      const { slug } = model;
      const isSaved = slug === savedModel;
      const version = quotaAwareAutoModelVersion(model);
      return isSaved || (family !== undefined && version?.family === family)
        ? [{ model, slug, isSaved, version: version?.version ?? "" }]
        : [];
    })
    .sort(savedThenNewest);
}

/** Options to ask a version for. The lowest `rank` comes first, also between accounts. */
interface OptionChoice {
  readonly options: ModelSelection["options"];
  readonly rank: number;
}

/** What the versions can keep of the saved options. Another version is better than another effort. */
function keptOptions(
  versions: ReturnType<typeof listedVersions>,
  saved: ModelSelection,
): ReadonlyArray<OptionChoice> {
  const catalogs = versions.map(({ model }) => model.capabilities?.optionDescriptors);
  // A version that does not describe its options says nothing about which one is the effort.
  const described = new Map(
    catalogs.flatMap((descriptors) =>
      (descriptors ?? []).map((option) => [option.id, isReasoningEffortOption(option)] as const),
    ),
  );
  const isEffort = (id: string) => described.get(id) ?? REASONING_EFFORT_OPTION_IDS.includes(id);
  const kept = new Map(
    catalogs.flatMap((descriptors) => {
      const options = acceptedOptionSelections(descriptors, saved.options);
      if (!options?.length) return [];
      const rank = options.some(({ id }) => isEffort(id)) ? 0 : 1;
      return [[JSON.stringify(options), { options, rank }] as const];
    }),
  );
  return [...kept.values()].sort((left, right) => left.rank - right.rank);
}

/** The options the next message can run on, best first; `undefined` leaves them to Auto. */
function optionChoices(
  versions: ReturnType<typeof listedVersions>,
  saved: ModelSelection,
  { requiredOptions, keepsOptions }: AutoContinuationAsk,
): ReadonlyArray<OptionChoice> {
  if (requiredOptions !== undefined) return [{ options: requiredOptions, rank: 0 }];
  const kept = keptOptions(versions, saved);
  return keepsOptions
    ? [...kept, { options: undefined, rank: 1 }]
    : [
        { options: undefined, rank: 0 },
        ...kept.map(({ options, rank }) => ({ options, rank: rank + 1 })),
      ];
}

/** One way to go on with a started chat on its account. */
export interface AutoContinuationWay {
  readonly requiredOptions: ModelSelection["options"];
  /** Whether a profile Auto offers for those options carries the chat on. */
  readonly continues: (provider: ServerProvider, offered: ModelSelection) => boolean;
}

interface ContinuationWay extends AutoContinuationWay, Pick<OptionChoice, "rank"> {
  /** The version it goes on with first. */
  readonly next: ReturnType<typeof listedVersions>[number];
  /** Whether the account's plan covers a version, or only its funding stops them all. */
  readonly included: boolean;
}

/** The ways to go on with `saved` on its account by what that lists, best first. */
function continuationWays(
  provider: ServerProvider,
  saved: ModelSelection,
  ask: AutoContinuationAsk,
): ReadonlyArray<ContinuationWay> {
  const versions = listedVersions(provider, saved);
  return optionChoices(versions, saved, ask)
    .flatMap(({ options: requiredOptions, rank }) => {
      const asked = { ...ask, requiredOptions };
      const continues = continuesSavedModel(provider, saved, asked);
      const firstOf = (includesModel: (slug: string) => boolean) => {
        const offered = new Set(
          offeredProfiles(provider, asked, includesModel).map(({ model }) => model),
        );
        return versions.find(({ slug }) => offered.has(slug) && continues(slug));
      };
      const covered = firstOf(planIncludesModel(provider));
      const next = covered ?? firstOf(() => true);
      if (next === undefined) return [];
      return [
        {
          requiredOptions,
          rank,
          next,
          included: covered !== undefined,
          continues: ({ instanceId }: ServerProvider, offered: ModelSelection) =>
            instanceId === saved.instanceId &&
            offered.instanceId === saved.instanceId &&
            continues(offered.model),
        },
      ];
    })
    .sort((left, right) => Number(right.included) - Number(left.included));
}

/** What the chat goes on with on its account when nothing but room and proof is missing. */
function continuationProfile(
  provider: ServerProvider,
  saved: ModelSelection,
  ask: AutoContinuationAsk,
) {
  const [way] = continuationWays(provider, saved, ask);
  return way?.included ? { ...way.next, rank: way.rank } : null;
}

/**
 * The ways to go on with `saved`, read from the very row an account is judged by: what it lists can
 * change between two readings. No other account can go on with it.
 */
export const autoContinuationWays =
  (saved: ModelSelection, ask: AutoContinuationAsk) =>
  (
    provider: ServerProvider,
    settings?: {
      readonly providerModelPreferences?:
        | ServerSettingsValue["providerModelPreferences"]
        | undefined;
    },
  ): ReadonlyArray<AutoContinuationWay> =>
    provider.instanceId === saved.instanceId
      ? continuationWays(
          provider,
          saved,
          settings?.providerModelPreferences !== undefined &&
            ask.providerModelPreferences === undefined
            ? { ...ask, providerModelPreferences: settings.providerModelPreferences }
            : ask,
        )
      : [];

const reachesTier = (
  provider: ServerProvider,
  slug: string,
  constraints: AutoRouteConstraints | undefined,
) => quotaAwareAutoTierDistance(listedModel(provider, slug), constraints) !== null;

/** Whether the rules and the tier of the work let it run on `profile`. */
export const allowsProfile = (
  { accepts, routingConstraints }: Pick<AutoContinuationAsk, "accepts" | "routingConstraints">,
  provider: ServerProvider,
  profile: ModelSelection,
) =>
  (accepts?.(provider, profile) ?? true) &&
  reachesTier(provider, profile.model, routingConstraints);

function offeredProfiles(
  provider: ServerProvider,
  ask: Pick<
    AutoContinuationAsk,
    "accepts" | "requiredOptions" | "routingConstraints" | "providerModelPreferences"
  >,
  includesModel: (slug: string) => boolean,
): ModelSelection[] {
  return resolveQuotaAwareAutoProfiles(
    provider,
    (slug) => includesModel(slug) && isContinuationModelVisible(provider, ask, slug),
    ask.requiredOptions,
    statesAutoTier(ask.routingConstraints),
    autoEffortTier(ask.routingConstraints),
  ).filter((profile) => allowsProfile(ask, provider, profile));
}

const MODELS_NAMED_IN_REFUSAL = 3;

/**
 * Whether Auto can continue a chat saved on `saved` on that account, judged by what the account
 * lists: its room, funding and rank change by the minute, and the router reports those.
 */
export function judgeAutoContinuation(
  provider: ServerProvider | undefined,
  saved: ModelSelection,
  ask: AutoContinuationAsk = {},
): AutoContinuation {
  if (!provider?.models.length || continuationWays(provider, saved, ask).length > 0)
    return { kind: "allowed" };

  const account = provider.instanceId;
  const nameOf = (slug: string) => autoDiagnosticModel(provider, slug);
  const savedCanonical = canonicalModel(provider, saved.model);
  const model = nameOf(savedCanonical) ?? "the chosen model";
  const versions = listedVersions(provider, saved);
  const minTier = ask.routingConstraints?.minTier;
  if (
    !isContinuationModelVisible(provider, ask, savedCanonical) &&
    !versions.some(({ slug }) => isContinuationModelVisible(provider, ask, slug))
  ) {
    return {
      kind: "refused",
      reason: "model",
      detail: `Auto cannot continue this chat with ${model} on ${account}, because it is hidden in Settings. Show it in Settings, choose another model, or use this chat without Auto.`,
      hiddenModelsBlocked: true,
    };
  }
  if (
    minTier !== undefined &&
    versions.length > 0 &&
    !versions.some(({ slug }) => reachesTier(provider, slug, ask.routingConstraints))
  )
    return {
      kind: "refused",
      reason: "tier",
      detail: `Auto cannot continue this chat with ${model} on ${account}, because its work asked for at least the ${minTier} tier. Choose a model of that tier, or use this chat without Auto.`,
    };
  const anyOptions = { ...ask, requiredOptions: undefined };
  if (continuationWays(provider, saved, anyOptions).length > 0)
    return {
      kind: "refused",
      reason: "options",
      detail: `Auto cannot run ${model} on ${account} with the options asked for. Choose other options, or use this chat without Auto.`,
    };
  if (continuationWays(provider, saved, { ...anyOptions, accepts: undefined }).length > 0)
    return {
      kind: "refused",
      reason: "account",
      detail: `Auto cannot continue this chat on ${account}, because that account does not support how this chat runs. Choose another account, or use this chat without Auto.`,
    };
  const offered = [
    ...new Set(
      offeredProfiles(provider, anyOptions, planIncludesModel(provider)).map(
        (profile) => profile.model,
      ),
    ),
  ];
  const named = offered.flatMap((slug) => nameOf(slug) ?? []).slice(0, MODELS_NAMED_IN_REFUSAL);
  const others = named.length === 0 ? "other models" : " and others";
  return {
    kind: "refused",
    reason: "model",
    detail:
      offered.length === 0
        ? `Auto offers no model on ${account} that can continue this chat. Choose another account, or use this chat without Auto.`
        : `Auto offers ${named.join(", ")}${named.length < offered.length ? others : ""} on ${account}, but not ${model} or another version of it. Choose a model Auto offers there, or use this chat without Auto.`,
  };
}

/** Whether the account lists `saved`'s model no more, which leaves Auto nothing to check room for. */
const droppedModel = (provider: ServerProvider, saved: ModelSelection) =>
  selectableModel(provider, saved.model) === null;

/** What the chat goes on with on each account that has it, best first, grouped by what is equal. */
function continuationsElsewhere(
  accounts: ReadonlyArray<ServerProvider>,
  saved: ModelSelection,
  ask: AutoContinuationAsk,
) {
  const ranked = accounts
    .flatMap((provider) => {
      const { instanceId } = provider;
      const next = continuationProfile(provider, { ...saved, instanceId }, ask);
      return next === null ? [] : [{ ...next, instanceId }];
    })
    .sort((left, right) => left.rank - right.rank || savedThenNewest(left, right));
  return Map.groupBy(ranked, ({ rank, slug }) => `${rank} ${slug}`).values();
}

type LimitFailoverInput = AccountRoutingContext &
  McpSignIns &
  LaunchInput & {
    readonly runtimeMode?: RuntimeMode | undefined;
    readonly ownProviderOnly: boolean;
  };

interface LimitFailoverPick {
  readonly selection: ModelSelection;
  readonly onCredits: boolean;
}

/**
 * Failover target for an existing chat at a usage limit, never on a pay-per-use account. Plan usage
 * comes before prepaid credits: a same-provider account, then the Auto model nearest the task's tier.
 * A chat that names its provider keeps its model there and leaves only for another's plan usage.
 * Plan usage on an account that must sign in to an MCP server again comes after signed-in accounts'.
 */
export function autoLimitFailoverTarget(
  context: LimitFailoverInput,
  observe?: ObserveAccount,
): ModelSelection | undefined {
  const signedIn = context.providers.filter(
    (provider) => pendingSignIns(context, provider.instanceId).length === 0,
  );
  const ready = searchLimitFailover(context, signedIn, observe);
  if ((ready && !ready.onCredits) || signedIn.length === context.providers.length)
    return ready?.selection;
  const widened = searchLimitFailover(context, context.providers, observe);
  return (widened?.onCredits === false ? widened : (ready ?? widened))?.selection;
}

function searchLimitFailover(
  context: LimitFailoverInput,
  providers: ReadonlyArray<ServerProvider>,
  observe?: ObserveAccount,
): LimitFailoverPick | undefined {
  const current = context.providers.find(
    (provider) => provider.instanceId === context.selection.instanceId,
  );
  if (!current) return undefined;
  // Restrict the search before ranking. A sibling that cannot resume the turn must not
  // hide a verified one, including when the next choice belongs to another driver.
  const input = {
    ...context,
    background: true,
    funding: "verified" as const,
    preferEarliestReset: context.scheduled === true,
    providers: providers.filter((provider) => supportsRuntimeMode(provider, context.runtimeMode)),
  };
  const original = canonicalModel(current, input.selection.model);
  const family = modelFamily(current, original);
  const named = input.recheck !== undefined && input.recheck.autoRunId === undefined;
  const alternatives = named
    ? []
    : driverFailoverModels(
        input.settings,
        input.providers,
        current.driver,
        input.routingConstraints,
      ).filter((profile) => canonicalModel(current, profile.model) !== original);
  let plan: { readonly selection: ModelSelection; readonly tierDistance: number } | undefined;
  let credit: ModelSelection | undefined;
  for (const profile of [input.selection, ...alternatives]) {
    const sameModel = !("tierDistance" in profile);
    const profiles = sameModel ? undefined : profile.profiles;
    const accounts = accountsWithRoom(
      {
        ...input,
        driver: current.driver,
        model: profile.model,
        automatic: !named,
        profiles,
        savedOptions: sameModel ? profile.options : undefined,
      },
      sameModel ? observe : undefined,
    );
    // A queue refusal can precede its account projection. Never retry it on that account.
    const target = accounts.find(
      (account) => (!sameModel && !input.recheck) || account.instanceId !== current.instanceId,
    );
    if (!target) continue;
    const account = input.providers.find(({ instanceId }) => instanceId === target.instanceId);
    const sameFamily =
      sameModel ||
      (family !== undefined && account && modelFamily(account, target.model) === family);
    const selection = {
      // Auto chooses the version there next, so it decides which options that one takes.
      ...(named
        ? selectionForAccount(input.providers, target, profile.options)
        : withModelSelectionOptions(
            { instanceId: target.instanceId, model: target.model },
            sameFamily && pickedModelOptions(input.selection.options)
              ? input.selection.options
              : (profiles?.get(target.instanceId)?.options ?? profile.options),
          )),
      quotaAwareAuto: true as const,
    };
    if (target.onCredits) {
      credit ??= selection;
      continue;
    }
    if (sameModel) return { selection, onCredits: false };
    plan = { selection, tierDistance: profile.tierDistance };
    break;
  }
  const cross = input.ownProviderOnly
    ? undefined
    : crossProviderRoutes(
        { ...input, selection: pinnedModelSelection(input.selection) },
        current.driver,
        { allowWhenFailoverOff: true, ...(observe ? { observe } : {}) },
      )[0];
  if (plan && (!cross || cross.onCredits || plan.tierDistance <= cross.tierDistance)) {
    return { selection: plan.selection, onCredits: false };
  }
  if (!cross || (cross.onCredits && (credit || named)))
    return credit && { selection: credit, onCredits: true };
  return {
    selection: { ...cross.selection, quotaAwareAuto: true },
    onCredits: cross.onCredits,
  };
}

interface FailoverRoomInput extends AccountRoutingContext {
  readonly projectId: ProjectId;
  readonly selection: ModelSelection;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
  readonly routingConstraints?: AutoRouteConstraints | undefined;
  readonly ownProviderOnly?: boolean | undefined;
}

/** The earliest known reset among the accounts that could run any of `searches`. */
function nextRoomAt(
  input: FailoverRoomInput,
  searches: ReadonlyArray<{
    readonly driver: ProviderDriverKind;
    readonly model: string;
    readonly automatic: boolean;
    readonly profiles?: AccountSearch["profiles"] | undefined;
  }>,
): number | null {
  const ends = searches.flatMap((search) =>
    accountsByLimitEnd({ ...input, background: true, funding: "verified", ...search }).flatMap(
      ({ instanceId, end }) =>
        end !== null &&
        Number.isFinite(end) &&
        supportsRuntimeMode(
          input.providers.find((provider) => provider.instanceId === instanceId),
          input.runtimeMode,
        )
          ? [end]
          : [],
    ),
  );
  return ends.length === 0 ? null : Math.min(...ends);
}

function crossProviderRoomSearches(input: FailoverRoomInput, driver: ProviderDriverKind) {
  return alternateLaunches(
    { ...input, selection: pinnedModelSelection(input.selection), background: true },
    driver,
    { allowWhenFailoverOff: true },
  ).map(({ selection, driver, automatic, profiles }) => ({
    driver,
    model: selection.model,
    automatic,
    profiles,
  }));
}

/**
 * Earliest known reset time at which another Auto-eligible model or provider gets room for a
 * started Auto thread waiting on limits.
 */
export function nextAutoFailoverRoomAt(input: FailoverRoomInput): number | null {
  const current = input.providers.find(
    (provider) => provider.instanceId === input.selection.instanceId,
  );
  if (current === undefined) return null;
  const currentCanonical = canonicalModel(current, input.selection.model);
  return nextRoomAt(input, [
    ...driverFailoverModels(
      input.settings,
      input.providers,
      current.driver,
      input.routingConstraints,
    )
      .filter((candidate) => canonicalModel(current, candidate.model) !== currentCanonical)
      .map(({ model, profiles }) => ({ driver: current.driver, model, automatic: true, profiles })),
    ...(input.ownProviderOnly ? [] : crossProviderRoomSearches(input, current.driver)),
  ]);
}

/** Earliest known reset time at which another provider gets room for a waiting chat that names its own. */
export function nextCrossProviderRoomAt(input: FailoverRoomInput): number | null {
  const current = input.providers.find(
    (provider) => provider.instanceId === input.selection.instanceId,
  );
  return current === undefined
    ? null
    : nextRoomAt(input, crossProviderRoomSearches(input, current.driver));
}

/**
 * Failover target from a scheduled task's saved `fallbackModelSelections` when a zero-work run
 * hits a usage limit. Prefers subscription plan room (same-provider account, then fallbacks in
 * configured order) over prepaid credits, and never selects the exact stopped account and model.
 */
export function scheduledFallbackFailoverTarget(
  input: AccountRoutingContext &
    McpSignIns & {
      readonly projectId: ProjectId;
      readonly selection: ModelSelection;
      readonly runtimeMode?: RuntimeMode | undefined;
      readonly fallbackModelSelections: ReadonlyArray<ModelSelection>;
    },
  sameProvider:
    | {
        readonly instanceId: ProviderInstanceId;
        readonly model: string;
        readonly onCredits: boolean;
      }
    | undefined,
  observe?: ObserveAccount,
): ModelSelection | undefined {
  if (sameProvider !== undefined && !sameProvider.onCredits) {
    return {
      ...input.selection,
      instanceId: sameProvider.instanceId,
      model: sameProvider.model,
    };
  }
  const current = input.providers.find(
    (provider) => provider.instanceId === input.selection.instanceId,
  );
  const currentCanonical =
    current === undefined ? input.selection.model : canonicalModel(current, input.selection.model);
  let creditFallback: ModelSelection | undefined;
  for (const fallback of input.fallbackModelSelections) {
    const named = input.providers.find((provider) => provider.instanceId === fallback.instanceId);
    const driver =
      named?.driver ??
      resolveFallbackProviderDriver({
        instanceId: fallback.instanceId,
        providers: input.providers,
        providerInstances: input.settings.providerInstances,
      });
    if (driver === undefined) continue;
    const accounts = accountsWithRoom(
      {
        ...input,
        background: true,
        driver,
        model: fallback.model,
        preferEarliestReset: true,
      },
      observe
        ? (instanceId, reason) => {
            const candidate = input.providers.find(
              (provider) => provider.instanceId === instanceId,
            );
            if (candidate?.driver === driver) observe(instanceId, reason);
          }
        : undefined,
    ).filter((account) => {
      if (
        current !== undefined &&
        driver === current.driver &&
        account.instanceId === input.selection.instanceId &&
        canonicalModel(current, account.model) === currentCanonical
      ) {
        return false;
      }
      return supportsRuntimeMode(
        input.providers.find((provider) => provider.instanceId === account.instanceId),
        input.runtimeMode,
      );
    });
    const pickFromTier = (tier: ReadonlyArray<(typeof accounts)[number]>) => {
      const preferred =
        named !== undefined
          ? tier.find(
              (candidate) =>
                candidate.instanceId === fallback.instanceId &&
                pendingSignIns(input, candidate.instanceId).length === 0,
            )
          : undefined;
      return preferred ?? tier[0];
    };
    const buildSelection = (account: (typeof accounts)[number]) => {
      const targetProvider = input.providers.find(
        (candidate) => candidate.instanceId === account.instanceId,
      );
      const targetDescriptors = modelsBySlug(targetProvider?.models ?? []).get(account.model)
        ?.capabilities?.optionDescriptors;
      const routedBase = pinnedModelSelection({
        ...fallback,
        instanceId: account.instanceId,
        model: account.model,
      });
      return withModelSelectionOptions(
        routedBase,
        acceptedOptionSelections(targetDescriptors, fallback.options),
      );
    };
    const planAccount = pickFromTier(accounts.filter((account) => !account.onCredits));
    if (planAccount !== undefined) {
      return buildSelection(planAccount);
    }
    if (creditFallback === undefined) {
      const creditAccount = pickFromTier(accounts.filter((account) => account.onCredits));
      if (creditAccount !== undefined) {
        creditFallback = buildSelection(creditAccount);
      }
    }
  }
  if (sameProvider !== undefined) {
    return {
      ...input.selection,
      instanceId: sameProvider.instanceId,
      model: sameProvider.model,
    };
  }
  return creditFallback;
}

/**
 * Earliest known reset time at which a scheduled task's `fallbackModelSelections` gets room.
 */
export function nextScheduledFallbackFailoverRoomAt(
  input: AccountRoutingContext & {
    readonly projectId: ProjectId;
    readonly selection: ModelSelection;
    readonly runtimeMode?: RuntimeMode | undefined;
    readonly fallbackModelSelections: ReadonlyArray<ModelSelection>;
  },
): number | null {
  const current = input.providers.find(
    (provider) => provider.instanceId === input.selection.instanceId,
  );
  const currentCanonical =
    current === undefined ? input.selection.model : canonicalModel(current, input.selection.model);
  let earliest = Infinity;
  for (const fallback of input.fallbackModelSelections) {
    const named = input.providers.find((provider) => provider.instanceId === fallback.instanceId);
    const driver =
      named?.driver ??
      resolveFallbackProviderDriver({
        instanceId: fallback.instanceId,
        providers: input.providers,
        providerInstances: input.settings.providerInstances,
      });
    if (driver === undefined) continue;
    for (const account of accountsByLimitEnd({
      ...input,
      background: true,
      driver,
      model: fallback.model,
    })) {
      if (account.end === null || !Number.isFinite(account.end)) continue;
      if (
        current !== undefined &&
        driver === current.driver &&
        account.instanceId === input.selection.instanceId &&
        canonicalModel(current, account.model) === currentCanonical
      ) {
        continue;
      }
      const provider = input.providers.find((entry) => entry.instanceId === account.instanceId);
      if (!supportsRuntimeMode(provider, input.runtimeMode)) continue;
      earliest = Math.min(earliest, account.end);
    }
  }
  return Number.isFinite(earliest) ? earliest : null;
}

interface StartedAutoInput extends LaunchInput {
  /** Whether Auto can go on with the chat on that model of the account. */
  readonly continues?: (instanceId: ProviderInstanceId, model: string) => boolean;
  readonly acceptsRecovery?: (
    context: AccountRoutingContext,
    instanceId: ProviderInstanceId,
    model: string,
  ) => boolean;
}

export type StartedAutoRoute =
  | { readonly kind: "unavailable" }
  | { readonly kind: "stay"; readonly selection: ModelSelection }
  | { readonly kind: "same_provider"; readonly selection: ModelSelection }
  /** Its account has room for Auto, but only for models that cannot go on with the chat. */
  | { readonly kind: "dropped" }
  | {
      readonly kind: "reroute";
      /** What the chat's own task asked Auto for. */
      readonly routingConstraints?: AutoRouteConstraints;
    };

/**
 * Decides whether a started Auto thread's next message can stay on its current account/model,
 * move to another subscription account of the same provider, or needs full quota-aware Auto
 * re-routing across models/providers.
 */
export function startedAutoRoute(
  input: AccountRoutingContext & McpSignIns & StartedAutoInput,
): StartedAutoRoute {
  const owner = pinnedModelSelection(input.selection);
  const current = input.providers.find((provider) => provider.instanceId === owner.instanceId);
  if (current === undefined) return { kind: "reroute" };
  const admission = automaticAccountEligibility(current, { ...input, model: owner.model });
  const acceptsRecovery = (instanceId: ProviderInstanceId, model: string) =>
    input.acceptsRecovery?.(input, instanceId, model) ?? true;
  const continues = (instanceId: ProviderInstanceId, model: string) =>
    input.continues?.(instanceId, model) ?? true;
  const canStay =
    admission.kind === "eligible" &&
    !admission.onCredits &&
    pendingSignIns(input, current.instanceId).length === 0 &&
    continues(current.instanceId, admission.model);
  if (canStay && acceptsRecovery(current.instanceId, admission.model)) {
    return { kind: "stay", selection: owner };
  }
  const target = accountsWithRoom({
    ...input,
    funding: "verified",
    background: true,
    driver: current.driver,
    model: owner.model,
    savedOptions: owner.options,
    preferEarliestReset: input.scheduled === true,
  }).find(
    (account) =>
      account.instanceId !== current.instanceId &&
      !account.onCredits &&
      pendingSignIns(input, account.instanceId).length === 0 &&
      continues(account.instanceId, account.model) &&
      acceptsRecovery(account.instanceId, account.model),
  );
  if (target !== undefined) {
    // Auto chooses the version there next, so it decides which of these options that one takes.
    const { instanceId, model } = target;
    return {
      kind: "same_provider",
      selection: withModelSelectionOptions({ instanceId, model }, owner.options),
    };
  }
  // If only scarcity ruled the owner out, preserve the guard's deferral so workers retry.
  return canStay ? { kind: "stay", selection: owner } : { kind: "reroute" };
}

/** The fallback model selection, when it or another account of its provider can take the launch now. */
function fallbackLaunch(
  input: AccountRoutingContext & { readonly projectId: ProjectId; readonly background?: boolean },
  signedOut: ServerProvider,
): ModelSelection | null {
  const fallback = input.settings.fallbackModelSelection;
  if (!fallback) return null;
  const driver = resolveFallbackProviderDriver({
    instanceId: fallback.instanceId,
    providers: input.providers,
    providerInstances: input.settings.providerInstances,
  });
  if (driver === undefined) return null;
  const named = input.providers.find((candidate) => candidate.instanceId === fallback.instanceId);
  const ordered = orderProviderInstancesForFailover(
    input.settings.providerInstanceFailoverOrder,
    input.providers.filter(
      (candidate) =>
        candidate.driver === driver &&
        candidate.instanceId !== signedOut.instanceId &&
        candidate.instanceId !== fallback.instanceId &&
        !isPayPerUseAccount(candidate),
    ),
  );
  const candidates =
    named !== undefined && named.instanceId !== signedOut.instanceId && !isPayPerUseAccount(named)
      ? [named, ...ordered]
      : ordered;
  for (const provider of candidates) {
    const model = runnableModel(provider, { ...input, model: fallback.model });
    if (model === null || accountLimitEnd(provider, input, model) !== null) continue;
    const base = { ...fallback, instanceId: provider.instanceId, model };
    const descriptors = modelsBySlug(provider.models).get(model)?.capabilities?.optionDescriptors;
    return withModelSelectionOptions(base, acceptedOptionSelections(descriptors, fallback.options));
  }
  return null;
}

export interface LaunchLimit {
  readonly instanceId: ProviderInstanceId;
  /** The provider's reset or T3's bounded hold end, as an ISO time. */
  readonly limitedUntil: string | null;
  /** How the account's prepaid credits stand; omitted when it has none T3 could spend. */
  readonly credits?: ProviderCreditUse;
}

export class UnknownAccountError extends Schema.TaggedError<UnknownAccountError>()(
  "UnknownAccountError",
  { instanceId: ProviderInstanceId },
) {}
interface UsageWait {
  readonly driver: ProviderDriverKind;
  readonly end: number;
  readonly accounts: ReadonlyArray<ProviderInstanceId>;
}

/** When every account is limited, when the first gets room; null when one has room or none can run. */
function waitForRoom(
  driver: ProviderDriverKind,
  accounts: ReadonlyArray<{ readonly instanceId: ProviderInstanceId; readonly end: number | null }>,
): UsageWait | null {
  const ends = accounts.flatMap((account) => (account.end === null ? [] : [account.end]));
  return accounts.length === 0 || ends.length < accounts.length
    ? null
    : { driver, end: Math.min(...ends), accounts: accounts.map((account) => account.instanceId) };
}

/**
 * The accounts a thread on `selection` can start on, usage aside: where routing puts it, or with
 * switching on any account of its provider, each with when its limits end and when its plan has
 * room again.
 */
function selectionAccounts(
  input: AccountRoutingContext &
    LaunchInput & {
      readonly runtimeMode?: RuntimeMode | undefined;
      readonly autoRouted?: boolean | undefined;
    },
  selection: ModelSelection,
) {
  const own = input.providers.find((provider) => provider.instanceId === selection.instanceId);
  if (own === undefined) return null;
  const isAuto = selection.quotaAwareAuto === true || input.autoRouted === true;
  const search = {
    ...input,
    driver: own.driver,
    model: selection.model,
    background: true,
    ...(input.workspaceFundingByModel !== undefined || input.workspaceFunding !== undefined
      ? { funding: "recovery" as const }
      : {}),
  };
  const accounts = input.providers.flatMap((provider) => {
    let model: string;
    let end: number | null;
    if (provider === own) {
      const selectedModel = runnableModel(own, {
        ...input,
        model: selection.model,
        allowHidden: !isAuto,
      });
      if (selectedModel === null) return [];
      model = selectedModel;
      end = accountLimitEnd(own, input, model);
    } else {
      if (
        !input.settings.failoverLimitedThreads ||
        !supportsRuntimeMode(provider, input.runtimeMode)
      )
        return [];
      const admission = accountSearchEligibility(provider, search);
      if (admission.kind !== "eligible" && admission.kind !== "usage_limited") return [];
      model = admission.model;
      end = admission.limitedUntilMs;
    }
    return [
      {
        instanceId: provider.instanceId,
        end,
        planEnd: accountLimitDetail(provider, input, model, usedUpWindowEnd)?.end ?? null,
      },
    ];
  });
  return { driver: own.driver, accounts };
}

/** When the first eligible account gets room, including alternate providers if this turn can move. */
function selectionWait(
  input: AccountRoutingContext & LaunchInput,
  selection: ModelSelection,
): UsageWait | null {
  const own = selectionAccounts(input, selection);
  const blocked = own === null ? null : waitForRoom(own.driver, own.accounts);
  if (blocked === null) return null;
  const backgroundDisallowed =
    isBackgroundContext(input) &&
    !isProviderInstanceBackgroundAllowed(input.settings, selection.instanceId);
  const waits = [blocked];
  for (const { selection: alternate, driver, automatic, profiles } of alternateLaunches(
    input,
    blocked.driver,
    { allowWhenFailoverOff: backgroundDisallowed },
  )) {
    const accounts = accountsByLimitEnd({
      ...input,
      background: true,
      driver,
      model: alternate.model,
      automatic,
      profiles,
    });
    if (accounts.length === 0) continue;
    const wait = waitForRoom(driver, accounts);
    if (wait === null) return null;
    waits.push(wait);
  }
  const first = waits.reduce((earliest, wait) => (wait.end < earliest.end ? wait : earliest));
  return { ...first, accounts: [...new Set(waits.flatMap((wait) => wait.accounts))] };
}

function launchWait(input: AccountRoutingContext & LaunchInput): UsageWait | null {
  if (input.selection.quotaAwareAuto === true) return null;
  const primary = routeNamedLaunch({ ...input, mcpSignInsNeeded: new Map() });
  return selectionWait(input, primary.selection);
}

/** The limited thread's own provider, with the first reset the thread can actually use. */
function startedThreadWait(
  input: AccountRoutingContext &
    LaunchInput & {
      readonly runtimeMode?: RuntimeMode | undefined;
      readonly autoRouted?: boolean | undefined;
    },
) {
  const own = selectionAccounts(input, input.selection);
  return own === null ? null : waitForRoom(own.driver, own.accounts);
}

/** Delegation can use any account of the provider that can run in the project. Auto never picks a
 * hidden model, so a pool only hidden models draw on neither opens the account nor closes it. */
function delegateWait(
  input: AccountRoutingContext & { readonly projectId: ProjectId },
  driver: ProviderDriverKind,
): UsageWait | null {
  return waitForRoom(
    driver,
    input.providers.flatMap((provider) => {
      const models = provider.models.filter(
        (model) => !isModelHiddenForProvider(input.settings, provider.instanceId, model),
      );
      return provider.driver === driver &&
        !isPayPerUseAccount(provider) &&
        canAccountRun(provider, input.settings, input.projectId, { background: true }) &&
        (provider.models.length === 0 || models.length > 0)
        ? [
            {
              instanceId: provider.instanceId,
              end: accountLimitEnd({ ...provider, models }, input),
            },
          ]
        : [];
    }),
  );
}

export interface ThreadLimitStand {
  /** The provider every account of which is out of usage. */
  readonly driver: ProviderDriverKind;
  /** When the first account this thread can use gets room back, as an ISO time. */
  readonly until: string;
  /** Plan-usage accounts of other providers that can run now; spending prepaid credits is never offered. */
  readonly alternatives: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly model: string;
  }>;
  /** Why automatic switching did not move this chat to another account. */
  readonly reason?: ProviderThreadLimitWaitReason;
}

/**
 * Whether a thread has no account left on its provider and stays there until the user moves it
 * (or until usage returns), which accounts of other providers could take it, and why automatic
 * switching did not move it. Null when its provider has room, when the thread moves on its own, or
 * when usage is not what prevents the turn.
 */
export function threadLimitStand(
  input: AccountRoutingContext &
    McpSignIns & {
      readonly selection: ModelSelection;
      readonly projectId: ProjectId;
      readonly runtimeMode: RuntimeMode;
      readonly autoRouted?: boolean | undefined;
      readonly routingConstraints?: AutoRouteConstraints | undefined;
      readonly reach: LimitReach;
    },
): ThreadLimitStand | null {
  const isAuto = input.selection.quotaAwareAuto === true || input.autoRouted === true;
  const wait = startedThreadWait(input);
  if (wait === null) return null;
  const { runtimeMode, reach } = input;
  const ownProviderOnly = reach.kind === "own_provider";
  const unproven = new Set<ProviderInstanceId>();
  if (
    !isAuto &&
    failoverLimitedLaunch(
      {
        ...input,
        recheck: { threadLimited: false, staysOnAccount: false, runtimeMode, reach },
      },
      (instanceId, kind) => {
        if (kind === "funding_unverified") unproven.add(instanceId);
      },
    ).failover !== null
  )
    return null;
  let sawFundingUnverified = false;
  let sawOtherLimited = false;
  const observeEligibility = (_id: ProviderInstanceId, kind: AccountEligibility) => {
    if (kind === "funding_unverified") sawFundingUnverified = true;
    else if (kind === "usage_limited") sawOtherLimited = true;
  };
  const noRoomReason = (): ProviderThreadLimitWaitReason => {
    if (sawFundingUnverified) return "funding_unverified";
    return sawOtherLimited ? "all_accounts_limited" : "no_other_accounts";
  };
  if (input.settings.failoverLimitedThreads) {
    const siblingSearch = {
      ...input,
      driver: wait.driver,
      model: input.selection.model,
      background: true,
      ...(input.workspaceFundingByModel !== undefined || input.workspaceFunding !== undefined
        ? { funding: "recovery" as const }
        : {}),
    };
    for (const provider of input.providers) {
      if (
        provider.driver !== wait.driver ||
        provider.instanceId === input.selection.instanceId ||
        !supportsRuntimeMode(provider, input.runtimeMode)
      )
        continue;
      observeEligibility(
        provider.instanceId,
        accountSearchEligibility(provider, siblingSearch).kind,
      );
    }
  }
  const seenAlternatives = new Set<ProviderInstanceId>();
  const alternatives = crossProviderSearches(input, wait.driver).flatMap(
    ({ selection, driver, automatic, profiles }) =>
      accountsWithRoom(
        {
          ...input,
          mcpSignInsNeeded: new Map(),
          driver,
          model: selection.model,
          automatic,
          profiles,
          funding: "recovery",
        },
        observeEligibility,
      ).flatMap((account) => {
        if (
          account.onCredits ||
          seenAlternatives.has(account.instanceId) ||
          !supportsRuntimeMode(
            input.providers.find((entry) => entry.instanceId === account.instanceId),
            input.runtimeMode,
          )
        )
          return [];
        seenAlternatives.add(account.instanceId);
        return [{ instanceId: account.instanceId, driver, model: account.model }];
      }),
  );
  if (isAuto) {
    if (input.settings.failoverLimitedThreads) {
      if (alternatives.length > 0 && !ownProviderOnly) return null;
      const current = input.providers.find(
        (provider) => provider.instanceId === input.selection.instanceId,
      );
      if (current !== undefined) {
        const currentCanonical = canonicalModel(current, input.selection.model);
        for (const candidate of driverFailoverModels(
          input.settings,
          input.providers,
          current.driver,
          input.routingConstraints,
        )) {
          if (canonicalModel(current, candidate.model) === currentCanonical) continue;
          const room = accountsWithRoom(
            {
              ...input,
              mcpSignInsNeeded: new Map(),
              background: true,
              driver: current.driver,
              model: candidate.model,
              automatic: true,
              profiles: candidate.profiles,
              funding: "recovery",
            },
            observeEligibility,
          ).some(
            (account) =>
              !account.onCredits &&
              supportsRuntimeMode(
                input.providers.find((entry) => entry.instanceId === account.instanceId),
                input.runtimeMode,
              ),
          );
          if (room) return null;
        }
      }
      const nextAutoReset = nextAutoFailoverRoomAt({ ...input, ownProviderOnly });
      const until = limitEndIso(Math.min(wait.end, nextAutoReset ?? Infinity));
      if (until === null) return null;
      return {
        driver: wait.driver,
        until,
        alternatives: [],
        reason: noRoomReason(),
      };
    }
    const until = limitEndIso(wait.end);
    if (until === null) return null;
    return {
      driver: wait.driver,
      until,
      alternatives,
      reason: "switching_off",
    };
  }
  const switching = input.settings.failoverLimitedThreads;
  const nextRoom =
    switching && reach.kind === "any_provider" && alternatives.length === 0
      ? nextCrossProviderRoomAt(input)
      : null;
  const until = limitEndIso(Math.min(wait.end, nextRoom ?? Infinity));
  if (until === null) return null;
  // A chat that may leave its provider can still wait out a near reset beside an account whose plan
  // is confirmed. No reason describes that.
  const reason: ProviderThreadLimitWaitReason | undefined = !switching
    ? "switching_off"
    : alternatives.length === 0
      ? noRoomReason()
      : ownProviderOnly
        ? "pinned_provider"
        : alternatives.some(({ instanceId }) => unproven.has(instanceId))
          ? "funding_unverified"
          : undefined;
  return {
    driver: wait.driver,
    until,
    alternatives,
    ...(reason === undefined ? {} : { reason }),
  };
}

export interface UsageBlock {
  /** The provider whose accounts are all out of usage; of several, the one that gets room last. */
  readonly driver: ProviderDriverKind;
  /** When the first of that provider's accounts gets room, as an ISO time. */
  readonly until: string | null;
  /** Every out-of-usage account that keeps the run from starting. */
  readonly accounts: ReadonlyArray<ProviderInstanceId>;
  /** Saved fallbacks that resolved to no eligible account for this check, with why. */
  readonly unresolvedFallbacks?: ReadonlyArray<ScheduledTaskRunUnresolvedFallback>;
}

interface ScheduledContinuation {
  readonly runtimeMode?: RuntimeMode;
  readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
}

interface ScheduledUsageRequest {
  readonly planOnly?: true | undefined;
  readonly selection: ModelSelection | null;
  readonly projectId: ProjectId;
  readonly delegates: ReadonlyArray<ProviderDriverKind>;
  readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
  readonly requesterThreadId?: ThreadId;
  readonly continuation?: ScheduledContinuation & {
    readonly currentInstanceId: ProviderInstanceId | null;
  };
  readonly cachedOnly?: boolean;
}

/** Where a limited scheduled run goes: another account of its provider, else its saved fallbacks. */
function scheduledRunTarget(
  input: AccountRoutingContext &
    McpSignIns &
    Pick<LaunchInput, "projectId" | "selection"> & {
      readonly runtimeMode?: RuntimeMode | undefined;
      readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
    },
  driver: ProviderDriverKind,
  siblingFunding?: "recovery",
): ModelSelection | undefined {
  const { instanceId, model } = input.selection;
  const sibling = accountsWithRoom({
    ...input,
    background: true,
    driver,
    model,
    preferEarliestReset: true,
    ...(siblingFunding && { funding: siblingFunding }),
  }).find(
    (account) =>
      account.instanceId !== instanceId &&
      supportsRuntimeMode(
        input.providers.find((entry) => entry.instanceId === account.instanceId),
        input.runtimeMode,
      ),
  );
  return scheduledFallbackFailoverTarget(
    { ...input, fallbackModelSelections: input.fallbackModelSelections ?? [] },
    sibling,
  );
}

function scheduledContinuationTarget(
  input: AccountRoutingContext & McpSignIns & LaunchInput & ScheduledContinuation,
): ModelSelection | undefined {
  if (!input.settings.failoverLimitedThreads) return undefined;
  const { instanceId, model } = input.selection;
  const source = input.providers.find((entry) => entry.instanceId === instanceId);
  return source === undefined || accountLimitEnd(source, input, model) === null
    ? undefined
    : scheduledRunTarget(input, source.driver);
}

function continuationWait(input: AccountRoutingContext & LaunchInput & ScheduledContinuation) {
  const wait = startedThreadWait(input);
  if (wait === null) return null;
  let end = wait.end;
  const fallbacks = input.fallbackModelSelections;
  if (input.settings.failoverLimitedThreads && fallbacks?.length) {
    if (scheduledContinuationTarget({ ...input, mcpSignInsNeeded: new Map() }) !== undefined)
      return null;
    const reset = nextScheduledFallbackFailoverRoomAt({
      ...input,
      fallbackModelSelections: fallbacks,
    });
    if (reset !== null) end = Math.min(end, reset);
  }
  return Number.isFinite(end) ? { ...wait, end } : null;
}

/**
 * Why a run should not start now: every account a new thread on `selection` could start on, or
 * every account of a provider it delegates to, is out of usage. Null when it can start, or when
 * no account could run it at all, which is not a usage limit. A continuation uses the resolved
 * account of the existing thread. A null selection judges only the delegates.
 */
export function usageBlock(
  input: AccountRoutingContext &
    ScheduledUsageRequest & {
      readonly background?: boolean | undefined;
      readonly scheduled?: boolean | undefined;
    },
): UsageBlock | null {
  const waits = [
    input.selection === null || input.selection.quotaAwareAuto
      ? null
      : input.continuation === undefined
        ? launchWait({ ...input, selection: input.selection })
        : continuationWait({ ...input, ...input.continuation, selection: input.selection }),
    ...scheduledWorkflowParticipants(input.delegates).map(({ targets }) =>
      delegateWait(input, targets[0].driverKind),
    ),
  ].filter((wait) => wait !== null);
  if (waits.length === 0) return null;
  const last = waits.reduce((latest, wait) => (wait.end > latest.end ? wait : latest));
  const unresolvedFallbacks = unresolvedFallbackSelections(input);
  return {
    driver: last.driver,
    until: limitEndIso(last.end),
    accounts: [...new Set(waits.flatMap((wait) => wait.accounts))],
    ...(unresolvedFallbacks.length > 0 ? { unresolvedFallbacks } : {}),
  };
}

/** A limited account's usage is read again at most this often, so a limit that ended early frees it. */
const USAGE_PROBE_INTERVAL_MS = 60 * 60_000;
/**
 * A held Codex account is read this long after its refusal and as often after, since Codex says
 * whether the account may be used again, as after a banked reset.
 */
const ALLOWED_PROBE_INTERVAL_MS = 10 * 60_000;
/** How often the held accounts are listed to find the ones due a read. */
const HOLD_RELEASE_SCAN_MS = 60_000;

/** Whether a fresh reading frees a held account. */
type ReadingFrees = (provider: ServerProvider, nowMs: number) => boolean;
/** The ten-minute Codex path frees only on Codex's explicit yes; silence leaves the hourly path. */
const providerAllows: ReadingFrees = (provider) => provider.usageLimits?.usageAllowed === true;
const usageHasRoom: ReadingFrees = (provider, nowMs) => {
  if (isPayPerUseAccount(provider)) return false;
  const limits = provider.usageLimits;
  const readAt = fullReadAt(limits);
  if (!limits || !readAt) return false;
  if (limits.usageAllowed !== undefined) return limits.usageAllowed;
  // A partial window published after the full read cannot clear a persisted refusal.
  return (
    limits.windows.some((window) => usageWindowAppliesToModel(provider, window, null)) &&
    limits.windows.every((window) => (window.observedAt ?? readAt) === readAt) &&
    exhaustedUsageWindow(provider, nowMs) === undefined
  );
};

/** The thread new work is for, which decides whether the prepaid credits the user allowed apply. */
interface CreditRequest {
  readonly requesterThreadId?: ThreadId | undefined;
}

/** Why a turn may not start on an account: it would spend prepaid credits the user did not allow. */
export type CreditRefusal =
  | { readonly credits: "unverified" }
  | {
      readonly credits: Exclude<PrepaidCreditSpend.CreditGrantState, "granted">;
      /** When the plan usage it would run on comes back. */
      readonly limitedUntil: string;
    };

/** A turn running on prepaid credits its allowance no longer lets it spend. */
export interface CreditOverrun {
  readonly run: OrchestrationV2Run;
  readonly refusal: CreditRefusal;
}

/** What a turn refused or stopped for a credit refusal tells the user. */
export function creditRefusalMessage(refusal: CreditRefusal): string {
  if (refusal.credits === "unverified")
    return "Codex could not verify this account's current plan allowance and prepaid balance. Retry after the account's usage refreshes.";
  const used = `This account's plan usage is used up until ${refusal.limitedUntil}, and work on it now would spend its prepaid credits.`;
  switch (refusal.credits) {
    case "not_enabled":
      return `${used} Spending them is off. Only you can turn it on, with Spend prepaid credits in Settings → Providers & models.`;
    case "out_of_scope":
      return `${used} You allowed them only for other threads' work.`;
    case "cap_reached":
      return `${used} The credits you allowed it are spent. Only you can raise the cap, in Settings → Providers & models.`;
  }
}

export class AccountRouting extends Context.Service<
  AccountRouting,
  {
    /** The account and model a pinned selection's next turn runs on (`routeAccount`). */
    readonly route: (
      input: {
        readonly planOnly: true | undefined;
        readonly selection: ModelSelection;
        readonly projectId: ProjectId;
        readonly currentInstanceId: ProviderInstanceId | null;
        readonly currentHoldsThinking?: boolean | undefined;
        readonly scheduled?: boolean;
        readonly background?: boolean | undefined;
        readonly observe?: ObserveAccount;
        readonly scheduledContinuation?: ScheduledContinuation;
      } & CreditRequest,
    ) => Effect.Effect<ModelSelection>;
    /** A held task keeps the routing requirements it was created with. */
    readonly getAutoRoutingConstraints: ProjectionStore.ProjectionStoreV2Shape["getAutoRoutingConstraints"];
    /** Accounts and observations available for a fresh quota-aware selection at its destination. */
    readonly quotaCandidateContext: (
      input: AutoQuotaCandidateRequest,
    ) => Effect.Effect<
      AutoQuotaCandidateContext,
      ServerSettingsError | ProjectionStore.ProjectionStoreV2Error
    >;
    /**
     * Subscription accounts that can run this model: plan usage before prepaid credits, signed-in
     * MCP before pending sign-in, then healthy with live usage, unread, and soft-draining; within
     * each tier, final-day weekly reset, headroom, next weekly reset, then saved failover order.
     */
    readonly accountsWithRoom: (
      input: {
        readonly driver: ProviderDriverKind;
        readonly planOnly?: true | undefined;
        readonly projectId: ProjectId;
        readonly model: string;
        readonly background?: boolean | undefined;
        readonly funding?: "verified";
        /** The destination directory of the actual launch, including a worktree. */
        readonly cwd?: string;
      } & CreditRequest,
    ) => Effect.Effect<
      ReadonlyArray<{
        readonly instanceId: ProviderInstanceId;
        readonly model: string;
        readonly mcpSignInsNeeded: ReadonlyArray<string>;
        /** New work on it spends the prepaid credits the user turned on, not plan usage. */
        readonly onCredits: boolean;
      }>
    >;
    /** Account-wide usage limits for the requester's new work, ending at the provider reset or T3 hold end. */
    readonly limits: (input?: CreditRequest) => Effect.Effect<{
      readonly accounts: ReadonlyMap<ProviderInstanceId, string | null>;
      /** Accounts in `accounts` whose end is T3's guess, not a reset the provider read. */
      readonly estimated: ReadonlySet<ProviderInstanceId>;
      readonly models: ReadonlyMap<ProviderInstanceId, ReadonlySet<string>>;
      /** How each account's prepaid credits stand for this work; absent for accounts without any. */
      readonly credits: ReadonlyMap<ProviderInstanceId, ProviderCreditUse>;
      /** What the user allowed each account to spend of its prepaid credits, and what is left. */
      readonly grants: ReadonlyMap<ProviderInstanceId, ProviderCreditGrant>;
    }>;
    /**
     * Ends the recorded holds of an account, so its next turn tries it again, and says whether the
     * requester's new work can start on it now: a used-up plan still holds it unless the work may
     * spend the prepaid credits the user allowed. A refusal after this holds it again.
     */
    readonly retryAccount: (
      instanceId: ProviderInstanceId,
      request?: CreditRequest,
    ) => Effect.Effect<ProviderRetryUsageLimitResult, UnknownAccountError>;
    /**
     * Why a turn of this thread may not start on the account: its plan usage for `model` is used
     * up, so it would spend prepaid credits the user did not allow it; null when it may start.
     * Judged from a reading of the account no older than CREDIT_READING_MAX_AGE_MS.
     */
    readonly creditRefusal: (input: {
      readonly threadId: ThreadId;
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
    }) => Effect.Effect<CreditRefusal | null>;
    /** What judges the prepaid credits the user allowed for this thread's work, as every launch reads it. */
    readonly creditAccess: (
      requesterThreadId: ThreadId,
    ) => Effect.Effect<PrepaidCreditSpend.CreditAccess>;
    /**
     * The turns running or waiting on accounts whose plan usage is used up that the current
     * readings no longer let spend prepaid credits: spending is off, the allowance leaves their
     * thread out, or the count reached the cap.
     */
    readonly creditOverruns: Effect.Effect<ReadonlyArray<CreditOverrun>>;
    /** `threadLimitStand` for a stored thread, judged as every launch judges usage; null when it is not limited. */
    readonly threadLimitStand: (threadId: ThreadId) => Effect.Effect<ThreadLimitStand | null>;
    /** The accounts `retryAccount` can release, and the ones ChatGPT's app cap stopped. */
    readonly holds: Effect.Effect<ReadonlyArray<ProviderUsageHold>>;
    /** The usage-limited account a new thread on `selection` would start on, or null if it has room. */
    readonly launchLimit: (
      input: {
        readonly selection: ModelSelection;
        readonly planOnly?: true | undefined;
        readonly projectId: ProjectId;
        readonly allowFailover?: boolean;
        readonly background?: boolean | undefined;
      } & CreditRequest,
    ) => Effect.Effect<LaunchLimit | null>;
    /**
     * The account a new thread starts on, and why, when its named one is out of plan usage, signed
     * out, or must sign in to an MCP server again. Lists MCP servers first (bounded wait), so a
     * machine no client polls sees fresh sign-in state. Auto selections stay as they are.
     */
    readonly failoverLaunch: (
      input: LaunchInput &
        CreditRequest & {
          readonly discoverMcpSignIns?: boolean;
          /**
           * Lets a recheck start providers to prove the funding of the accounts it could move to.
           * Leave it out while holding a thread's lock: only proofs already read count then.
           */
          readonly probeFunding?: true;
        },
    ) => Effect.Effect<LaunchRoute>;
    /**
     * Checks whether a started Auto thread's current account still has subscription plan room,
     * can move to another account of the same provider, or needs Auto to re-route it elsewhere.
     */
    readonly routeStartedAuto?: (
      input: StartedAutoInput &
        CreditRequest & {
          /** What the message needs of the account and the version it continues on. */
          readonly ask?: AutoContinuationAsk;
          /**
           * No route proved the saved model on its account, so Auto must offer it there. Otherwise
           * the chat keeps it for as long as the account lists it.
           */
          readonly unproven?: boolean | undefined;
          /** Starts no provider to read what accounts list in the chat's folder, as for a check. */
          readonly cachedModelsOnly?: boolean | undefined;
          /** The run whose routing constraints the message carries on, unless `ask` names some. */
          readonly autoRunId?: RunId | undefined;
        },
    ) => Effect.Effect<StartedAutoRoute>;
    /**
     * Whether Auto can continue a started chat on the account and model of `selection`, from what
     * that account lists in the chat's folder. `cachedOnly` starts no provider to read that.
     */
    readonly autoContinuation: (
      input: Pick<LaunchInput, "selection" | "projectId" | "cwd"> &
        CreditRequest &
        AutoContinuationAsk & { readonly cachedOnly: boolean },
    ) => Effect.Effect<AutoContinuation>;
    /**
     * `usageBlock` for a scheduled occurrence. The usage of each account in the way is read again
     * first, at most once an hour per account, and a reading that shows room lifts its recorded
     * holds. A failed check returns null, so it never keeps a task from running.
     */
    readonly scheduledRunBlock: (input: ScheduledUsageRequest) => Effect.Effect<UsageBlock | null>;
    /** Saved fallbacks that resolve to no eligible subscription account on this machine, with why. */
    readonly unresolvedFallbacks?: (input: {
      readonly projectId: ProjectId;
      readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
      readonly background?: boolean | undefined;
      readonly scheduled?: boolean | undefined;
    }) => Effect.Effect<ReadonlyArray<ScheduledTaskRunUnresolvedFallback>>;
    /**
     * Reads the usage of each held Codex account at most every 10 minutes, and lifts its holds as
     * soon as Codex says the account may be used again. True when it lifted one. A failed read
     * leaves the hold to its reset.
     */
    readonly releaseAllowedHolds: Effect.Effect<boolean>;
    /**
     * Verifies workspace-scoped funding for runnable, non-limited candidate accounts of waiting
     * threads, deduplicating probes across threads sharing the same `(instanceId, cwd, model)`.
     */
    readonly workspaceFundingForThreads?: (input: {
      readonly threads: ReadonlyArray<{
        readonly id: ThreadId;
        readonly projectId: ProjectId;
        readonly worktreePath?: string | null | undefined;
        readonly modelSelection: ModelSelection;
        readonly planOnly: true | undefined;
        readonly auto?: boolean | undefined;
        /** The thread may leave its provider without a saved fallback (`limitReach`). */
        readonly crossProvider?: boolean | undefined;
        readonly fallbackModelSelections?: ReadonlyArray<ModelSelection> | undefined;
        readonly routingConstraints?: AutoRouteConstraints | undefined;
      }>;
      readonly providers: ReadonlyArray<ServerProvider>;
      readonly settings: AccountRoutingContext["settings"];
      readonly recordedLimits: AccountRoutingContext["recordedLimits"];
      readonly nowMs: number;
      readonly creditAccessByThread?: ReadonlyMap<ThreadId, PrepaidCreditSpend.CreditAccess>;
    }) => Effect.Effect<
      ReadonlyMap<
        ThreadId,
        ReadonlyMap<ProviderInstanceId, ReadonlyMap<string, ServerProviderFunding>>
      >
    >;
    /**
     * What a limited thread's recovery is decided from while its lock is held: only workspace
     * funding already proven counts. Null while that cannot be told, because a read failed or
     * `proveQueuedFunding` has not checked this thread's accounts yet.
     */
    readonly queuedRecoveryContext?: (
      thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
    ) => Effect.Effect<
      (AccountRoutingContext & McpSignIns & { readonly settings: ServerSettingsValue }) | null
    >;
    /**
     * Whether Settings now hides the model Auto chose for a message that has yet to start. It reads
     * only the cached catalog, so queue admission can ask it under the thread lock.
     */
    readonly autoModelHidden: (
      settings: ServerSettingsValue,
      selection: ModelSelection,
    ) => Effect.Effect<boolean>;
    /**
     * Proves the workspace funding that queued work behind a usage limit could move on, and says
     * whether any account answered. It can start providers, so call it before taking the lock.
     */
    readonly proveQueuedFunding?: (threadId: ThreadId) => Effect.Effect<boolean>;
  }
>()("t3/orchestration-v2/AccountRouting") {}

const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

// The instance's own CODEX_HOME is the login home when no home path is set.
const codexSignIn = (instance: ProviderInstanceConfig | undefined, platform: NodeJS.Platform) =>
  Option.match(decodeCodexSettings(instance?.config ?? {}), {
    onNone: () => "",
    onSome: (codex) =>
      JSON.stringify([
        codex.setupMode === "managed",
        codex.privateLogin === true,
        codex.homePath,
        codex.shadowHomePath,
        instance?.environment?.findLast(
          (variable) =>
            mergedProviderInstanceEnvironmentName(variable.name, platform) === "CODEX_HOME",
        )?.value ?? null,
      ]),
  });

/** Codex accounts whose settings moved them to another login, which no refusal of the old one binds. */
export function codexSignInChanges(
  previous: ProviderInstanceConfigMap,
  current: ProviderInstanceConfigMap,
  platform: NodeJS.Platform,
): Array<ProviderInstanceId> {
  return [...new Set([...Object.keys(previous), ...Object.keys(current)])].flatMap((key) => {
    const id = ProviderInstanceId.make(key);
    const before = Object.hasOwn(previous, id) ? previous[id] : undefined;
    const after = Object.hasOwn(current, id) ? current[id] : undefined;
    if (before?.driver !== CODEX_DRIVER && after?.driver !== CODEX_DRIVER) return [];
    return codexSignIn(before, platform) === codexSignIn(after, platform) ? [] : [id];
  });
}
const USAGE_PROBE_TIMEOUT = "20 seconds";
// Codex spends credits as soon as the plan runs out, so a turn start does not trust an older reading.
const CREDIT_READING_MAX_AGE_MS = 2 * 60_000;

function creditObservationFresh(at: string | undefined, nowMs: number): boolean {
  const age = nowMs - Date.parse(at ?? "");
  return age >= 0 && age <= CREDIT_READING_MAX_AGE_MS;
}

/** A Codex account with prepaid credits whose reading is too old to judge spending them from. */
function creditReadingIsStale(provider: ServerProvider | undefined, model: string, nowMs: number) {
  if (
    !provider?.usageLimits ||
    !canSpendCodexPlanCredits(provider) ||
    codexCreditStanding(provider, nowMs) === null
  )
    return false;
  const limits = provider.usageLimits;
  const full = fullReadAt(limits);
  const relevant = limits.windows.filter(
    (window) =>
      window.id === "individual" ||
      usageWindowAppliesToModel(provider, window, canonicalModel(provider, model)),
  );
  return [full, creditsReadAt(limits), ...relevant.map((window) => window.observedAt ?? full)].some(
    (at) => !creditObservationFresh(at, nowMs),
  );
}

export const readActiveRunCounts = Effect.fn("AccountRouting.readActiveRunCounts")(
  function* (
    read: ProjectionStore.ProjectionStoreV2["Service"]["getRunsUnderwayOn"],
    providers: ReadonlyArray<ServerProvider>,
    driver?: ProviderDriverKind,
  ) {
    const groups = Map.groupBy(
      providers.filter(
        (provider) => provider.enabled && (driver === undefined || provider.driver === driver),
      ),
      (provider) => provider.driver,
    );
    const ids = [...groups.values()].flatMap((group) =>
      group.length > 1 ? group.map((provider) => provider.instanceId) : [],
    );
    const counts = new Map<ProviderInstanceId, number>();
    if (ids.length === 0) return counts;
    const runs = yield* read(ids);
    for (const { providerInstanceId } of runs)
      counts.set(providerInstanceId, (counts.get(providerInstanceId) ?? 0) + 1);
    return counts;
  },
  (effect) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.account-routing.runs-underway-unavailable", {
          cause,
        }).pipe(Effect.as(new Map<ProviderInstanceId, number>())),
      ),
    ),
);

const MCP_LIST_CONCURRENCY = 4;

/**
 * The MCP sign-ins each account that account switching could pick still needs. `discover` reads a
 * list no older than MCP_LIST_MAX_AGE and lists again when there is none, waiting a bounded time,
 * for launches; `loaded` only reads what a list already found, for paths that must not wait or
 * start a provider. Routing only steers, so an account whose servers cannot be read is left out.
 */
export const readMcpSignIns = Effect.fn("AccountRouting.readMcpSignIns")(function* (
  mcp: ProviderMcp.ProviderMcp["Service"],
  input: {
    readonly settings: Pick<ServerSettingsValue, "failoverLimitedThreads">;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly nowMs: number;
    readonly mode: "discover" | "loaded";
    readonly automatic?: boolean;
    /** Only this provider's accounts, when the choice is among them. */
    readonly driver?: ProviderDriverKind;
  },
) {
  if (
    !input.automatic &&
    !input.settings.failoverLimitedThreads &&
    !input.providers.some(
      (provider) =>
        isPayPerUseAccount(provider) &&
        (input.driver === undefined || provider.driver === input.driver),
    )
  )
    return new Map<ProviderInstanceId, Array<string>>();
  const servers = (instanceId: ProviderInstanceId) =>
    input.mode === "loaded"
      ? mcp.listLoaded(instanceId, ProviderMcp.MCP_LIST_MAX_AGE)
      : mcp.discover(instanceId);
  const accounts = input.providers.filter(
    (provider) =>
      (input.automatic || providerKnowsModelRoom(provider, input)) &&
      (input.driver === undefined || provider.driver === input.driver) &&
      ProviderMcp.canListMcpServers(provider, input.nowMs),
  );
  const found = yield* Effect.forEach(
    accounts,
    (provider) =>
      servers(provider.instanceId).pipe(
        Effect.map(
          Option.map(
            (listed) =>
              [
                provider.instanceId,
                listed.filter(ProviderMcp.needsMcpSignIn).map((server) => server.name),
              ] as const,
          ),
        ),
      ),
    { concurrency: MCP_LIST_CONCURRENCY },
  );
  return new Map(
    found.flatMap((entry) =>
      Option.isSome(entry) && entry.value[1].length > 0 ? [entry.value] : [],
    ),
  );
});

export const layer = Layer.effect(
  AccountRouting,
  Effect.gen(function* () {
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const mcp = yield* ProviderMcp.ProviderMcp;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const settingsChanges = yield* serverSettings.subscribeChanges;
    const platform = yield* HostProcess.Platform;
    // Without a database nothing is counted against a cap, so no account spends prepaid credits.
    const ledger = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
    const projectStore = Option.getOrUndefined(
      yield* Effect.serviceOption(ProjectStore.ProjectStoreV2),
    );
    /** The account with the models it lists in this folder; null when nothing could read them. */
    const folderAccount = Effect.fnUntraced(function* (
      provider: ServerProvider,
      cwd: string | null,
      cachedOnly: boolean,
    ) {
      const read = providerRegistry.autoWorkspaceModels;
      if (read === undefined) return provider;
      const recent = yield* read({ provider, cwd, cachedOnly: true });
      const models =
        recent === null && !cachedOnly ? yield* read({ provider, cwd, cachedOnly }) : recent;
      if (models === undefined) return provider;
      return models === null ? null : { ...provider, models };
    });
    const resolveCwd = Effect.fnUntraced(function* (input: {
      readonly cwd?: string | null | undefined;
      readonly projectId: ProjectId;
      readonly requesterThreadId?: ThreadId | undefined;
      readonly projectRoots?: Map<ProjectId, string | null>;
    }) {
      if (input.cwd) return input.cwd;
      if (input.requesterThreadId !== undefined) {
        const shell = yield* projections
          .getThreadShell(input.requesterThreadId)
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
            ),
          );
        if (shell?.worktreePath) return shell.worktreePath;
      }
      if (input.projectRoots?.has(input.projectId)) {
        return input.projectRoots.get(input.projectId) ?? null;
      }
      if (projectStore === undefined) return null;
      const project = yield* projectStore
        .get(input.projectId)
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeedNone,
          ),
        );
      const root = Option.isSome(project) ? project.value.workspaceRoot : null;
      input.projectRoots?.set(input.projectId, root);
      return root;
    });
    const collectWorkspaceCandidatePairs = (input: {
      readonly providers: ReadonlyArray<ServerProvider>;
      readonly settings: AccountRoutingContext["settings"];
      readonly projectId: ProjectId;
      readonly selection: ModelSelection;
      readonly recordedLimits: AccountRoutingContext["recordedLimits"];
      readonly nowMs: number;
      readonly creditAccess?: PrepaidCreditSpend.CreditAccess | undefined;
      readonly includeCrossProvider: boolean;
      readonly includeSameDriverAutoModels?: boolean | undefined;
      readonly fallbackModelSelections?: ReadonlyArray<ModelSelection> | undefined;
      readonly routingConstraints?: AutoRouteConstraints | undefined;
      readonly background?: boolean | undefined;
      readonly scheduled?: boolean | undefined;
    }): Array<{ readonly provider: ServerProvider; readonly model: string }> => {
      if (!input.providers.some((provider) => provider.auth.fundingScope === "workspace")) {
        return [];
      }
      const pairs = new Map<
        string,
        { readonly provider: ServerProvider; readonly model: string }
      >();
      const addModelForDriver = (
        driver: ProviderDriverKind,
        requestedModel: string,
        automatic?: boolean,
      ) => {
        for (const provider of input.providers) {
          if (provider.driver !== driver || provider.auth.fundingScope !== "workspace") continue;
          if (isPayPerUseAccount(provider) || isCodexCloudAccount(provider)) continue;
          const model = runnableModel(provider, {
            settings: input.settings,
            projectId: input.projectId,
            model: requestedModel,
            background: input.background,
            scheduled: input.scheduled,
            automatic,
          });
          if (model === null) continue;
          const modelFunding = modelsBySlug(provider.models).get(model)?.funding;
          if (modelFunding === "metered" || modelFunding === "unknown") continue;
          const limitInput: LimitInput = {
            settings: input.settings,
            recordedLimits: input.recordedLimits,
            nowMs: input.nowMs,
            ...(input.creditAccess === undefined ? {} : { creditAccess: input.creditAccess }),
          };
          const { limit, usageAllowed } = usageStanding(provider, limitInput, model);
          if (limit !== null || !usageAllowed) continue;
          pairs.set(`${provider.instanceId}\0${model}`, { provider, model });
        }
      };
      const current = input.providers.find(
        (provider) => provider.instanceId === input.selection.instanceId,
      );
      if (current !== undefined) {
        addModelForDriver(current.driver, input.selection.model);
        if (input.includeSameDriverAutoModels) {
          for (const profile of driverFailoverModels(
            input.settings,
            input.providers,
            current.driver,
            input.routingConstraints,
          )) {
            addModelForDriver(current.driver, profile.model, true);
          }
        }
      }
      if (input.includeCrossProvider) {
        const fallbacks = [
          ...(input.fallbackModelSelections ?? []),
          ...(input.settings.fallbackModelSelection == null
            ? []
            : [input.settings.fallbackModelSelection]),
        ];
        for (const fallback of fallbacks) {
          const driver = resolveFallbackProviderDriver({
            instanceId: fallback.instanceId,
            providers: input.providers,
            providerInstances: input.settings.providerInstances,
          });
          if (driver !== undefined) addModelForDriver(driver, fallback.model);
        }
        const drivers = new Set(
          input.providers
            .filter(
              (provider) =>
                provider.auth.fundingScope === "workspace" &&
                (current === undefined || provider.driver !== current.driver),
            )
            .map((provider) => provider.driver),
        );
        for (const driver of drivers) {
          for (const profile of driverFailoverModels(
            input.settings,
            input.providers,
            driver,
            input.routingConstraints,
          )) {
            addModelForDriver(driver, profile.model, true);
          }
        }
      }
      return [...pairs.values()];
    };
    type WorkspaceFundingRequest = {
      readonly cwd: string;
      readonly provider: ServerProvider;
      readonly model: string;
    };
    const workspaceFundingKey = ({ cwd, provider, model }: WorkspaceFundingRequest) =>
      `${provider.instanceId}\0${cwd}\0${model}`;
    // The registry keeps only a priced reading. Without this, every sweep of a waiting chat would
    // start a provider process again for each account that just failed to prove its funding.
    const unprovenFundingUntilMs = new Map<string, number>();
    // Bounds how long a queue waits for a first proof: once tried, an unread account is unproven.
    const queuedFundingTriedUntilMs = new Map<ThreadId, number>();
    const readWorkspaceFunding = Effect.fnUntraced(function* (
      requests: ReadonlyArray<WorkspaceFundingRequest>,
      mode: "cached" | "probe",
    ) {
      const results = new Map<string, ServerProviderFunding>();
      if (requests.length === 0) return results;
      const observed = Object.hasOwn(providerRegistry, "observedWorkspaceFunding")
        ? providerRegistry.observedWorkspaceFunding
        : undefined;
      const probe =
        mode === "probe" && Object.hasOwn(providerRegistry, "fundingForWorkspace")
          ? providerRegistry.fundingForWorkspace
          : undefined;
      const unanswered = Effect.catchCause((cause: Cause.Cause<never>) =>
        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed("unknown" as const),
      );
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      for (const [key, untilMs] of unprovenFundingUntilMs)
        if (untilMs <= nowMs) unprovenFundingUntilMs.delete(key);
      yield* Effect.forEach(
        new Map(requests.map((request) => [workspaceFundingKey(request), request])),
        ([key, request]) =>
          Effect.gen(function* () {
            const cached =
              observed === undefined ? "unknown" : yield* observed(request).pipe(unanswered);
            if (cached !== "unknown") {
              results.set(key, cached);
              return;
            }
            if (unprovenFundingUntilMs.has(key)) {
              results.set(key, "unknown");
              return;
            }
            if (probe === undefined) return;
            const funding = yield* probe(request).pipe(unanswered);
            if (funding !== "included")
              unprovenFundingUntilMs.set(key, nowMs + MIN_FAILOVER_WAIT_MS);
            results.set(key, funding);
          }),
        { concurrency: 4, discard: true },
      );
      return results;
    });
    /** One thread's readings by account and model, or undefined when none was read. */
    const fundingByModel = (
      requests: ReadonlyArray<WorkspaceFundingRequest>,
      verdicts: ReadonlyMap<string, ServerProviderFunding>,
    ) => {
      const byInstance = new Map<ProviderInstanceId, Map<string, ServerProviderFunding>>();
      for (const request of requests) {
        const verdict = verdicts.get(workspaceFundingKey(request));
        if (verdict === undefined) continue;
        const { instanceId } = request.provider;
        const byModel = byInstance.get(instanceId) ?? new Map<string, ServerProviderFunding>();
        byInstance.set(instanceId, byModel.set(request.model, verdict));
      }
      return byInstance.size > 0 ? byInstance : undefined;
    };
    const resolveWorkspaceFundingForSelection = Effect.fnUntraced(function* (
      input: Parameters<typeof collectWorkspaceCandidatePairs>[0] & {
        readonly cwd?: string | null | undefined;
        readonly requesterThreadId?: ThreadId | undefined;
      },
      mode: "cached" | "probe",
    ) {
      const pairs = collectWorkspaceCandidatePairs(input);
      if (pairs.length === 0) return undefined;
      const cwd = yield* resolveCwd(input);
      if (cwd === null) return undefined;
      const requests = pairs.map((pair) => ({ ...pair, cwd }));
      return fundingByModel(requests, yield* readWorkspaceFunding(requests, mode));
    });
    const logCreditSpendFailure = Effect.catchCause((cause) =>
      Effect.logWarning("orchestration-v2.account-routing.credit-spend-failed", { cause }),
    );
    // Forgets the count of every allowance the user removed, and counts a new one from now.
    const settleCreditGrants = (settings: LimitInput["settings"]) =>
      ledger === undefined
        ? Effect.void
        : PrepaidCreditSpend.forgetUngrantedSpend(ledger, settings).pipe(
            Effect.andThen(providerRegistry.getProviders),
            Effect.flatMap((providers) =>
              PrepaidCreditSpend.recordCreditBalances(ledger, providers, settings),
            ),
            logCreditSpendFailure,
          );
    if (ledger !== undefined) {
      // An allowance removed while the server was down starts again from zero.
      yield* PrepaidCreditSpend.ensureCreditSpendTable(ledger).pipe(
        Effect.andThen(serverSettings.getSettings),
        Effect.flatMap(settleCreditGrants),
        logCreditSpendFailure,
      );
      // Decisions count the reading they use; this counts the readings between them too.
      yield* forkParked(
        Stream.runForEach(providerRegistry.streamChanges, (providers) =>
          serverSettings.getSettings.pipe(
            Effect.flatMap((settings) =>
              PrepaidCreditSpend.recordCreditBalances(ledger, providers, settings),
            ),
            logCreditSpendFailure,
          ),
        ),
      );
    }
    let instances = (yield* serverSettings.getSettings.pipe(Effect.orDie)).providerInstances;
    yield* forkParked(
      Stream.runForEach(settingsChanges, (settings) => {
        const changed = codexSignInChanges(instances, settings.providerInstances, platform);
        instances = settings.providerInstances;
        return Effect.forEach(
          changed,
          (instanceId) =>
            DateTime.now.pipe(
              Effect.flatMap((now) => projections.liftUsageLimitHolds(instanceId, now)),
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.account-routing.sign-in-lift-failed", {
                  instanceId,
                  cause,
                }),
              ),
            ),
          { discard: true },
        ).pipe(Effect.andThen(settleCreditGrants(settings)));
      }),
    );
    const readCreditAccess = Effect.fn("AccountRouting.readCreditAccess")(
      function* (
        settings: LimitInput["settings"],
        providers: ReadonlyArray<ServerProvider>,
        requesterThreadId: ThreadId | undefined,
        previewAtMs?: number,
      ) {
        const grants = PrepaidCreditSpend.creditGrants(settings);
        if (grants.size === 0 || ledger === undefined) return PrepaidCreditSpend.NO_CREDIT_ACCESS;
        const preview =
          previewAtMs === undefined
            ? undefined
            : providers.filter((provider) =>
                creditObservationFresh(creditsReadAt(provider.usageLimits), previewAtMs),
              );
        if (preview === undefined)
          yield* PrepaidCreditSpend.recordCreditBalances(ledger, providers, settings);
        const scoped = [...grants.values()].some((grant) => grant.threadIds !== undefined);
        return {
          spent: yield* PrepaidCreditSpend.readCreditSpend(ledger, preview),
          requesters:
            requesterThreadId === undefined
              ? []
              : scoped
                ? yield* PrepaidCreditSpend.requesterThreads(
                    projections.getThreadShell,
                    requesterThreadId,
                  )
                : [requesterThreadId],
        } satisfies PrepaidCreditSpend.CreditAccess;
      },
      // Credits are money: when the count or the requester cannot be read, nothing spends them.
      (effect) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.account-routing.credit-access-unavailable", {
              cause,
            }).pipe(Effect.as(PrepaidCreditSpend.NO_CREDIT_ACCESS)),
          ),
        ),
    );
    // Advisory reads may omit the limits. Automatic admission reads the projection directly.
    const readLimits = (now: DateTime.Utc, providers: ReadonlyArray<ServerProvider>) =>
      projections.getUsageLimitedProviderInstances(now, runLiftsScope(providers)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.account-routing.limits-unavailable", {
            cause,
          }).pipe(
            Effect.as(
              new Map<ProviderInstanceId, ReadonlyArray<ProjectionStore.RecordedUsageLimit>>(),
            ),
          ),
        ),
      );
    const readUsageBlock = Effect.fn("AccountRouting.readUsageBlock")(function* (
      input: ScheduledUsageRequest & { readonly background: true; readonly scheduled: true },
    ) {
      const now = yield* DateTime.now;
      const providers = providersForBilling(yield* providerRegistry.getProviders, input.planOnly);
      const recordedLimits = yield* readLimits(now, providers);
      const settings = yield* serverSettings.getSettings;
      const context = {
        ...input,
        settings,
        providers,
        recordedLimits,
        nowMs: DateTime.toEpochMillis(now),
        creditAccess: yield* readCreditAccess(settings, providers, input.requesterThreadId),
      };
      const named = providers.find((entry) => entry.instanceId === input.selection?.instanceId);
      const selection =
        input.selection !== null &&
        input.continuation !== undefined &&
        named !== undefined &&
        isPayPerUseAccount(named)
          ? routeAccount({
              ...context,
              ...input.continuation,
              selection: input.selection,
              mcpSignInsNeeded: yield* readMcpSignIns(mcp, { ...context, mode: "loaded" }),
            })
          : input.selection;
      const block = usageBlock({ ...context, selection });
      return { block, providers, recordedLimits };
    });
    const probedAt = yield* Ref.make(new Map<ProviderInstanceId, number>());
    // Only a full read after the last refusal can say it no longer holds; a streamed update moves
    // `checkedAt` without reading the permission. A wrong lift costs one refused turn an hour. The
    // provider's own answer outranks its percentages, and the lift ends at the read, so a refusal
    // recorded after it still holds.
    const probeAccount = Effect.fn("AccountRouting.probeAccount")(
      function* (instanceId: ProviderInstanceId, lastRefusedAtMs: number, frees: ReadingFrees) {
        const providers = yield* providerRegistry
          .refreshInstance(instanceId)
          .pipe(Effect.timeout(USAGE_PROBE_TIMEOUT));
        const provider = providers.find((entry) => entry.instanceId === instanceId);
        const usage = provider?.usageLimits;
        const readAtMs = Date.parse(fullReadAt(usage) ?? "");
        if (
          provider === undefined ||
          usage === undefined ||
          usage.unavailable !== undefined ||
          !(readAtMs > lastRefusedAtMs) ||
          !frees(provider, DateTime.toEpochMillis(yield* DateTime.now))
        ) {
          return false;
        }
        yield* projections.liftUsageLimitHolds(instanceId, DateTime.makeUnsafe(readAtMs));
        yield* Effect.logInfo("orchestration-v2.account-routing.probe-found-room", { instanceId });
        return true;
      },
      (effect, instanceId) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.account-routing.probe-failed", {
              instanceId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        ),
    );
    const creditReads = yield* KeyedLock.make<ProviderInstanceId>();
    // Guarded by `creditReads`: when each account's last read for a turn start began.
    const creditReadStartedAt = new Map<ProviderInstanceId, number>();
    // The readings, with this account's read again when older than CREDIT_READING_MAX_AGE_MS. A
    // failed read leaves the old one; creditOverruns then stops a turn once a reading shows it
    // spending credits it may not.
    const readCreditsFresh = Effect.fn("AccountRouting.readCreditsFresh")(function* (
      instanceId: ProviderInstanceId,
      model: string,
    ) {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const providers = yield* providerRegistry.getProviders;
      if (
        !creditReadingIsStale(
          providers.find((entry) => entry.instanceId === instanceId),
          model,
          nowMs,
        )
      )
        return providers;
      return yield* creditReads.withLock(
        instanceId,
        Effect.gen(function* () {
          // Turns that start together wait for one read, failed or not.
          if ((creditReadStartedAt.get(instanceId) ?? -Infinity) >= nowMs)
            return yield* providerRegistry.getProviders;
          creditReadStartedAt.set(instanceId, DateTime.toEpochMillis(yield* DateTime.now));
          return yield* providerRegistry.refreshInstance(instanceId).pipe(
            Effect.timeout(USAGE_PROBE_TIMEOUT),
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.credit-read-failed", {
                instanceId,
                cause,
              }).pipe(Effect.andThen(providerRegistry.getProviders)),
            ),
          );
        }),
      );
    });
    // Why this thread's work on `model` may not spend the account's prepaid credits, judged from
    // these readings; null while the plan has room or there are no credits, as the provider decides.
    const judgeCredits = Effect.fn("AccountRouting.judgeCredits")(function* (input: {
      readonly settings: LimitInput["settings"];
      readonly providers: ReadonlyArray<ServerProvider>;
      readonly provider: ServerProvider;
      readonly threadId: ThreadId;
      readonly model: string;
      readonly nowMs: number;
    }) {
      const { provider, nowMs } = input;
      if (provider.usageLimits === undefined || !canSpendCodexPlanCredits(provider)) return null;
      const window = exhaustedUsageWindow(provider, nowMs, canonicalModel(provider, input.model));
      if (window === undefined || codexCreditStanding(provider, nowMs) !== "usable") return null;
      const state = PrepaidCreditSpend.creditGrantState(
        input.settings,
        provider.instanceId,
        yield* readCreditAccess(input.settings, input.providers, input.threadId),
      );
      return state === "granted"
        ? null
        : ({
            credits: state,
            limitedUntil: DateTime.formatIso(
              DateTime.makeUnsafe(usageWindowLimitEnd(provider.usageLimits, window)),
            ),
          } satisfies CreditRefusal);
    });
    const releaseScannedAt = yield* Ref.make(-Infinity);
    return {
      releaseAllowedHolds: Effect.gen(function* () {
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const scan = yield* Ref.modify(releaseScannedAt, (last) =>
          nowMs - last >= HOLD_RELEASE_SCAN_MS ? [true, nowMs] : [false, last],
        );
        if (!scan) return false;
        const providers = yield* providerRegistry.getProviders;
        const recorded = yield* readLimits(now, providers);
        // ChatGPT's app cap is not ordinary usage, so its holds keep the hourly path.
        const held = providers.flatMap((provider) => {
          const refusals = recorded.get(provider.instanceId) ?? [];
          return provider.enabled &&
            provider.driver === CODEX_DRIVER &&
            refusals.length > 0 &&
            refusals.every(
              (refusal) => refusal.appCap === undefined && refusal.authRefreshFailure === undefined,
            )
            ? [
                {
                  instanceId: provider.instanceId,
                  lastRefusedAtMs: Math.max(
                    ...refusals.map((refusal) => Date.parse(refusal.refusedAt)),
                  ),
                },
              ]
            : [];
        });
        const due = yield* Ref.modify(probedAt, (probed) => {
          const accounts = held.filter(
            ({ instanceId, lastRefusedAtMs }) =>
              nowMs - Math.max(lastRefusedAtMs, probed.get(instanceId) ?? -Infinity) >=
              ALLOWED_PROBE_INTERVAL_MS,
          );
          if (accounts.length === 0) return [accounts, probed] as const;
          const next = new Map(probed);
          for (const { instanceId } of accounts) next.set(instanceId, nowMs);
          return [accounts, next] as const;
        });
        const found = yield* Effect.forEach(
          due,
          ({ instanceId, lastRefusedAtMs }) =>
            probeAccount(instanceId, lastRefusedAtMs, providerAllows),
          { concurrency: "unbounded" },
        );
        return found.some(Boolean);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.account-routing.hold-release-failed", {
            cause,
          }).pipe(Effect.as(false)),
        ),
        Effect.withSpan("AccountRouting.releaseAllowedHolds"),
      ),
      scheduledRunBlock: Effect.fn("AccountRouting.scheduledRunBlock")(
        function* (input) {
          const scheduledInput = { ...input, background: true, scheduled: true } as const;
          const read = yield* readUsageBlock(scheduledInput);
          if (read.block === null || input.cachedOnly) return read.block;
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const probeable = read.block.accounts.flatMap((instanceId) => {
            const usage = read.providers.find(
              (provider) => provider.instanceId === instanceId,
            )?.usageLimits;
            if (usage === undefined || usage.unavailable?.reason === "unsupported") return [];
            const lastRefusedAtMs = Math.max(
              -Infinity,
              ...(read.recordedLimits.get(instanceId) ?? []).map((refusal) =>
                Date.parse(refusal.refusedAt),
              ),
            );
            return [{ instanceId, lastRefusedAtMs }];
          });
          const due = yield* Ref.modify(probedAt, (probed) => {
            const accounts = probeable.filter(
              ({ instanceId, lastRefusedAtMs }) =>
                nowMs - Math.max(lastRefusedAtMs, probed.get(instanceId) ?? -Infinity) >=
                USAGE_PROBE_INTERVAL_MS,
            );
            if (accounts.length === 0) return [accounts, probed] as const;
            const next = new Map(probed);
            for (const { instanceId } of accounts) next.set(instanceId, nowMs);
            return [accounts, next] as const;
          });
          const found = yield* Effect.forEach(
            due,
            ({ instanceId, lastRefusedAtMs }) =>
              probeAccount(instanceId, lastRefusedAtMs, usageHasRoom),
            { concurrency: "unbounded" },
          );
          return found.some(Boolean) ? (yield* readUsageBlock(scheduledInput)).block : read.block;
        },
        // Skipping only saves usage; without the check the task runs as it always did.
        (effect) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.scheduled-run-block-failed", {
                cause,
              }).pipe(Effect.as(null)),
            ),
          ),
      ),
      unresolvedFallbacks: Effect.fn("AccountRouting.unresolvedFallbacks")(
        function* (input) {
          if (!input.fallbackModelSelections?.length) return [];
          const now = yield* DateTime.now;
          const providers = yield* providerRegistry.getProviders;
          const settings = yield* serverSettings.getSettings;
          return unresolvedFallbackSelections({
            ...input,
            settings,
            providers,
            recordedLimits: yield* readLimits(now, providers),
            nowMs: DateTime.toEpochMillis(now),
          });
        },
        (effect) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.unresolved-fallbacks-failed", {
                cause,
              }).pipe(Effect.as([] as ReadonlyArray<ScheduledTaskRunUnresolvedFallback>)),
            ),
          ),
      ),
      getAutoRoutingConstraints: projections.getAutoRoutingConstraints,
      quotaCandidateContext: Effect.fn("AccountRouting.quotaCandidateContext")(function* (input) {
        const settings = yield* serverSettings.getSettings;
        const targets = input.seats.flatMap((seat) => {
          if (seat.targets) return Array.from(seat.targets);
          const pin = settings.delegatedTaskModelSelections[seat.role ?? "general"];
          return pin && !pin.quotaAwareAuto
            ? [{ providerInstanceId: pin.instanceId, model: pin.model }]
            : [];
        });
        const catalog = (provider: ServerProvider) => {
          const bySlug = modelsBySlug(provider.models);
          const planAllowed = planIncludesModel(provider);
          const allowed = (slug: string) =>
            planAllowed(slug) &&
            !isModelHiddenForProvider(settings, provider.instanceId, bySlug.get(slug) ?? { slug });
          const models = new Set<string>();
          const groups: ModelSelection[][] = [];
          const addProfiles = (
            options: ModelSelection["options"],
            accepts: (profile: ModelSelection) => boolean = () => true,
          ) => {
            const profiles = resolveQuotaAwareAutoProfiles(
              provider,
              allowed,
              options,
              input.includeTierAlternatives,
              input.effortTier,
            ).filter(accepts);
            if (profiles.length) groups.push(profiles);
            for (const profile of profiles) models.add(profile.model);
            return profiles[0];
          };
          const asks: ReadonlyArray<AutoContinuationWay> = input.continuation?.(
            provider,
            settings,
          ) ?? [{ requiredOptions: input.requiredOptions, continues: () => true }];
          const [required] = asks.flatMap(
            ({ requiredOptions, continues }) =>
              addProfiles(
                requiredOptions,
                (profile) =>
                  (input.acceptsSelection?.(provider, profile) ?? true) &&
                  continues(provider, profile),
              ) ?? [],
          );
          const standard = input.seats.length ? addProfiles([]) : undefined;
          const base = standard ?? required;
          const named = new Set<string>();
          for (const target of targets) {
            if (
              target.environmentId ||
              (target.driverKind && target.driverKind !== provider.driver) ||
              (target.providerInstanceId && target.providerInstanceId !== provider.instanceId)
            )
              continue;
            if (target.model) {
              if (allowed(target.model)) {
                models.add(target.model);
                named.add(target.model);
              }
            } else if (target.options?.length) {
              const providerOptionIds = provider.models.flatMap(
                (m) => m.capabilities?.optionDescriptors ?? [],
              );
              const targetOptions = withLegacyThinkingLevelOption(
                providerOptionIds,
                target.options,
              );
              addProfiles(targetOptions);
              for (const { requiredOptions: asked } of asks) {
                if (!asked?.length) continue;
                const requiredOptions = withLegacyThinkingLevelOption(providerOptionIds, asked);
                addProfiles([
                  ...new Map([...targetOptions, ...requiredOptions].map((o) => [o.id, o])).values(),
                ]);
              }
            }
          }
          return { provider, base, models, groups, named, bySlug };
        };
        const permitted = (provider: ServerProvider) =>
          input.registered.has(provider.instanceId) &&
          (input.acceptsAccount?.(provider) ?? true) &&
          resolveProjectProviderInstanceEnabled(settings, input.projectId, provider.instanceId) &&
          (!input.background || isProviderInstanceBackgroundAllowed(settings, provider.instanceId));
        const configured = (provider: ServerProvider) =>
          !isPayPerUseAccount(provider) && permitted(provider);
        const local = (provider: ServerProvider) =>
          configured(provider) && isAccountReady(provider);
        const unverifiedCatalogs = new Set<ProviderInstanceId>();
        const workspaceCatalogs = Effect.fn("AccountRouting.workspaceCatalogs")(function* (
          rows: ReadonlyArray<ServerProvider>,
          cachedOnly: boolean,
        ) {
          const read = providerRegistry.autoWorkspaceModels;
          const { cwd, starting } = input;
          if (!read) return rows;
          return yield* Effect.forEach(
            rows,
            (provider) =>
              local(provider)
                ? (provider.instanceId === starting?.instanceId
                    ? Effect.succeed(starting.models)
                    : read({ provider, cwd, cachedOnly })
                  ).pipe(
                    Effect.map((models) => {
                      if (models === undefined) return provider;
                      if (models === null || models.some((model) => model.funding === "unknown"))
                        unverifiedCatalogs.add(provider.instanceId);
                      else unverifiedCatalogs.delete(provider.instanceId);
                      return { ...provider, models: models ?? [] };
                    }),
                  )
                : Effect.succeed(provider),
            { concurrency: 4 },
          );
        });
        let snapshots = yield* providerRegistry.getProviders;
        const started = DateTime.toEpochMillis(yield* DateTime.now);
        const observe = providerRegistry.observeAutoStartAccount;
        if (!input.cachedOnly && observe) {
          // A failed status probe can hide an account from the usage and funding reads below.
          const recheck = snapshots.filter(
            (provider) =>
              configured(provider) &&
              provider.enabled &&
              provider.installed &&
              (input.refreshUnavailable || isProviderAvailable(provider)) &&
              (!isAccountReady(provider) || provider.auth.status === "unknown") &&
              (!usageObservationFresh(provider.checkedAt, started) ||
                (input.retrying && provider.auth.status === "unknown")),
          );
          if (recheck.length > 0) {
            // A candidate must not hold up ready accounts for the full turn-start probe budget.
            yield* Effect.forEach(
              recheck,
              (provider) =>
                observe(provider.instanceId).pipe(
                  Effect.timeoutOption("8 seconds"),
                  // Its span records the failure; the reads below keep the last snapshot.
                  Effect.ignore,
                ),
              { concurrency: 4, discard: true },
            );
            snapshots = yield* providerRegistry.getProviders;
          }
        }
        const initial = yield* workspaceCatalogs(snapshots, input.cachedOnly === true);
        const availableById = new Map(
          initial.map((provider) => [provider.instanceId, catalog(provider).models]),
        );
        const refreshed = input.cachedOnly
          ? initial
          : yield* providerRegistry
              .refreshUsageIfStale({
                instanceIds: initial
                  .filter(local)
                  .filter((p) => availableById.get(p.instanceId)!.size > 0)
                  .map((p) => p.instanceId),
                waitMs: input.refreshUnavailable ? 8_000 : 750,
                staleObservations: (provider) => {
                  const models = Array.from(availableById.get(provider.instanceId) ?? []);
                  return staleUsageObservations(provider, started, (window) =>
                    models.some((model) => usageWindowAppliesToModel(provider, window, model)),
                  );
                },
              })
              .pipe(Effect.flatMap((rows) => workspaceCatalogs(rows, true)));
        const providers = providersForBilling(refreshed, input.planOnly);
        const kept: ServerProvider[] = [];
        const dropped: AutoRouteExclusion[] = [];
        for (const provider of providers) {
          if (local(provider)) {
            kept.push(provider);
            continue;
          }
          const paid =
            isPayPerUseAccount(provider) && permitted(provider) && isAccountReady(provider);
          dropped.push({
            instanceId: provider.instanceId,
            model: null,
            reason: paid ? "metered" : "not_eligible",
            fundingSource: paid ? "snapshot" : "none",
          });
        }
        const candidates = kept.map(catalog);
        const proofs = new Map<ProviderInstanceId, Map<string, ServerProviderFunding>>();
        const verify = input.cachedOnly
          ? providerRegistry.observedWorkspaceFunding
          : providerRegistry.fundingForWorkspace;
        const cwd = input.cwd;
        const readAdmission = Effect.fn("AccountRouting.readAutoAdmission")(function* () {
          const now = yield* DateTime.now;
          return {
            nowMs: DateTime.toEpochMillis(now),
            recordedLimits: yield* projections.getUsageLimitedProviderInstances(
              now,
              runLiftsScope(providers),
            ),
          };
        });
        if (
          verify &&
          cwd &&
          candidates.some(({ provider }) => provider.auth.fundingScope === "workspace")
        ) {
          const initialAdmission = yield* readAdmission();
          const scoped = candidates.filter(
            ({ provider }) => provider.auth.fundingScope === "workspace",
          );
          const history =
            input.seats.length && ledger
              ? yield* ledger<{ driver: string; model: string }>`
            SELECT json_extract(r.payload_json, '$.autoRoute.driver') AS driver, json_extract(r.payload_json, '$.modelSelection.model') AS model
            FROM orchestration_v2_projection_runs r
            WHERE r.provider_instance_id IN ${ledger.in(scoped.map(({ provider }) => provider.instanceId))}
              AND r.requested_at >= ${DateTime.formatIso(DateTime.makeUnsafe(initialAdmission.nowMs - usageHistoryForRoutingMs))}
              AND r.status = 'completed' AND json_type(r.payload_json, '$.autoRoute.entitlement') = 'text'
              AND EXISTS (SELECT 1 FROM orchestration_v2_projection_run_attempts a JOIN orchestration_v2_projection_provider_turns p ON p.run_attempt_id = a.attempt_id
                WHERE a.run_id = r.run_id AND p.completed_at IS NOT NULL)
            GROUP BY 1, 2 HAVING count(*) >= 3
          `.pipe(
                  NodeSqliteClient.readOnly,
                  Effect.orElseSucceed(() => []),
                )
              : [];
          const previouslyUsed = Map.groupBy(history, (row) => row.driver);
          yield* Effect.forEach(
            candidates,
            ({ provider, groups, named, bySlug }) =>
              Effect.gen(function* () {
                if (provider.auth.fundingScope !== "workspace") return;
                const byModel = new Map<string, ServerProviderFunding>();
                proofs.set(provider.instanceId, byModel);
                const check = Effect.fn("AccountRouting.checkAutoModelFunding")(function* (
                  model: string,
                ) {
                  const cached = byModel.get(model);
                  if (cached) return cached;
                  const funding = yield* verify({ provider, model, cwd });
                  byModel.set(model, funding);
                  yield* Effect.annotateCurrentSpan({
                    "provider.instance_id": provider.instanceId,
                    "provider.model": autoDiagnosticModel(provider, model) ?? "",
                    "funding.verdict": funding,
                    "funding.source": input.cachedOnly ? "workspace_cache" : "workspace_probe",
                  });
                  return funding;
                });
                for (const model of named) yield* check(model);
                const previouslyPriced = new Set(
                  previouslyUsed.get(provider.driver)?.map((row) => row.model),
                );
                const peerMayShareAllowance = candidates.some(
                  (c) =>
                    c.provider.driver === provider.driver &&
                    c.provider.instanceId !== provider.instanceId,
                );
                for (const profiles of groups) {
                  const covered = new Map<string | null, string[][]>();
                  // One proof covers a pool, so the newest version of a model asks for it first.
                  const versions = versionStandings(
                    profiles.map(({ model }) => quotaAwareAutoModelVersion(bySlug.get(model)!)),
                  );
                  const newestFirst = newestInPlace(
                    profiles.map(({ model: slug }, index) => ({
                      index,
                      slug,
                      ...versions[index]!,
                    })),
                  );
                  for (const { index, slug } of newestFirst) {
                    const tier = input.includeTierAlternatives
                      ? quotaAwareAutoModelTier(bySlug.get(slug)!)
                      : null;
                    const coveredPools = covered.get(tier) ?? [];
                    const pools = (provider.usageLimits?.windows ?? [])
                      .filter((w) => usageWindowAppliesToModel(provider, w, slug))
                      .map((w) => w.id);
                    if (
                      !peerMayShareAllowance &&
                      !previouslyPriced.has(slug) &&
                      coveredPools.some(
                        (seen) =>
                          seen.length === pools.length && seen.every((p, i) => p === pools[i]),
                      )
                    )
                      continue;

                    if (
                      index &&
                      provider.auth.status !== "authenticated" &&
                      !byModel.has(slug) &&
                      (bySlug.get(slug)?.funding ?? provider.auth.funding) !== "included"
                    ) {
                      // An unknown login's unclassified catalog may be entirely paid. An existing per-model proof still counts.
                      const cached = providerRegistry.observedWorkspaceFunding
                        ? yield* providerRegistry.observedWorkspaceFunding({
                            provider,
                            model: slug,
                            cwd,
                          })
                        : "unknown";
                      if (cached !== "included") continue;
                    }
                    if ((yield* check(slug)) !== "included") continue;
                    const admission = automaticAccountEligibility(provider, {
                      model: slug,
                      projectId: input.projectId,
                      settings,
                      ...initialAdmission,
                      workspaceFundingByModel: proofs,
                    });
                    if (admission.kind === "eligible" && !admission.onCredits) {
                      coveredPools.push(pools);
                      covered.set(tier, coveredPools);
                    }
                  }
                }
              }),
            { concurrency: 4, discard: true },
          );
        }
        const { nowMs, recordedLimits } = yield* readAdmission();
        const creditAccess = yield* readCreditAccess(
          settings,
          providers,
          input.requesterThreadId,
          input.cachedOnly && input.starting === undefined ? nowMs : undefined,
        );
        return {
          providers,
          settings,
          nowMs,
          projectId: input.projectId,
          selections: candidates.flatMap(({ base }) => (base ? [base] : [])),
          executableInstanceIds: new Set(candidates.map(({ provider }) => provider.instanceId)),
          workspaceFundingByModel: proofs,
          dropped,
          catalogEvidence: unverifiedCatalogs.size ? "unknown" : "known",
          creditAccess,
          recordedLimits,
          mcpSignInsNeeded: yield* readMcpSignIns(mcp, {
            settings,
            providers,
            nowMs,
            mode: "loaded",
            automatic: true,
          }),
        };
      }),
      accountsWithRoom: Effect.fn("AccountRouting.accountsWithRoom")(
        function* (input) {
          const now = yield* DateTime.now;
          const providers = providersForBilling(
            yield* providerRegistry.getProviders,
            input.planOnly,
          );
          const settings = yield* serverSettings.getSettings;
          const cwd = input.cwd;
          const checkFunding = providerRegistry.fundingForWorkspace;
          const workspaceFunding = new Map<
            ProviderInstanceId,
            NonNullable<ServerProvider["auth"]["funding"]>
          >();
          if (
            (input.funding === "verified" || input.funding === "recovery") &&
            cwd &&
            checkFunding
          ) {
            const scoped = providers.flatMap((provider) => {
              if (provider.driver !== input.driver || provider.auth.fundingScope !== "workspace")
                return [];
              const model = runnableModel(provider, { ...input, settings });
              return model === null ? [] : [{ provider, model }];
            });
            const readings = yield* Effect.forEach(
              scoped,
              ({ provider, model }) =>
                checkFunding({ provider, cwd, model }).pipe(
                  Effect.map((funding) => [provider.instanceId, funding] as const),
                ),
              { concurrency: 4 },
            );
            for (const [instanceId, funding] of readings) workspaceFunding.set(instanceId, funding);
          }
          const mcpSignInsNeeded = yield* readMcpSignIns(mcp, {
            settings,
            providers,
            nowMs: DateTime.toEpochMillis(now),
            mode: "discover",
            driver: input.driver,
          });
          const context = {
            ...input,
            workspaceFunding,
            settings,
            providers,
            recordedLimits: yield* readLimits(now, providers),
            mcpSignInsNeeded,
            nowMs: DateTime.toEpochMillis(now),
            creditAccess: yield* readCreditAccess(settings, providers, input.requesterThreadId),
          };
          const choices = accountsWithRoom(context);
          const activeRuns =
            choices.length > 1
              ? yield* readActiveRunCounts(projections.getRunsUnderwayOn, providers, input.driver)
              : null;
          const ranked = activeRuns?.size ? accountsWithRoom({ ...context, activeRuns }) : choices;
          return ranked.map((account) => ({
            ...account,
            mcpSignInsNeeded: pendingSignIns({ mcpSignInsNeeded }, account.instanceId),
          }));
        },
        (effect) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.accounts-unavailable", {
                cause,
              }).pipe(Effect.as([])),
            ),
          ),
      ),
      limits: Effect.fn("AccountRouting.limits")(function* (request?: CreditRequest) {
        const now = yield* DateTime.now;
        const providers = yield* providerRegistry.getProviders;
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        const creditAccess = yield* readCreditAccess(
          settings,
          providers,
          request?.requesterThreadId,
        );
        const input: LimitInput = {
          settings,
          recordedLimits: yield* readLimits(now, providers),
          nowMs: DateTime.toEpochMillis(now),
          creditAccess,
        };
        const limited = new Map<ProviderInstanceId, string | null>();
        const estimated = new Set<ProviderInstanceId>();
        const models = new Map<ProviderInstanceId, ReadonlySet<string>>();
        const credits = new Map<ProviderInstanceId, ProviderCreditUse>();
        const grants = new Map<ProviderInstanceId, ProviderCreditGrant>();
        for (const [instanceId, grant] of PrepaidCreditSpend.creditGrants(settings))
          grants.set(
            instanceId,
            PrepaidCreditSpend.creditGrantReport(grant, creditAccess.spent.get(instanceId)),
          );
        for (const provider of providers) {
          const use = creditUse(provider, input);
          if (use !== null) credits.set(provider.instanceId, use);
          const detail = accountLimitDetail(provider, input);
          if (detail !== null) {
            limited.set(provider.instanceId, limitEndIso(detail.end));
            if (detail.estimated) estimated.add(provider.instanceId);
          } else
            models.set(
              provider.instanceId,
              new Set(
                provider.models
                  .filter((model) => accountLimitEnd(provider, input, model.slug) !== null)
                  .map((model) => model.slug),
              ),
            );
        }
        return { accounts: limited, estimated, models, credits, grants };
      }),
      retryAccount: Effect.fn("AccountRouting.retryAccount")(function* (instanceId, request) {
        const providers = yield* providerRegistry.getProviders;
        const provider = providers.find((entry) => entry.instanceId === instanceId);
        if (provider === undefined) return yield* new UnknownAccountError({ instanceId });
        // Also reachable from MCP. A plan retry must never make a billable credit check.
        yield* projections.liftUsageLimitHolds(instanceId, yield* DateTime.now).pipe(Effect.orDie);
        // Judged from the same reads as every launch, so the report cannot promise what they refuse.
        const now = yield* DateTime.now;
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        const admission = accountAdmission(provider, {
          settings,
          recordedLimits: yield* readLimits(now, providers),
          nowMs: DateTime.toEpochMillis(now),
          creditAccess: yield* readCreditAccess(settings, providers, request?.requesterThreadId),
        });
        return admission;
      }),
      creditRefusal: Effect.fn("AccountRouting.creditRefusal")(function* (input) {
        const providers = yield* readCreditsFresh(input.instanceId, input.model);
        const provider = providers.find((entry) => entry.instanceId === input.instanceId);
        if (provider === undefined) return null;
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        if (creditReadingIsStale(provider, input.model, nowMs))
          return { credits: "unverified" as const };
        return yield* judgeCredits({
          settings: yield* serverSettings.getSettings.pipe(Effect.orDie),
          providers,
          provider,
          threadId: input.threadId,
          model: input.model,
          nowMs,
        });
      }),
      creditAccess: Effect.fn("AccountRouting.creditAccess")(function* (requesterThreadId) {
        const providers = yield* providerRegistry.getProviders;
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        return yield* readCreditAccess(settings, providers, requesterThreadId);
      }),
      creditOverruns: Effect.gen(function* () {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const providers = yield* providerRegistry.getProviders;
        const onCredits = providers.filter(
          (provider) =>
            canSpendCodexPlanCredits(provider) &&
            codexCreditStanding(provider, nowMs) === "usable" &&
            exhaustedUsageWindow(provider, nowMs) !== undefined,
        );
        if (onCredits.length === 0) return [];
        const runs = yield* projections
          .getRunsUnderwayOn(onCredits.map((provider) => provider.instanceId))
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.runs-underway-unavailable", {
                cause,
              }).pipe(Effect.as([])),
            ),
          );
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        const overruns = yield* Effect.forEach(runs, (run) => {
          const provider = onCredits.find((entry) => entry.instanceId === run.providerInstanceId);
          if (provider === undefined) return Effect.succeed([]);
          return judgeCredits({
            settings,
            providers,
            provider,
            threadId: run.threadId,
            model: run.modelSelection.model,
            nowMs,
          }).pipe(Effect.map((refusal) => (refusal === null ? [] : [{ run, refusal }])));
        });
        return overruns.flat();
      }).pipe(Effect.withSpan("AccountRouting.creditOverruns")),
      // Unlike routing, a list the user reads fails loudly rather than showing no holds.
      holds: Effect.gen(function* () {
        const now = yield* DateTime.now;
        const providers = yield* providerRegistry.getProviders;
        const recordedLimits = yield* projections
          .getUsageLimitedProviderInstances(now, runLiftsScope(providers))
          .pipe(Effect.orDie);
        return usageHolds(providers, {
          settings: yield* serverSettings.getSettings.pipe(Effect.orDie),
          recordedLimits,
          nowMs: DateTime.toEpochMillis(now),
        });
      }).pipe(Effect.withSpan("AccountRouting.holds")),
      threadLimitStand: Effect.fn("AccountRouting.threadLimitStand")(
        function* (threadId) {
          const shell = yield* projections.getThreadShell(threadId);
          if (shell === null) return null;
          const now = yield* DateTime.now;
          const isAuto =
            shell.modelSelection.quotaAwareAuto === true || shell.autoRouteOwnerRunId !== undefined;
          const snapshots = yield* providerRegistry.getProviders;
          // Only Auto reach and attached credits depend on the private assignment.
          const assignment =
            shell.lineage?.relationshipToParent === "subagent" &&
            (isAuto || snapshots.some((provider) => provider.payPerUse !== undefined))
              ? (yield* projections.getThreadRecords(threadId, [])).thread.reviewAssignment
              : undefined;
          const providers = providersForBilling(snapshots, assignment?.planOnly);
          const settings = yield* serverSettings.getSettings;
          const recordedLimits = yield* readLimits(now, providers);
          const nowMs = DateTime.toEpochMillis(now);
          const creditAccess = yield* readCreditAccess(settings, providers, threadId);
          // An open chat asks for this, so an account that can still run starts no provider check.
          const own = providers.find(
            (provider) => provider.instanceId === shell.modelSelection.instanceId,
          );
          if (own === undefined) return null;
          const ownContext = {
            settings,
            providers,
            recordedLimits,
            nowMs,
            creditAccess,
            projectId: shell.projectId,
            model: shell.modelSelection.model,
          };
          const ownModel = runnableModel(own, { ...ownContext, allowHidden: !isAuto });
          if (ownModel !== null && accountLimitEnd(own, ownContext, ownModel) === null) return null;
          const routingConstraints = isAuto
            ? yield* projections
                .getAutoRoutingConstraints(threadId)
                .pipe(Effect.orElseSucceed(() => undefined))
            : undefined;
          // The shell can describe a message queued behind the limited run, so only recovery's own
          // record says whether it still moves that run. Otherwise the next turn is the person's.
          const recovering = (yield* projections.getLimitRecoveryCandidates({
            threadId,
            now,
            autoResume: settings.autoResumeLimitedThreads,
            snooze: settings.snoozeLimitedThreads,
            waiting: true,
          })).find((candidate) => waitingRunId(candidate, nowMs) !== null);
          const reach =
            recovering !== undefined
              ? recoveryReach(recovering)
              : limitReach(
                  isAuto
                    ? {
                        auto: true,
                        restrictedReview: assignment !== undefined,
                      }
                    : {
                        auto: false,
                        delegated: isDelegatedAppThread(shell),
                        scheduled: undefined,
                      },
                );
          const workspaceFundingByModel = yield* resolveWorkspaceFundingForSelection(
            {
              cwd: shell.worktreePath,
              requesterThreadId: threadId,
              projectId: shell.projectId,
              selection: shell.modelSelection,
              providers,
              settings,
              recordedLimits,
              nowMs,
              creditAccess,
              includeCrossProvider: true,
              includeSameDriverAutoModels: isAuto,
              ...(routingConstraints === undefined ? {} : { routingConstraints }),
              background: true,
            },
            "probe",
          );
          return threadLimitStand({
            selection: shell.modelSelection,
            ...(shell.autoRouteOwnerRunId === undefined ? {} : { autoRouted: true }),
            reach,
            ...(routingConstraints === undefined ? {} : { routingConstraints }),
            ...(workspaceFundingByModel === undefined ? {} : { workspaceFundingByModel }),
            projectId: shell.projectId,
            runtimeMode: shell.runtimeMode,
            settings,
            providers,
            recordedLimits,
            nowMs,
            creditAccess,
            mcpSignInsNeeded: yield* readMcpSignIns(mcp, {
              settings,
              providers,
              nowMs,
              mode: "loaded",
            }),
          });
        },
        // A notice must not break the chat it describes: with no reading, no limit is shown.
        (effect) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.thread-limit-stand-failed", {
                cause,
              }).pipe(Effect.as(null)),
            ),
          ),
      ),
      launchLimit: Effect.fn("AccountRouting.launchLimit")(
        function* (input) {
          if (input.selection.quotaAwareAuto === true) return null;
          const now = yield* DateTime.now;
          const providers = providersForBilling(
            yield* providerRegistry.getProviders,
            input.planOnly,
          );
          const limited = yield* readLimits(now, providers);
          const settings = yield* serverSettings.getSettings;
          const context = {
            ...input,
            settings,
            providers,
            recordedLimits: limited,
            nowMs: DateTime.toEpochMillis(now),
            mcpSignInsNeeded: new Map(),
            creditAccess: yield* readCreditAccess(settings, providers, input.requesterThreadId),
          };
          const routed =
            input.allowFailover === true
              ? failoverLimitedLaunch(context).selection
              : input.selection;
          const selection =
            routed === input.selection ? routeNamedLaunch(context).selection : routed;
          const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
          return provider === undefined ? null : accountLimit(provider, context, selection.model);
        },
        (effect) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.launch-limit-failed", {
                cause,
              }).pipe(Effect.as(null)),
            ),
          ),
      ),
      failoverLaunch: Effect.fn("AccountRouting.failoverLaunch")(
        function* (input) {
          const stay: LaunchRoute = { selection: input.selection, failover: null };
          if (input.selection.quotaAwareAuto === true) return stay;
          const settings = yield* serverSettings.getSettings;
          const now = yield* DateTime.now;
          const providers = providersForBilling(
            yield* providerRegistry.getProviders,
            input.planOnly,
          );
          const named = input.selection;
          const namedAccount = providers.find(
            (provider) => provider.instanceId === named.instanceId,
          );
          // An account missing from the registry shows no room for its limited thread's queue.
          if (namedAccount === undefined)
            return input.recheck?.threadLimited ? { ...stay, queueBlocked: true as const } : stay;
          const { driver } = namedAccount;
          const billingPriority = isPayPerUseAccount(namedAccount);
          const backgroundDisallowed =
            isBackgroundContext(input) &&
            !isProviderInstanceBackgroundAllowed(settings, named.instanceId);
          if (
            !settings.failoverLimitedThreads &&
            !backgroundDisallowed &&
            !billingPriority &&
            !input.recheck?.threadLimited
          ) {
            return stay;
          }
          const routingConstraints =
            input.recheck?.autoRunId !== undefined && input.requesterThreadId !== undefined
              ? yield* projections
                  .getAutoRoutingConstraints(input.requesterThreadId, input.recheck.autoRunId)
                  .pipe(Effect.mapError(() => "routing_constraints" as const))
              : input.routingConstraints;
          const recordedLimits = input.recheck
            ? yield* projections
                .getUsageLimitedProviderInstances(now, runLiftsScope(providers))
                .pipe(Effect.mapError(() => "usage_history" as const))
            : yield* readLimits(now, providers);
          const nowMs = DateTime.toEpochMillis(now);
          const creditAccess = yield* readCreditAccess(
            settings,
            providers,
            input.requesterThreadId,
          );
          if (input.probeFunding) {
            // Most messages go to an account with room, and those must not wait for a check.
            const limits = { settings, recordedLimits, nowMs, creditAccess };
            const end = accountLimitEnd(namedAccount, limits, named.model);
            if (end === null || end <= nowMs + MIN_FAILOVER_WAIT_MS) return stay;
          }
          // Queue admission holds the thread lock, so it reads proofs `proveQueuedFunding` left and
          // never starts a provider. Only an existing chat's move needs its destination proven here.
          const workspaceFundingByModel =
            input.recheck === undefined
              ? undefined
              : yield* resolveWorkspaceFundingForSelection(
                  {
                    cwd: input.cwd,
                    requesterThreadId: input.requesterThreadId,
                    projectId: input.projectId,
                    selection: input.selection,
                    providers,
                    settings,
                    recordedLimits,
                    nowMs,
                    creditAccess,
                    includeCrossProvider: input.recheck.reach.kind === "any_provider",
                    includeSameDriverAutoModels: input.recheck.autoRunId !== undefined,
                    routingConstraints,
                    background: true,
                    scheduled: input.scheduled,
                  },
                  input.probeFunding ? "probe" : "cached",
                );
          const context = {
            ...input,
            routingConstraints,
            settings,
            providers,
            recordedLimits,
            nowMs,
            creditAccess,
            ...(workspaceFundingByModel === undefined ? {} : { workspaceFundingByModel }),
          };
          const finish = Effect.fnUntraced(function* (mcpSignInsNeeded: McpSignInsNeeded) {
            const launch = { ...context, mcpSignInsNeeded };
            const initial = failoverLimitedLaunch(launch);
            if (initial.selection.instanceId === named.instanceId) return initial;
            const destination = providers.find(
              (p) => p.instanceId === initial.selection.instanceId,
            );
            if (!destination) return initial;
            const activeRuns = yield* readActiveRunCounts(
              projections.getRunsUnderwayOn,
              providers,
              destination.driver,
            );
            return activeRuns.size ? failoverLimitedLaunch({ ...launch, activeRuns }) : initial;
          });
          if (input.discoverMcpSignIns === false) {
            const mcpSignInsNeeded = yield* readMcpSignIns(mcp, { ...context, mode: "loaded" });
            return yield* finish(mcpSignInsNeeded);
          }
          const route = failoverLimitedLaunch({ ...context, mcpSignInsNeeded: new Map() });
          const crossProvider =
            route.failover?.reason === "usageLimit" &&
            route.failover.crossProviderFrom !== undefined;
          const destinationDriver = crossProvider
            ? (providers.find((provider) => provider.instanceId === route.selection.instanceId)
                ?.driver ?? driver)
            : driver;
          const mcpSignInsNeeded = yield* readMcpSignIns(mcp, {
            ...context,
            mode: "discover",
            driver: destinationDriver,
          });
          return yield* finish(mcpSignInsNeeded);
        },
        // A queue admission may be retried. A failed read is not evidence that its account recovered.
        (effect, input) =>
          effect.pipe(
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
              const failure = Cause.squash(cause);
              return Effect.logWarning("orchestration-v2.account-routing.launch-failed", {
                reason:
                  failure === "routing_constraints" || failure === "usage_history"
                    ? failure
                    : autoProbeFailureReason(cause),
              }).pipe(
                Effect.as({
                  selection: input.selection,
                  failover: null,
                  ...(input.recheck ? { queueBlocked: true as const } : {}),
                } satisfies LaunchRoute),
              );
            }),
          ),
      ),
      routeStartedAuto: Effect.fn("AccountRouting.routeStartedAuto")(
        function* ({ ask: asked, autoRunId, unproven, cachedModelsOnly = false, ...input }) {
          const settings = yield* serverSettings.getSettings;
          const now = yield* DateTime.now;
          const listed = providersForBilling(yield* providerRegistry.getProviders, input.planOnly);
          const saved = input.selection;
          const owner = listed.find((p) => p.instanceId === saved.instanceId);
          const nowMs = DateTime.toEpochMillis(now);
          const recordedLimits = yield* readLimits(now, listed);
          const creditAccess = yield* readCreditAccess(settings, listed, input.requesterThreadId);
          const mcpSignInsNeeded = yield* readMcpSignIns(mcp, {
            ...input,
            settings,
            providers: listed,
            nowMs,
            mode: "loaded",
            automatic: true,
          });
          const readLaunch = Effect.fnUntraced(function* (
            providers: ReadonlyArray<ServerProvider>,
            candidates: ReadonlyArray<ServerProvider>,
            model: string,
          ) {
            const selection = { ...saved, model };
            const workspaceFundingByModel = yield* resolveWorkspaceFundingForSelection(
              {
                cwd: input.cwd,
                requesterThreadId: input.requesterThreadId,
                projectId: input.projectId,
                selection,
                providers: candidates,
                settings,
                recordedLimits,
                nowMs,
                creditAccess,
                includeCrossProvider: false,
                background: input.background,
                scheduled: input.scheduled,
              },
              "probe",
            );
            return {
              ...input,
              selection,
              settings,
              providers,
              recordedLimits,
              nowMs,
              creditAccess,
              mcpSignInsNeeded,
              ...(workspaceFundingByModel === undefined ? {} : { workspaceFundingByModel }),
            };
          });
          const staysOn = Effect.fnUntraced(function* (own: ServerProvider, model: string) {
            const providers = listed.map((provider) => (provider === owner ? own : provider));
            // Every message of an Auto chat comes here: check the other accounts only when its own
            // cannot take it. A recovery guard compares them, so it needs them all.
            const { acceptsRecovery } = input;
            const launch = yield* readLaunch(providers, acceptsRecovery ? providers : [own], model);
            const route = startedAutoRoute({
              ...launch,
              continues: (instanceId) => instanceId === own.instanceId,
            });
            return route.kind === "stay"
              ? { route, accepted: acceptsRecovery?.(launch, own.instanceId, model) ?? true }
              : null;
          });
          const proven = unproven !== true;
          const listsSaved =
            owner !== undefined &&
            proven &&
            !droppedModel(owner, saved) &&
            !savedModelHidden(settings, owner, saved);
          const kept = listsSaved ? yield* staysOn(owner, saved.model) : null;
          if (kept?.accepted) return kept.route;
          const routingConstraints =
            asked?.routingConstraints !== undefined || input.requesterThreadId === undefined
              ? asked?.routingConstraints
              : yield* projections.getAutoRoutingConstraints(input.requesterThreadId, autoRunId);
          const reroute: StartedAutoRoute = {
            kind: "reroute",
            ...(routingConstraints && { routingConstraints }),
          };
          if (owner === undefined) return reroute;
          const ask: AutoContinuationAsk = {
            ...asked,
            routingConstraints,
            providerModelPreferences:
              asked?.providerModelPreferences ?? settings.providerModelPreferences,
          };
          const cwd = yield* resolveCwd(input);
          // A check starts no provider: where nothing has read the folder yet, it goes by the account's list.
          const inFolder = (provider: ServerProvider) =>
            Effect.map(
              folderAccount(provider, cwd, cachedModelsOnly),
              (row) => row ?? (cachedModelsOnly ? provider : null),
            );
          // What no Auto chat can run on is not read: it is left whatever it lists here.
          const canRun = (provider: ServerProvider, background: boolean) =>
            !isPayPerUseAccount(provider) &&
            canAccountRun(provider, settings, input.projectId, { background });
          const read = canRun(owner, isBackgroundContext(input)) ? yield* inFolder(owner) : owner;
          const own = read ?? owner;
          const keepsSaved =
            proven && !droppedModel(own, saved) && !savedModelHidden(settings, own, saved);
          const ownModel = keepsSaved ? saved.model : continuationProfile(own, saved, ask)?.slug;
          const stays =
            listsSaved && own === owner
              ? kept
              : ownModel === undefined
                ? null
                : yield* staysOn(own, ownModel);
          // Nothing shows that an unread folder has the model, so an account that does goes first.
          if (stays?.accepted && read !== null) return stays.route;
          const siblings = yield* Effect.forEach(
            listed.filter(
              (provider) =>
                provider !== owner &&
                provider.driver === owner.driver &&
                // The rule `startedAutoRoute` moves a chat by.
                canRun(provider, true),
            ),
            inFolder,
            { concurrency: 4 },
          ).pipe(Effect.map((rows) => rows.filter((row) => row !== null)));
          const seen = new Map([own, ...siblings].map((row) => [row.instanceId, row]));
          const providers = listed.map((provider) => seen.get(provider.instanceId) ?? provider);
          for (const equals of continuationsElsewhere(siblings, saved, ask)) {
            const { slug: model } = equals[0]!;
            const accounts = new Set(equals.map(({ instanceId }) => instanceId));
            const launch = {
              ...(yield* readLaunch(providers, providers, model)),
              continues: (instanceId: ProviderInstanceId, candidate: string) =>
                accounts.has(instanceId) && candidate === model,
            };
            const initial = startedAutoRoute(launch);
            if (initial.kind !== "same_provider") continue;
            const activeRuns = yield* readActiveRunCounts(
              projections.getRunsUnderwayOn,
              providers,
              owner.driver,
            );
            return activeRuns.size ? startedAutoRoute({ ...launch, activeRuns }) : initial;
          }
          if (stays) return stays.route;
          // An account Auto can use says why the chat cannot go on there, instead of switching it.
          if (ownModel === undefined)
            for (const { model } of offeredProfiles(own, ask, planIncludesModel(own)))
              if ((yield* staysOn(own, model)) !== null)
                return { kind: "dropped" } satisfies StartedAutoRoute;
          return reroute;
        },
        (effect) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("orchestration-v2.account-routing.started-auto-failed", {
                    reason: "account_read_failed",
                  }).pipe(Effect.as({ kind: "unavailable" } satisfies StartedAutoRoute)),
            ),
          ),
      ),
      autoContinuation: Effect.fn("AccountRouting.autoContinuation")(function* ({
        selection,
        projectId,
        cwd,
        requesterThreadId,
        cachedOnly,
        ...ask
      }) {
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        const provider = (yield* providerRegistry.getProviders).find(
          (candidate) => candidate.instanceId === selection.instanceId,
        );
        const account =
          provider &&
          (yield* folderAccount(
            provider,
            yield* resolveCwd({ cwd, projectId, requesterThreadId }),
            cachedOnly,
          ));
        return judgeAutoContinuation(account ?? undefined, selection, {
          ...ask,
          providerModelPreferences:
            ask.providerModelPreferences ?? settings.providerModelPreferences,
        });
      }),
      workspaceFundingForThreads: Effect.fn("AccountRouting.workspaceFundingForThreads")(
        function* (input) {
          const result = new Map<
            ThreadId,
            Map<ProviderInstanceId, Map<string, ServerProviderFunding>>
          >();
          if (
            input.threads.length === 0 ||
            !input.providers.some((provider) => provider.auth.fundingScope === "workspace")
          ) {
            return result;
          }
          const projectRoots = new Map<ProjectId, string | null>();
          const perThread: Array<{
            readonly id: ThreadId;
            readonly requests: ReadonlyArray<WorkspaceFundingRequest>;
          }> = [];
          for (const thread of input.threads) {
            const creditAccess = input.creditAccessByThread?.get(thread.id);
            const pairs = collectWorkspaceCandidatePairs({
              providers: providersForBilling(input.providers, thread.planOnly),
              settings: input.settings,
              projectId: thread.projectId,
              selection: thread.modelSelection,
              recordedLimits: input.recordedLimits,
              nowMs: input.nowMs,
              ...(creditAccess === undefined ? {} : { creditAccess }),
              includeCrossProvider:
                thread.crossProvider === true || (thread.fallbackModelSelections?.length ?? 0) > 0,
              includeSameDriverAutoModels: thread.auto === true,
              ...(thread.fallbackModelSelections === undefined
                ? {}
                : { fallbackModelSelections: thread.fallbackModelSelections }),
              ...(thread.routingConstraints === undefined
                ? {}
                : { routingConstraints: thread.routingConstraints }),
              background: true,
            });
            if (pairs.length === 0) continue;
            const cwd = yield* resolveCwd({
              cwd: thread.worktreePath,
              projectId: thread.projectId,
              requesterThreadId: thread.id,
              projectRoots,
            });
            if (cwd === null) continue;
            perThread.push({ id: thread.id, requests: pairs.map((pair) => ({ ...pair, cwd })) });
          }
          const verdicts = yield* readWorkspaceFunding(
            perThread.flatMap(({ requests }) => requests),
            "probe",
          );
          for (const { id, requests } of perThread) {
            const funding = fundingByModel(requests, verdicts);
            if (funding !== undefined) result.set(id, funding);
          }
          return result;
        },
        (effect) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("orchestration-v2.account-routing.workspace-funding-failed", {
                    cause,
                  }).pipe(
                    Effect.as(
                      new Map<
                        ThreadId,
                        Map<ProviderInstanceId, Map<string, ServerProviderFunding>>
                      >(),
                    ),
                  ),
            ),
          ),
      ),
      queuedRecoveryContext: Effect.fn("AccountRouting.queuedRecoveryContext")(
        function* (thread) {
          const now = yield* DateTime.now;
          const nowMs = DateTime.toEpochMillis(now);
          const settings = yield* serverSettings.getSettings;
          const providers = providersForBilling(
            yield* providerRegistry.getProviders,
            thread.planOnly,
          );
          const recordedLimits = yield* projections.getUsageLimitedProviderInstances(
            now,
            runLiftsScope(providers),
          );
          const creditAccess = yield* readCreditAccess(settings, providers, thread.id);
          const pairs = collectWorkspaceCandidatePairs({
            projectId: thread.projectId,
            selection: thread.modelSelection,
            providers,
            settings,
            recordedLimits,
            nowMs,
            creditAccess,
            includeCrossProvider: recoveryReach(thread).kind !== "own_provider",
            includeSameDriverAutoModels: true,
            fallbackModelSelections: thread.scheduledFallbacks?.selections,
            routingConstraints: thread.routingConstraints,
            background: true,
          });
          const cwd =
            pairs.length === 0
              ? null
              : yield* resolveCwd({
                  cwd: thread.worktreePath,
                  projectId: thread.projectId,
                  requesterThreadId: thread.id,
                });
          const requests = cwd === null ? [] : pairs.map((pair) => ({ ...pair, cwd }));
          const verdicts = yield* readWorkspaceFunding(requests, "cached");
          if (
            (queuedFundingTriedUntilMs.get(thread.id) ?? 0) <= nowMs &&
            requests.some((request) => !verdicts.has(workspaceFundingKey(request)))
          )
            return null;
          const workspaceFundingByModel = fundingByModel(requests, verdicts);
          return {
            settings,
            providers,
            recordedLimits,
            nowMs,
            creditAccess,
            mcpSignInsNeeded: yield* readMcpSignIns(mcp, {
              settings,
              providers,
              nowMs,
              mode: "loaded",
            }),
            ...(workspaceFundingByModel === undefined ? {} : { workspaceFundingByModel }),
          };
        },
        (effect, thread) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("orchestration-v2.account-routing.queued-recovery-unread", {
                    threadId: thread.id,
                    cause,
                  }).pipe(Effect.as(null)),
            ),
          ),
      ),
      autoModelHidden: Effect.fn("AccountRouting.autoModelHidden")(function* (settings, selection) {
        const providers = yield* providerRegistry.getProviders;
        return savedModelHidden(
          settings,
          providers.find((provider) => provider.instanceId === selection.instanceId),
          selection,
        );
      }),
      proveQueuedFunding: Effect.fn("AccountRouting.proveQueuedFunding")(
        function* (threadId) {
          const settings = yield* serverSettings.getSettings;
          const snapshots = yield* providerRegistry.getProviders;
          if (
            !settings.failoverLimitedThreads ||
            !snapshots.some((provider) => provider.auth.fundingScope === "workspace")
          )
            return false;
          const shell = yield* projections.getThreadShell(threadId);
          if (shell === null) return false;
          const { runs, thread } = yield* projections.getThreadRecords(threadId, ["runs"]);
          const providers = providersForBilling(snapshots, thread.reviewAssignment?.planOnly);
          const now = yield* DateTime.now;
          const nowMs = DateTime.toEpochMillis(now);
          const recordedLimits = yield* readLimits(now, providers);
          const creditAccess = yield* readCreditAccess(settings, providers, threadId);
          const limits = { settings, recordedLimits, nowMs, creditAccess };
          const queued = runs.filter(
            (run) =>
              run.status === "queued" &&
              (shell.lastErrorClass === "usage_limit" ||
                providers.some(
                  (provider) =>
                    provider.instanceId === run.modelSelection.instanceId &&
                    accountLimitEnd(provider, limits, run.modelSelection.model) !== null,
                )),
          );
          if (queued.length === 0) return false;
          const requests: Array<WorkspaceFundingRequest> = [];
          const cwd = yield* resolveCwd({ cwd: shell.worktreePath, projectId: shell.projectId });
          if (cwd === null) return false;
          const stopped = (yield* projections.getLimitRecoveryCandidates({
            threadId,
            now,
            autoResume: settings.autoResumeLimitedThreads,
            snooze: settings.snoozeLimitedThreads,
            waiting: true,
          }))[0];
          for (const work of [{ id: undefined, modelSelection: shell.modelSelection }, ...queued]) {
            const pairs = collectWorkspaceCandidatePairs({
              ...limits,
              providers,
              projectId: shell.projectId,
              selection: work.modelSelection,
              includeCrossProvider: thread.reviewAssignment === undefined,
              includeSameDriverAutoModels: true,
              fallbackModelSelections: stopped?.scheduledFallbacks?.selections,
              routingConstraints: yield* projections.getAutoRoutingConstraints(threadId, work.id),
              background: true,
            });
            requests.push(...pairs.map((pair) => ({ ...pair, cwd })));
          }
          const verdicts = yield* readWorkspaceFunding(requests, "probe");
          return verdicts.size > 0;
        },
        (effect, threadId) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("orchestration-v2.account-routing.queued-funding-failed", {
                    threadId,
                    cause,
                  }).pipe(Effect.as(false)),
            ),
            // A failed try counts too, or a read that keeps failing would hold the queue for good.
            Effect.tap(() =>
              Effect.map(DateTime.now, (now) => {
                const nowMs = DateTime.toEpochMillis(now);
                for (const [id, untilMs] of queuedFundingTriedUntilMs)
                  if (untilMs <= nowMs) queuedFundingTriedUntilMs.delete(id);
                queuedFundingTriedUntilMs.set(threadId, nowMs + 2 * MIN_FAILOVER_WAIT_MS);
              }),
            ),
          ),
      ),
      route: Effect.fn("AccountRouting.route")(
        function* (input) {
          if (input.selection.quotaAwareAuto === true) return input.selection;
          const providers = providersForBilling(
            yield* providerRegistry.getProviders,
            input.planOnly,
          );
          const named = providers.find(
            (provider) => provider.instanceId === input.selection.instanceId,
          );
          if (
            named === undefined ||
            (!isPayPerUseAccount(named) && input.scheduledContinuation === undefined)
          )
            return input.selection;
          const now = yield* DateTime.now;
          const settings = yield* serverSettings.getSettings;
          // A message dispatch must not wait on or start a provider, so only what is loaded counts.
          const context = {
            ...input,
            settings,
            providers,
            activeRuns: yield* readActiveRunCounts(
              projections.getRunsUnderwayOn,
              providers,
              input.scheduledContinuation ? undefined : named.driver,
            ),
            recordedLimits: yield* readLimits(now, providers),
            mcpSignInsNeeded: yield* readMcpSignIns(mcp, {
              settings,
              providers,
              nowMs: DateTime.toEpochMillis(now),
              mode: "loaded",
            }),
            nowMs: DateTime.toEpochMillis(now),
            creditAccess: yield* readCreditAccess(settings, providers, input.requesterThreadId),
          };
          const selection = routeAccount(context);
          return input.scheduledContinuation === undefined
            ? selection
            : (scheduledContinuationTarget({
                ...context,
                ...input.scheduledContinuation,
                selection,
              }) ?? selection);
        },
        // Routing only improves where a turn starts; the selected account still runs without it.
        (effect, input) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.failed", { cause }).pipe(
                Effect.as(input.selection),
              ),
            ),
          ),
      ),
    };
  }),
);
