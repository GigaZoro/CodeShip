import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES, type ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import {
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ProviderWorkflowRequirements } from "@t3tools/contracts/providerWorkflow";
import type {
  ProviderCreditGrant,
  ProviderCreditUse,
  ProviderRetryUsageLimitResult,
  ProviderUsageHold,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type AutoModeModel,
  CodexSettings,
  isProviderInstanceBackgroundAllowed,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import { fullReadAt, creditsReadAt } from "@t3tools/provider-core/server/usageLimits";
import { mergedProviderInstanceEnvironmentName } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  acceptedOptionSelections,
  modelPicksEqual,
  resolveSelectableModel,
  withModelSelectionOptions,
} from "@t3tools/shared/model";
import {
  evaluateWorkflowAgainstRoster,
  remainingWorkflowObligations,
  workflowFromScheduledDelegates,
} from "@t3tools/shared/providerWorkflow";
import {
  activeAutoModeProvider,
  autoModeModelFor,
  autoModeProfileSelections,
  canAccountRun,
  effectiveAutoModeModelFor,
  orderProviderInstancesForFailover,
  resolveAutoModelSelection,
  supportsAccountFailover,
} from "@t3tools/shared/serverSettings";
import {
  codexCreditStanding,
  compareAccountsByHeadroom,
  accountUsageTier,
  compareAccountUsagePriority,
  isPayPerUseAccount,
  exhaustedUsageWindow,
  hasLiveUsageWindows,
  isCodexCloudAccount,
  isSubscriptionAccount,
  nextWeeklyResetMs,
  softDrainingUsageWindow,
  refusalScopeCoversModel,
  usageHoldMs,
  usageWindowLimitEnd,
  usageWindowAppliesToModel,
} from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ApiCreditRecovery from "../provider/ApiCreditRecovery.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  evaluateUsableAllowances,
  type EvaluateUsableAllowancesInput,
  type UsableAllowancesResult,
} from "./AutoQuotaAllowance.ts";
import {
  evaluateFreshAutoCandidates,
  freshAutoLaunchLimit,
  freshAutoUsageBlock,
  type FreshAutoCapabilityRequirements,
  type FreshAutoEvaluation,
  type FreshAutoSelectionResult,
} from "./FreshAutoSelector.ts";
import {
  CrossProviderWorkflowLedger,
  type CrossProviderPreservationInput,
  type DeclareCrossProviderWorkflowInput,
  type DeclaredCrossProviderWorkflow,
  type UpdateCrossProviderWorkflowStageInput,
} from "./CrossProviderReservation.ts";
import {
  FreshAutoLaunchLedger,
  type FreshAutoAttachRunInput,
  type FreshAutoReconcileInput,
  type FreshAutoRestartRun,
} from "./FreshAutoLaunchLedger.ts";
import * as PrepaidCreditSpend from "./PrepaidCreditSpend.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  applyAutoRoutingConstraints,
  classifyAutoRequestComplexity,
  excludedVendorFamilies,
  filterEligibleAutoProviders,
  preserveAutoSelectionOnAccount,
  vendorFamilyOfDriver,
  type AutoRequestPrompt,
  type AutoRoutingConstraints,
  type AutoRoutingDegradationReason,
} from "./AutoComplexityRouting.ts";

export type { AutoRequestPrompt, AutoRoutingConstraints, AutoRoutingDegradationReason };

export interface AccountRoutingContext {
  readonly settings: Pick<
    ServerSettingsValue,
    | "providerInstanceFailoverOrder"
    | "providerInstances"
    | "projectSettingsOverrides"
    | "failoverLimitedThreads"
    | "autoModeProvider"
    | "autoModeModels"
    | "fallbackModelSelection"
  >;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** Accounts with an uncleared usage refusal, including unknown resets. */
  readonly recordedLimits: ReadonlyMap<
    ProviderInstanceId,
    ReadonlyArray<ProjectionStore.RecordedUsageLimit>
  >;
  readonly nowMs: number;
  /** Who asks and what is spent, for the prepaid credits the user allowed; absent: none spend. */
  readonly creditAccess?: PrepaidCreditSpend.CreditAccess;
  /** The adapters' verdict for this destination and requested model, evaluated for this search only. */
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
  resolveSelectableModel(provider.driver, slug, provider.models) ?? slug;

/**
 * Whether later work, completed or answered, lifts a model-scoped refusal: its model, aliases
 * resolved, is in the scope. No snapshot lifts one: partial updates refresh `checkedAt` without the
 * window they omit, so a stale bar under 100% could end the hold early.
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

/** When a limit stops holding, and whether that time is a guess rather than one the provider read. */
interface LimitEnd {
  readonly end: number;
  readonly estimated: boolean;
}

/** When a refusal stops holding: its reset, else the hold from the refusal. */
function recordedUsageLimitEnd(
  provider: ServerProvider,
  refusal: ProjectionStore.RecordedUsageLimit,
): LimitEnd {
  const refusedAt = Date.parse(refusal.refusedAt);
  if (refusal.appCap === true) {
    const reset = refusal.resetAt === null ? Infinity : Date.parse(refusal.resetAt);
    return { end: Math.min(reset, refusedAt + APP_CAP_RETRY_MS), estimated: true };
  }
  return refusal.resetAt === null
    ? { end: refusedAt + usageHoldMs(provider.usageLimits), estimated: true }
    : { end: Date.parse(refusal.resetAt), estimated: false };
}

/** Future ends of the refusals that hold `model`; a null model counts only account-wide ones. */
function refusalEnds(
  provider: ServerProvider,
  refusals: ReadonlyArray<ProjectionStore.RecordedUsageLimit>,
  nowMs: number,
  model: string | null,
): Array<LimitEnd> {
  return refusals.flatMap((refusal) => {
    if (
      refusal.modelScope !== undefined &&
      !refusalScopeCoversModel(provider, refusal.modelScope, model)
    )
      return [];
    const end = recordedUsageLimitEnd(provider, refusal);
    return end.end > nowMs ? [end] : [];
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
  return {
    end: usageWindowLimitEnd(provider.usageLimits, window),
    estimated: window.resetsAt === undefined,
  };
}

/**
 * `usedUpWindowEnd`, or null while the account can run on prepaid credits the user allowed and
 * has left, or on Claude extra usage.
 */
function windowLimitEnd(provider: ServerProvider, input: LimitInput, model: string | null) {
  return runsOnCredits(provider, input, model) ||
    (provider.driver === "claudeAgent" && accountUsageTier(provider, input.nowMs, model) === 2)
    ? null
    : usedUpWindowEnd(provider, input, model);
}

/** The last refusal or used-up window holding `model` (omitted: account-wide), or null if none does. */
function accountLimitDetail(
  provider: ServerProvider,
  input: LimitInput,
  model?: string,
  windowEndFor = windowLimitEnd,
): LimitEnd | null {
  if (isPayPerUseAccount(provider)) {
    if (accountUsageTier(provider, input.nowMs, model) !== null) return null;
    const cycleEnd = Date.parse(provider.payPerUse?.cycleEnd ?? "");
    return { end: cycleEnd > input.nowMs ? cycleEnd : Infinity, estimated: false };
  }
  if (!isSubscriptionAccount(provider)) return null;
  return usageLimitDetail(provider, input, model, windowEndFor);
}

function usageLimitDetail(
  provider: ServerProvider,
  input: LimitInput,
  model?: string,
  windowEndFor = windowLimitEnd,
): LimitEnd | null {
  const canonical = model === undefined ? null : canonicalModel(provider, model);
  const ends = refusalEnds(
    provider,
    input.recordedLimits.get(provider.instanceId) ?? [],
    input.nowMs,
    canonical,
  );
  const windowEnd = windowEndFor(provider, input, canonical);
  if (windowEnd !== null) ends.push(windowEnd);
  if (
    ends.length === 0 &&
    provider.driver === "claudeAgent" &&
    accountUsageTier(provider, input.nowMs, canonical) === null
  )
    return { end: Infinity, estimated: false };
  return ends.length === 0 ? null : ends.reduce((last, end) => (end.end > last.end ? end : last));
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

/**
 * Subscription accounts an account-wide refusal holds, or that ChatGPT's app cap stopped with no
 * turn run since. A used-up usage window limits an account by itself, so Try again cannot help it.
 */
function usageHolds(
  providers: ReadonlyArray<ServerProvider>,
  input: LimitInput,
): Array<ProviderUsageHold> {
  return providers.flatMap<ProviderUsageHold>((provider) => {
    if (isPayPerUseAccount(provider) && provider.payPerUse?.balanceState === "exhausted")
      return [{ instanceId: provider.instanceId, apiCredit: true }];
    if (!isSubscriptionAccount(provider) || windowLimitEnd(provider, input, null) !== null)
      return [];
    const refusals = (input.recordedLimits.get(provider.instanceId) ?? []).filter(
      (refusal) => refusal.modelScope === undefined,
    );
    const appCap = refusals.some((refusal) => refusal.appCap === true);
    const last = refusalEnds(provider, refusals, input.nowMs, null).reduce<LimitEnd | null>(
      (latest, end) => (latest === null || end.end > latest.end ? end : latest),
      null,
    );
    if (last === null && !appCap) return [];
    return [
      {
        instanceId: provider.instanceId,
        ...(last === null
          ? {}
          : {
              heldUntil: DateTime.formatIso(DateTime.makeUnsafe(last.end)),
              ...(last.estimated ? { estimated: true as const } : {}),
            }),
        ...(appCap ? { appCap: true as const } : {}),
      },
    ];
  });
}

/** Whether a model-scoped refusal still holds `model` on this subscription account. */
export function modelScopeHolds(
  provider: ServerProvider,
  input: Pick<AccountRoutingContext, "recordedLimits" | "nowMs">,
  model: string,
): boolean {
  if (!isSubscriptionAccount(provider)) return false;
  const scoped = (input.recordedLimits.get(provider.instanceId) ?? []).filter(
    (refusal) => refusal.modelScope !== undefined,
  );
  return refusalEnds(provider, scoped, input.nowMs, canonicalModel(provider, model)).length > 0;
}

const isBackgroundContext = (input: {
  readonly background?: boolean | undefined;
  readonly scheduled?: boolean | undefined;
}): boolean => input.background === true || input.scheduled === true;

/** The model this account would run for `model`, usage limits aside, or null when it cannot. */
type ModelAdmissionInput = Pick<AccountRoutingContext, "settings"> & {
  readonly projectId: ProjectId;
  readonly model: string;
  readonly background?: boolean | undefined;
  readonly scheduled?: boolean | undefined;
};

function runnableModel(provider: ServerProvider, input: ModelAdmissionInput): string | null {
  return canAccountRun(provider, input.settings, input.projectId, {
    background: isBackgroundContext(input),
  })
    ? resolveSelectableModel(provider.driver, input.model, provider.models)
    : null;
}

/** The model this subscription account would run for `model`, usage limits aside, or null when it cannot. */
function usableModel(provider: ServerProvider, input: ModelAdmissionInput): string | null {
  return isSubscriptionAccount(provider) || isPayPerUseAccount(provider)
    ? runnableModel(provider, input)
    : null;
}

/** Checks a proposed automatic pick before ranking it or waiting for its usage to reset. */
export function automaticAccountEligibility(
  provider: ServerProvider,
  input: LimitInput & ModelAdmissionInput & Pick<AccountRoutingContext, "workspaceFunding">,
) {
  const model = runnableModel(provider, input);
  if (
    model === null ||
    (provider.auth.loginExpiresAt && Date.parse(provider.auth.loginExpiresAt) <= input.nowMs)
  )
    return { kind: "account_unavailable" } as const;
  if (isCodexCloudAccount(provider)) return { kind: "metered" } as const;
  const modelFunding = provider.models.find((entry) => entry.slug === model)?.funding;
  const funding =
    provider.auth.fundingScope === "workspace"
      ? modelFunding === "metered" || modelFunding === "unknown"
        ? modelFunding
        : input.workspaceFunding?.get(provider.instanceId)
      : (modelFunding ?? provider.auth.funding);
  if (isPayPerUseAccount(provider)) {
    const limit = accountLimitDetail(provider, input, model);
    return {
      kind: limit === null ? "eligible" : "usage_limited",
      model,
      onCredits: false,
      limitedUntilMs: limit?.end ?? null,
    } as const;
  }
  if (funding !== "included")
    return { kind: funding === "metered" ? "metered" : "funding_unverified" } as const;
  const limit = usageLimitDetail(provider, input, model);
  const onCredits = runsOnCredits(provider, input, model);
  const usageAllowed = onCredits || provider.usageLimits?.usageAllowed !== false;
  return {
    kind: limit === null && usageAllowed ? "eligible" : "usage_limited",
    model,
    onCredits,
    limitedUntilMs: limit?.end ?? null,
  } as const;
}

/** The model this subscription account would run for `model` now, or null when it cannot take the turn. */
export function modelWithRoom(
  provider: ServerProvider,
  input: AccountRoutingContext & { readonly projectId: ProjectId; readonly model: string },
): string | null {
  const model = usableModel(provider, input);
  return model === null || accountLimitEnd(provider, input, model) !== null ? null : model;
}

/**
 * When a stopped run's next turn on `selection` can start: now if that account has room for it,
 * else when the last limit holding it ends. Where the run stopped, Infinity while any refusal
 * recorded there holds it, whatever its end: only a lift shows room there, since resuming when a
 * guessed end passes would refuse again every hour. Null when that account cannot run it.
 */
export function recoveryRoomAt(
  input: AccountRoutingContext & {
    readonly selection: ModelSelection;
    readonly projectId: ProjectId;
    readonly stopped: { readonly instanceId: ProviderInstanceId; readonly model: string };
  },
): number | null {
  const provider = input.providers.find(
    (candidate) => candidate.instanceId === input.selection.instanceId,
  );
  if (provider === undefined) return null;
  const model = usableModel(provider, { ...input, model: input.selection.model });
  if (model === null) return null;
  if (
    provider.instanceId === input.stopped.instanceId &&
    model === canonicalModel(provider, input.stopped.model) &&
    (input.recordedLimits.get(provider.instanceId) ?? []).some(
      (refusal) =>
        refusal.modelScope === undefined ||
        refusalScopeCoversModel(provider, refusal.modelScope, model),
    )
  )
    return Infinity;
  return accountLimitEnd(provider, input, model) ?? input.nowMs;
}

interface AccountSearch extends AccountRoutingContext {
  readonly driver: ProviderDriverKind;
  readonly projectId: ProjectId;
  readonly model: string;
  /** Order each health tier by soonest weekly reset on `model` first, then headroom and saved order. */
  readonly preferEarliestReset?: boolean;
  /** Automatic picks require a payer declaration. Explicit account routing retains its policy. */
  readonly funding?: "verified";
  readonly background?: boolean | undefined;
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
 * Accounts of `driver` that can run `model` now: plan usage before prepaid credits, signed-in MCP
 * before pending sign-in, then healthy with live usage, unread, and soft-draining. Within each
 * tier: headroom (or earliest weekly reset with `preferEarliestReset`), weekly reset, saved order.
 */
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
    if (provider.driver !== input.driver) {
      observe?.(provider.instanceId, "driver_pinned");
      return [];
    }
    if (input.funding !== "verified" && !providerKnowsModelRoom(provider, input, input.model)) {
      observe?.(provider.instanceId, "unsupported_driver");
      return [];
    }
    const admission = accountSearchEligibility(provider, input);
    observe?.(provider.instanceId, admission.kind);
    if (admission.kind !== "eligible") return [];
    const softDraining =
      softDrainingUsageWindow(provider, input.nowMs, admission.model) !== undefined;
    return [
      {
        provider,
        instanceId: provider.instanceId,
        model: admission.model,
        onCredits: admission.onCredits,
        healthTier: softDraining
          ? 2
          : hasLiveUsageWindows(provider, input.nowMs, admission.model)
            ? 0
            : 1,
        resetAt: input.preferEarliestReset
          ? (nextWeeklyResetMs(provider, input.nowMs, admission.model) ?? Infinity)
          : Infinity,
      },
    ];
  });
  const billingPriority = input.providers.some(
    (provider) => provider.driver === input.driver && isPayPerUseAccount(provider),
  );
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
      // Keep known-healthy > unread > soft-draining ahead of preferEarliestReset so scheduled runs avoid soft-draining accounts.
      if (a.healthTier !== b.healthTier) return a.healthTier - b.healthTier;
      if (input.preferEarliestReset && a.resetAt !== b.resetAt) return a.resetAt - b.resetAt;
      return compareAccountsByHeadroom(a, b, input.nowMs);
    })
    .map(({ instanceId, model, onCredits }) => ({ instanceId, model, onCredits }));
}

function accountSearchEligibility(provider: ServerProvider, input: AccountSearch) {
  if (input.funding === "verified") return automaticAccountEligibility(provider, input);
  const model = usableModel(provider, input);
  if (model === null) return { kind: "account_unavailable" } as const;
  const limitedUntilMs = accountLimitEnd(provider, input, model);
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
    if (provider.driver !== input.driver) return [];
    if (input.funding !== "verified" && !providerKnowsModelRoom(provider, input, input.model)) {
      return [];
    }
    const admission = accountSearchEligibility(provider, input);
    return admission.kind === "eligible" ||
      (admission.kind === "usage_limited" && admission.limitedUntilMs !== null)
      ? [{ instanceId: provider.instanceId, model: admission.model, end: admission.limitedUntilMs }]
      : [];
  });
}

/**
 * When a waiting thread can switch accounts. A started Auto selection can also wait on a reset
 * on another eligible provider. Signed-out recovery only tries the same provider.
 */
export function nextAccountRoomAt(
  input: AccountSearch & {
    readonly exceptInstanceId: ProviderInstanceId;
    readonly selection?: ModelSelection;
  },
): number | null {
  if (input.selection?.autoAccount === true) {
    const wait = startedThreadWait({ ...input, selection: input.selection });
    if (wait !== null) return wait.end;
  }
  const ends = accountsByLimitEnd(input).flatMap(({ instanceId, end }) =>
    instanceId === input.exceptInstanceId || end === null ? [] : [end],
  );
  return ends.length === 0 ? null : Math.min(...ends);
}

/**
 * Of the accounts of `driver` that could run `model` but for usage, the one whose limits on it end
 * first, the highest in the saved order on a tie. Undefined when none could run it.
 */
function firstAccountWithRoomAgain(input: AccountSearch) {
  const roomAt = (account: { readonly end: number | null }) => account.end ?? input.nowMs;
  return orderProviderInstancesForFailover(
    input.settings.providerInstanceFailoverOrder,
    accountsByLimitEnd(input),
  ).toSorted((a, b) => roomAt(a) - roomAt(b))[0];
}

/**
 * What an Auto selection runs, and the model other accounts are searched for: the saved Auto
 * model, which each account matches against its own catalog, since `selection` names it by the id
 * its own account lists.
 */
export function resolveAutoRoute(
  input: Pick<AccountRoutingContext, "settings" | "providers"> & {
    readonly selection: ModelSelection;
    readonly projectId: ProjectId;
    readonly started: boolean;
    readonly background?: boolean | undefined;
    readonly scheduled?: boolean | undefined;
  },
) {
  const selection = resolveAutoModelSelection({
    selection: input.selection,
    settings: input.settings,
    accounts: input.providers,
    projectId: input.projectId,
    started: input.started,
    background: isBackgroundContext(input),
  });
  const provider = input.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  const driver = provider?.driver;
  const auto =
    selection === input.selection ||
    driver === undefined ||
    (provider !== undefined && autoModeProfileSelections(input.settings, provider) !== null)
      ? null
      : autoModeModelFor(input.settings, driver);
  return { selection, driver, searchModel: auto?.model ?? selection.model };
}

/**
 * Ranked Auto models for `driver` across `providers`: the saved Auto model when configured,
 * otherwise native Auto profiles in rank order across the driver's accounts (e.g. Antigravity
 * Gemini before third-party Claude Opus), falling back to `autoModeModelFor`.
 */
function autoDriverCandidates(
  settings: AccountRoutingContext["settings"],
  providers: ReadonlyArray<ServerProvider>,
  driver: ProviderDriverKind,
): ReadonlyArray<AutoModeModel> {
  const auto = autoModeModelFor(settings, driver);
  if (auto === null) return [];
  if (settings.autoModeModels[driver] !== undefined) return [auto];
  const accounts = orderProviderInstancesForFailover(
    settings.providerInstanceFailoverOrder,
    providers.filter((provider) => provider.driver === driver),
  );
  const profileLists = accounts.map(
    (account) => autoModeProfileSelections(settings, account) ?? [],
  );
  const maxRank = profileLists.reduce((max, list) => Math.max(max, list.length), 0);
  const candidates: Array<AutoModeModel> = [];
  const seen = new Set<string>();
  for (let rank = 0; rank < maxRank; rank += 1) {
    for (const profiles of profileLists) {
      const choice = profiles[rank]?.() ?? null;
      if (choice === null || seen.has(choice.model)) continue;
      seen.add(choice.model);
      candidates.push({
        model: choice.model,
        ...(choice.options?.length ? { options: choice.options } : {}),
      });
    }
  }
  return candidates.length > 0 ? candidates : [auto];
}

function applyRequestComplexity(input: {
  readonly context: AccountRoutingContext & {
    readonly projectId: ProjectId;
    readonly background?: boolean | undefined;
    readonly scheduled?: boolean | undefined;
  };
  readonly selection: ModelSelection;
  readonly requestPrompt: AutoRequestPrompt | undefined;
  readonly started: boolean;
  readonly previousSelection?: ModelSelection | undefined;
  readonly preservePreviousSelection?: boolean | undefined;
  readonly routingConstraints?: AutoRoutingConstraints | undefined;
}): ModelSelection {
  if (input.selection.autoAccount !== true || input.selection.quotaAwareAuto === true) {
    return input.selection;
  }
  const chosenAccount = input.context.providers.find(
    (provider) => provider.instanceId === input.selection.instanceId,
  );
  if (chosenAccount === undefined) return input.selection;
  const modelHasRoom = (slug: string) =>
    isSubscriptionAccount(chosenAccount) || isPayPerUseAccount(chosenAccount)
      ? modelWithRoom(chosenAccount, { ...input.context, model: slug }) !== null
      : runnableModel(chosenAccount, { ...input.context, model: slug }) !== null;
  if (
    input.preservePreviousSelection === true &&
    input.started &&
    input.previousSelection !== undefined
  ) {
    return preserveAutoSelectionOnAccount({
      selection: input.selection,
      previousSelection: input.previousSelection,
      account: chosenAccount,
      modelHasRoom,
    });
  }
  const hasTierConstraint =
    input.routingConstraints?.capabilityTier !== undefined ||
    input.routingConstraints?.minTier !== undefined;
  if (input.requestPrompt === undefined && !hasTierConstraint) {
    return input.selection;
  }
  const complexity =
    input.requestPrompt === undefined
      ? undefined
      : classifyAutoRequestComplexity({
          text: input.requestPrompt.text,
          attachmentCount: input.requestPrompt.attachmentCount,
          started: input.started,
        });
  return applyAutoRoutingConstraints({
    selection: input.selection,
    constraints: input.routingConstraints,
    complexity,
    account: chosenAccount,
    started: input.started,
    previousModel: input.started ? input.previousSelection?.model : undefined,
    configuredAuto: effectiveAutoModeModelFor(input.context.settings, chosenAccount.driver, [
      chosenAccount,
    ]),
    modelHasRoom,
  });
}

export interface AutoRouteInput extends AccountRoutingContext, McpSignIns {
  readonly selection: ModelSelection;
  readonly projectId: ProjectId;
  /** The account the thread already runs on; null for a thread with no run yet. */
  readonly currentInstanceId: ProviderInstanceId | null;
  /** A thread that already ran stays on its provider until none of its accounts has room. */
  readonly started: boolean;
  /** The current account produced thinking in the thread's history, which no other may replay. */
  readonly currentHoldsThinking?: boolean | undefined;
  /** A scheduled task's run, which spends the room that would be lost first. */
  readonly scheduled?: boolean | undefined;
  /** A background/automated/delegated run, which must never consume interactive-only accounts. */
  readonly background?: boolean | undefined;
  readonly observe?: ObserveAccount;
  /** Optional prompt context for deterministic Auto-mode complexity routing. */
  readonly requestPrompt?: AutoRequestPrompt | undefined;
  /** Server-recorded model selection the started thread actually ran. */
  readonly previousSelection?: ModelSelection | undefined;
  /** Preserve previousSelection (model + options) on server continuations and wakes. */
  readonly preservePreviousSelection?: boolean | undefined;
  /** Declarative capability tier and cross-provider dissimilarity constraints. */
  readonly routingConstraints?: AutoRoutingConstraints | undefined;
}

/** A started thread moved to another provider because every account of its own is out of plan usage. */
export interface CrossProviderMove {
  readonly from: ProviderInstanceId;
  /** When the first account of the provider it left gets plan usage back, as an ISO time, or null when unknown. */
  readonly until: string | null;
  /** What the thread shows the person: which provider is out, until when, and where it continued. */
  readonly notice: string;
}

export interface AutoRouteResult {
  readonly selection: ModelSelection;
  readonly move: CrossProviderMove | null;
  readonly degradedReason?: AutoRoutingDegradationReason | undefined;
}

/** "Claude account akucheri": the provider, then the account by its own name when it has one. */
function accountLabel(account: ServerProvider | undefined, instanceId: ProviderInstanceId) {
  if (account === undefined) return instanceId;
  const provider = PROVIDER_DISPLAY_NAMES[account.driver] ?? account.driver;
  if (account.displayName !== undefined && account.displayName !== provider) {
    return `${provider} account ${account.displayName}`;
  }
  return instanceId === defaultInstanceIdForDriver(account.driver)
    ? provider
    : `${provider} account ${instanceId}`;
}

function crossProviderNotice(
  input: Pick<AccountRoutingContext, "providers">,
  from: ProviderInstanceId,
  until: string | null,
  to: ModelSelection,
): string {
  const named = (id: ProviderInstanceId) => input.providers.find((p) => p.instanceId === id);
  const left = named(from);
  const provider = left === undefined ? from : (PROVIDER_DISPLAY_NAMES[left.driver] ?? from);
  const destination = accountLabel(named(to.instanceId), to.instanceId);
  return until === null
    ? `Every ${provider} account is out of plan usage. Continued on ${destination} (${to.model}).`
    : `Every ${provider} account is out of plan usage until ${until.slice(0, 16).replace("T", " ")} UTC. Continued on ${destination} (${to.model}).`;
}

function resolveCandidateModelForProvider(
  provider: ServerProvider,
  input: LimitInput & { readonly projectId: ProjectId },
  preferredModel: string | null,
  excludedFamilies: ReadonlySet<string>,
): string | null {
  if (preferredModel !== null) {
    const resolved = runnableModel(provider, { ...input, model: preferredModel });
    if (
      resolved !== null &&
      !excludedFamilies.has(vendorFamilyOfDriver(provider.driver, resolved))
    ) {
      return resolved;
    }
  }
  const activeModels = provider.models.filter((model) => !model.isLegacy && !model.isCustom);
  const nonExcluded = activeModels.filter(
    (model) => !excludedFamilies.has(vendorFamilyOfDriver(provider.driver, model.slug)),
  );
  const pool = nonExcluded.length > 0 ? nonExcluded : activeModels;
  const withRoom = pool.find(
    (model) =>
      accountLimitEnd(provider, input, model.slug) === null &&
      (runsOnCredits(provider, input, canonicalModel(provider, model.slug)) ||
        provider.usageLimits?.usageAllowed !== false),
  );
  if (withRoom !== undefined) return withRoom.slug;
  const preferredDefault = pool.find((model) => model.isDefault) ?? pool[0];
  if (preferredDefault !== undefined) return preferredDefault.slug;
  return provider.models.length === 0 ? preferredModel : null;
}

/**
 * Resolves an Auto selection, any cross-provider move (`planFirstMove`), and any constraint
 * degradation reason. `crossProvider` false keeps a started thread on its own provider.
 */
export function autoRoute(input: AutoRouteInput, crossProvider = true): AutoRouteResult {
  const stay = (selection: ModelSelection): AutoRouteResult => ({ selection, move: null });
  const namedSelection = input.providers.find(
    (provider) => provider.instanceId === input.selection.instanceId,
  );
  const billingPriority =
    namedSelection !== undefined &&
    input.providers.some(
      (provider) => provider.driver === namedSelection.driver && isPayPerUseAccount(provider),
    );
  if (
    input.selection.quotaAwareAuto === true ||
    (input.selection.autoAccount !== true && !billingPriority)
  ) {
    return stay(input.selection);
  }
  const background = isBackgroundContext(input);
  const excludedFamilies = excludedVendorFamilies(input.routingConstraints);
  const { selection, driver, searchModel } = resolveAutoRoute(input);
  const startedKnownRoomAuto =
    input.started &&
    input.selection.autoAccount === true &&
    activeAutoModeProvider(input.settings) !== null &&
    driver !== undefined &&
    driverKnowsModelRoom(input, driver, searchModel);
  if (
    (selection === input.selection && !billingPriority && !startedKnownRoomAuto) ||
    driver === undefined
  ) {
    return stay(selection);
  }
  if (
    crossProvider &&
    input.started &&
    input.settings.failoverLimitedThreads &&
    input.selection.autoAccount === true
  ) {
    const moved = planFirstMove(input, selection, true);
    if (moved !== null) {
      const until = limitEndIso(moved.until);
      return {
        selection: moved.selection,
        move: {
          from: selection.instanceId,
          until,
          notice: crossProviderNotice(input, selection.instanceId, until, moved.selection),
        },
        ...(moved.degradedReason === undefined ? {} : { degradedReason: moved.degradedReason }),
      };
    }
  }

  if (excludedFamilies.size === 0 || input.started || input.selection.autoAccount !== true) {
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
      model: searchModel,
      preferEarliestReset: input.scheduled === true,
    };
    const backgroundSearch = { ...search, background: true };
    const observed =
      input.observe && input.settings.failoverLimitedThreads
        ? accountsWithRoom(backgroundSearch, input.observe)
        : undefined;
    const candidates = autoDriverCandidates(input.settings, input.providers, driver);
    const pickForSearch = (
      candidateSearch: AccountSearch,
      withRoomList: ReadonlyArray<ReturnType<typeof accountsWithRoom>[number]>,
    ) => {
      if (current !== undefined) {
        const model = modelWithRoom(current, candidateSearch);
        if (model !== null) {
          const keep = { instanceId: current.instanceId, model };
          const onCredits = runsOnCredits(current, input, canonicalModel(current, model));
          const signedIn = pendingSignIns(input, current.instanceId).length === 0;
          // Moving a thread with saved thinking starts it fresh, so plan room outweighs rank.
          const pinned =
            input.currentHoldsThinking === true &&
            !isPayPerUseAccount(current) &&
            accountUsageTier(current, input.nowMs, model) === 0;
          if (pinned || (!onCredits && signedIn && !billingPriority)) return keep;
          // Plan usage comes first, then no sign-in, so the top one is the move or there is none.
          const top = withRoomList[0];
          if (top === undefined || top.instanceId === current.instanceId) return keep;
          const better = input.providers.find((provider) => provider.instanceId === top.instanceId);
          if (
            billingPriority &&
            better &&
            compareAccountUsagePriority(better, current, input.nowMs, model) < 0
          ) {
            return top;
          }
          if (onCredits && !top.onCredits) return top;
          return !signedIn &&
            pendingSignIns(input, top.instanceId).length === 0 &&
            (onCredits || !top.onCredits)
            ? top
            : keep;
        }
      }
      return withRoomList[0];
    };
    const optionsFor = (
      instanceId: ProviderInstanceId,
      model: string,
      candidateOptions: AutoModeModel["options"],
    ) => {
      const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
      const descriptors = provider?.models.find((candidate) => candidate.slug === model)
        ?.capabilities?.optionDescriptors;
      return acceptedOptionSelections(descriptors, candidateOptions);
    };
    const pickTarget = ():
      | {
          readonly instanceId: ProviderInstanceId;
          readonly model: string;
          readonly options?: AutoModeModel["options"];
          readonly replaceOptions: boolean;
        }
      | undefined => {
      if (candidates.length > 1) {
        for (const candidate of candidates) {
          const candidateSearch =
            candidate.model === searchModel ? search : { ...search, model: candidate.model };
          const candidateBackgroundSearch =
            candidate.model === searchModel
              ? backgroundSearch
              : { ...backgroundSearch, model: candidate.model };
          const withRoomList =
            candidate.model === searchModel
              ? (observed ?? accountsWithRoom(candidateBackgroundSearch))
              : accountsWithRoom(candidateBackgroundSearch);
          const picked = pickForSearch(candidateSearch, withRoomList);
          if (picked !== undefined) {
            return {
              instanceId: picked.instanceId,
              model: picked.model,
              options: optionsFor(picked.instanceId, picked.model, candidate.options),
              replaceOptions: true,
            };
          }
        }
        const named = input.providers.find(
          (provider) => provider.instanceId === selection.instanceId,
        );
        const keep =
          current ??
          (named !== undefined &&
          !isSubscriptionAccount(named) &&
          isProviderInstanceBackgroundAllowed(input.settings, named.instanceId)
            ? named
            : undefined);
        if (keep !== undefined) {
          const keepBaseSearch = keep === current ? search : backgroundSearch;
          for (const candidate of candidates) {
            const kept = runnableModel(keep, { ...keepBaseSearch, model: candidate.model });
            if (kept !== null) {
              return {
                instanceId: keep.instanceId,
                model: kept,
                options: optionsFor(keep.instanceId, kept, candidate.options),
                replaceOptions: true,
              };
            }
          }
        }
        let earliest:
          | {
              readonly instanceId: ProviderInstanceId;
              readonly model: string;
              readonly end: number | null;
              readonly options: AutoModeModel["options"];
            }
          | undefined;
        for (const candidate of candidates) {
          const waitOn = firstAccountWithRoomAgain({
            ...backgroundSearch,
            model: candidate.model,
          });
          if (waitOn === undefined) continue;
          const waitAt = waitOn.end ?? input.nowMs;
          if (earliest === undefined || waitAt < (earliest.end ?? input.nowMs)) {
            earliest = {
              instanceId: waitOn.instanceId,
              model: waitOn.model,
              end: waitOn.end,
              options: optionsFor(waitOn.instanceId, waitOn.model, candidate.options),
            };
          }
        }
        return earliest !== undefined
          ? {
              instanceId: earliest.instanceId,
              model: earliest.model,
              options: earliest.options,
              replaceOptions: true,
            }
          : current === undefined
            ? undefined
            : { instanceId: current.instanceId, model: selection.model, replaceOptions: false };
      }
      const picked = pickForSearch(search, observed ?? accountsWithRoom(backgroundSearch));
      if (picked !== undefined) return { ...picked, replaceOptions: false };
      // No subscription account has room. A thread keeps an account that can still run, and a new
      // one starts on its named account when that has no usage limits (an API key).
      const named = input.providers.find(
        (provider) => provider.instanceId === selection.instanceId,
      );
      const keep =
        current !== undefined && !isPayPerUseAccount(current)
          ? current
          : named !== undefined &&
              !isSubscriptionAccount(named) &&
              !isPayPerUseAccount(named) &&
              isProviderInstanceBackgroundAllowed(input.settings, named.instanceId)
            ? named
            : undefined;
      const kept =
        keep === undefined
          ? null
          : runnableModel(keep, keep === current ? search : backgroundSearch);
      if (keep !== undefined && kept !== null) {
        return { instanceId: keep.instanceId, model: kept, replaceOptions: false };
      }
      const waitOn = firstAccountWithRoomAgain(backgroundSearch);
      return waitOn !== undefined
        ? { instanceId: waitOn.instanceId, model: waitOn.model, replaceOptions: false }
        : current === undefined
          ? undefined
          : { instanceId: current.instanceId, model: selection.model, replaceOptions: false };
    };
    const target =
      input.settings.failoverLimitedThreads || billingPriority ? pickTarget() : undefined;
    const routed =
      target === undefined
        ? selection
        : target.replaceOptions
          ? withModelSelectionOptions(
              { ...selection, instanceId: target.instanceId, model: target.model },
              target.options,
            )
          : target.instanceId === selection.instanceId && target.model === selection.model
            ? selection
            : { ...selection, instanceId: target.instanceId, model: target.model };
    const tuned = applyRequestComplexity({
      context: input,
      selection: routed,
      requestPrompt: input.requestPrompt,
      started: input.started,
      previousSelection: input.started ? (input.previousSelection ?? input.selection) : undefined,
      preservePreviousSelection: input.preservePreviousSelection,
      routingConstraints: input.routingConstraints,
    });
    return stay(modelPicksEqual(tuned, input.selection) ? input.selection : tuned);
  }

  interface AutoProviderRouteCandidate {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly model: string;
    readonly options?: ReadonlyArray<ProviderOptionSelection> | undefined;
    readonly hasQuota: boolean;
    readonly limitEndMs: number;
  }

  const candidates: Array<AutoProviderRouteCandidate> = [];
  const seenInstances = new Set<ProviderInstanceId>();

  const pushCandidate = (candidate: AutoProviderRouteCandidate) => {
    if (seenInstances.has(candidate.instanceId)) return;
    seenInstances.add(candidate.instanceId);
    candidates.push(candidate);
  };

  const addDriverCandidates = (
    candidateDriver: ProviderDriverKind,
    preferredModel: string | null,
    observe?: ObserveAccount,
  ) => {
    const autoCandidates = autoDriverCandidates(input.settings, input.providers, candidateDriver);
    const primaryAuto =
      autoCandidates[0] ??
      effectiveAutoModeModelFor(input.settings, candidateDriver, input.providers);
    const orderedAutoCandidates =
      preferredModel !== null &&
      autoCandidates.every((candidate) => candidate.model !== preferredModel)
        ? [
            {
              model: preferredModel,
              ...(primaryAuto?.options ? { options: primaryAuto.options } : {}),
            },
            ...autoCandidates,
          ]
        : autoCandidates.length > 0
          ? autoCandidates
          : preferredModel === null
            ? []
            : [
                {
                  model: preferredModel,
                  ...(primaryAuto?.options ? { options: primaryAuto.options } : {}),
                },
              ];
    const prioritizedAutoCandidates = [
      ...orderedAutoCandidates.filter(
        (candidate) =>
          !excludedFamilies.has(vendorFamilyOfDriver(candidateDriver, candidate.model)),
      ),
      ...orderedAutoCandidates.filter((candidate) =>
        excludedFamilies.has(vendorFamilyOfDriver(candidateDriver, candidate.model)),
      ),
    ];
    let observedOnce = false;
    if (input.settings.failoverLimitedThreads) {
      for (const candidate of prioritizedAutoCandidates) {
        const inRoom = accountsWithRoom(
          {
            ...input,
            background,
            driver: candidateDriver,
            model: candidate.model,
            preferEarliestReset: input.scheduled === true,
          },
          !observedOnce ? observe : undefined,
        );
        observedOnce = true;
        for (const account of inRoom) {
          const provider = input.providers.find((entry) => entry.instanceId === account.instanceId);
          if (!account.onCredits && provider?.usageLimits?.usageAllowed === false) {
            continue;
          }
          const descriptors = provider?.models.find((model) => model.slug === account.model)
            ?.capabilities?.optionDescriptors;
          pushCandidate({
            instanceId: account.instanceId,
            driver: candidateDriver,
            model: account.model,
            options: acceptedOptionSelections(descriptors, candidate.options),
            hasQuota: true,
            limitEndMs: input.nowMs,
          });
        }
      }
    }
    const orderedProviders = orderProviderInstancesForFailover(
      input.settings.providerInstanceFailoverOrder,
      input.providers.filter(
        (provider) =>
          provider.driver === candidateDriver && !seenInstances.has(provider.instanceId),
      ),
    );
    const preferredNonExcluded = prioritizedAutoCandidates[0]?.model ?? preferredModel;
    for (const provider of orderedProviders) {
      if (
        !canAccountRun(provider, input.settings, input.projectId, { background }) ||
        (provider.auth.loginExpiresAt && Date.parse(provider.auth.loginExpiresAt) <= input.nowMs)
      ) {
        continue;
      }
      const chosenModel = resolveCandidateModelForProvider(
        provider,
        input,
        preferredNonExcluded,
        excludedFamilies,
      );
      if (chosenModel === null) continue;
      const limitEnd = accountLimitEnd(provider, input, chosenModel);
      const usageAllowed =
        runsOnCredits(provider, input, canonicalModel(provider, chosenModel)) ||
        provider.usageLimits?.usageAllowed !== false;
      const descriptors = provider.models.find((model) => model.slug === chosenModel)?.capabilities
        ?.optionDescriptors;
      const matchedCandidate = prioritizedAutoCandidates.find(
        (candidate) => candidate.model === chosenModel,
      );
      const hasRoomNow =
        ((!isSubscriptionAccount(provider) && !isPayPerUseAccount(provider)) ||
          (limitEnd === null && usageAllowed)) &&
        (!providerKnowsModelRoom(provider, input, chosenModel) ||
          !input.settings.failoverLimitedThreads ||
          limitEnd === null) &&
        usageAllowed;
      pushCandidate({
        instanceId: provider.instanceId,
        driver: candidateDriver,
        model: chosenModel,
        options: acceptedOptionSelections(
          descriptors,
          matchedCandidate?.options ?? primaryAuto?.options,
        ),
        hasQuota: hasRoomNow,
        limitEndMs: limitEnd ?? input.nowMs,
      });
    }
  };

  addDriverCandidates(driver, searchModel, input.observe);
  const visitedDrivers = new Set<ProviderDriverKind>([driver]);
  for (const provider of orderProviderInstancesForFailover(
    input.settings.providerInstanceFailoverOrder,
    input.providers,
  )) {
    if (visitedDrivers.has(provider.driver)) continue;
    visitedDrivers.add(provider.driver);
    const auto = effectiveAutoModeModelFor(input.settings, provider.driver, input.providers);
    addDriverCandidates(provider.driver, auto?.model ?? null);
  }

  if (candidates.length === 0) {
    return stay(selection);
  }

  const filtered = filterEligibleAutoProviders(candidates, input.routingConstraints);
  const chosen = filtered.providers.some((candidate) => candidate.hasQuota)
    ? filtered.providers.find((candidate) => candidate.hasQuota)
    : filtered.providers.toSorted((left, right) => left.limitEndMs - right.limitEndMs)[0];
  const routed =
    chosen === undefined ||
    (chosen.instanceId === selection.instanceId && chosen.model === selection.model)
      ? selection
      : {
          instanceId: chosen.instanceId,
          model: chosen.model,
          ...(chosen.options && chosen.options.length > 0 ? { options: chosen.options } : {}),
          autoAccount: true as const,
        };
  const tuned = applyRequestComplexity({
    context: input,
    selection: routed,
    requestPrompt: input.requestPrompt,
    started: input.started,
    previousSelection: undefined,
    preservePreviousSelection: input.preservePreviousSelection,
    routingConstraints: input.routingConstraints,
  });

  return {
    selection: modelPicksEqual(tuned, input.selection) ? input.selection : tuned,
    move: null,
    ...(filtered.degradedReason === undefined ? {} : { degradedReason: filtered.degradedReason }),
  };
}

/**
 * Resolves an Auto selection and reports any cross-provider move or graceful degradation reason.
 */
export function routeAutoAccountWithDetails(input: AutoRouteInput): AutoRouteResult {
  return autoRoute(input);
}

/**
 * Where an Auto selection runs. With account switching on, a thread keeps an account with room
 * unless the top one ranks above it (plan usage over credits, then no MCP sign-in), or while it has
 * plan room and the thread holds its thinking; else the top one with room. With none, it keeps one
 * that can still run, else the one whose limit ends first.
 */
export function routeAutoAccount(input: AutoRouteInput): ModelSelection {
  return autoRoute(input).selection;
}

/** Why a launch started on another account than the one it named. */
export type LaunchFailover =
  | { readonly reason: "usageLimit"; readonly crossProviderFrom?: ProviderInstanceId }
  | { readonly reason: "signedOut" }
  | { readonly reason: "mcpSignIn"; readonly mcpServers: ReadonlyArray<string> };

interface LaunchInput {
  readonly selection: ModelSelection;
  readonly projectId: ProjectId;
  readonly scheduled?: boolean | undefined;
  readonly background?: boolean | undefined;
  readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
  readonly requestPrompt?: AutoRequestPrompt | undefined;
  readonly routingConstraints?: AutoRoutingConstraints | undefined;
  /** Instances already rejected pre-send for this fresh Auto launch and excluded from retries. */
  readonly excludedInstanceIds?: ReadonlyArray<ProviderInstanceId> | undefined;
}

export interface LaunchRoute {
  readonly selection: ModelSelection;
  /** Null when the launch stays on the account it named. */
  readonly failover: LaunchFailover | null;
  readonly degradedReason?: AutoRoutingDegradationReason | undefined;
}

/**
 * Routes a named launch within its provider, or to the saved sign-out fallback.
 */
function routeNamedLaunch(input: AccountRoutingContext & McpSignIns & LaunchInput): LaunchRoute {
  const stay: LaunchRoute = { selection: input.selection, failover: null };
  if (input.selection.autoAccount === true) {
    return stay;
  }
  const current = input.providers.find(
    (provider) => provider.instanceId === input.selection.instanceId,
  );
  if (current === undefined) return stay;
  const disallowedForBackground =
    isBackgroundContext(input) &&
    !isProviderInstanceBackgroundAllowed(input.settings, current.instanceId);
  if (!disallowedForBackground) {
    const selection = routeAutoAccount({
      ...input,
      currentInstanceId: input.selection.instanceId,
      started: false,
    });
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

function primaryLaunch(input: AccountRoutingContext & McpSignIns & LaunchInput): LaunchRoute {
  if (input.selection.autoAccount === true) {
    const routed = routeAutoAccountWithDetails({
      ...input,
      currentInstanceId: null,
      started: false,
    });
    return {
      selection: routed.selection,
      failover: null,
      ...(routed.degradedReason === undefined ? {} : { degradedReason: routed.degradedReason }),
    };
  }
  return routeNamedLaunch(input);
}

function alternateLaunches(
  input: AccountRoutingContext & LaunchInput,
  primaryDriver: ProviderDriverKind,
  options?: { readonly allowWhenFailoverOff?: boolean },
) {
  if (!input.settings.failoverLimitedThreads && options?.allowWhenFailoverOff !== true) return [];
  return crossProviderSearches(input, primaryDriver, { background: true });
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
  const searches = (input.fallbackModelSelections ?? []).flatMap((selection) => {
    const named = eligible.find((provider) => provider.instanceId === selection.instanceId);
    return named === undefined ? [] : [{ selection, driver: named.driver, preferNamed: true }];
  });
  const drivers = new Set<ProviderDriverKind>();
  for (const provider of orderProviderInstancesForFailover(
    input.settings.providerInstanceFailoverOrder,
    eligible,
  )) {
    if (!providerKnowsModelRoom(provider, input) || drivers.has(provider.driver)) continue;
    drivers.add(provider.driver);
    for (const auto of autoDriverCandidates(input.settings, eligible, provider.driver)) {
      searches.push({
        selection: {
          instanceId: provider.instanceId,
          ...auto,
          ...(input.selection.autoAccount === true ? { autoAccount: true } : {}),
        },
        driver: provider.driver,
        preferNamed: false,
      });
    }
  }
  return searches;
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
  options?: { readonly allowWhenFailoverOff?: boolean },
): ReadonlyArray<{
  readonly selection: ModelSelection;
  readonly driver: ProviderDriverKind;
  readonly onCredits: boolean;
}> {
  const searches = alternateLaunches(input, primaryDriver, options).map(
    ({ selection, driver, preferNamed }) => ({
      selection,
      driver,
      preferNamed,
      accounts: accountsWithRoom({
        ...input,
        background: true,
        driver,
        model: selection.model,
        preferEarliestReset: input.scheduled === true,
      }),
    }),
  );
  return [false, true].flatMap((onCredits) =>
    searches.flatMap(({ selection, driver, preferNamed, accounts }) => {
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
      const targetProvider = input.providers.find(
        (candidate) => candidate.instanceId === account.instanceId,
      );
      const targetDescriptors = targetProvider?.models.find(
        (candidate) => candidate.slug === account.model,
      )?.capabilities?.optionDescriptors;
      const routedBase: ModelSelection = {
        ...selection,
        instanceId: account.instanceId,
        model: account.model,
      };
      const routedSelection = preferNamed
        ? routedBase
        : withModelSelectionOptions(
            routedBase,
            acceptedOptionSelections(targetDescriptors, selection.options),
          );
      return [
        {
          selection: routedSelection,
          driver,
          onCredits,
        },
      ];
    }),
  );
}

function pickCrossProviderRoute(
  input: AccountRoutingContext & McpSignIns & LaunchInput,
  eligible: ReadonlyArray<{
    readonly selection: ModelSelection;
    readonly driver: ProviderDriverKind;
    readonly onCredits: boolean;
  }>,
  started: boolean,
): {
  readonly selection: ModelSelection;
  readonly degradedReason?: AutoRoutingDegradationReason | undefined;
} | null {
  if (eligible.length === 0) return null;
  const auto = input.selection.autoAccount === true;
  const excludedFamilies =
    !started && auto ? excludedVendorFamilies(input.routingConstraints) : new Set<string>();
  const matches = eligible.map((candidate) => {
    const tuned = applyRequestComplexity({
      context: input,
      selection: candidate.selection,
      requestPrompt: auto ? input.requestPrompt : undefined,
      started: false,
      routingConstraints: auto ? input.routingConstraints : undefined,
    });
    return {
      instanceId: tuned.instanceId,
      driver: candidate.driver,
      selection: tuned,
    };
  });
  const filtered =
    excludedFamilies.size > 0
      ? filterEligibleAutoProviders(
          matches.map((match) => ({
            instanceId: match.instanceId,
            driver: match.driver,
            model: match.selection.model,
            hasQuota: true,
            match,
          })),
          input.routingConstraints,
        )
      : undefined;
  const picked = filtered ? filtered.providers[0]?.match : matches[0];
  return picked === undefined
    ? null
    : {
        selection: picked.selection,
        ...(filtered?.degradedReason === undefined
          ? {}
          : { degradedReason: filtered.degradedReason }),
      };
}

/**
 * Where a turn goes when its provider has no plan usage left, and when that comes back. Plan usage on
 * any provider beats prepaid credits (`runsOnCredits`, Codex), and other providers' credits beat
 * none; null keeps the turn. Claude's expiring API-credit grants (AB#5624) count as plan windows.
 */
function planFirstMove(
  input: AccountRoutingContext & McpSignIns & LaunchInput,
  selection: ModelSelection,
  started: boolean,
  options?: { readonly allowWhenFailoverOff?: boolean },
): {
  readonly selection: ModelSelection;
  readonly until: number;
  readonly degradedReason?: AutoRoutingDegradationReason | undefined;
} | null {
  const own = selectionAccounts(input, selection, started);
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
  const picked = pickCrossProviderRoute(input, eligible, started);
  return picked === null ? null : { ...picked, until: planWait.end };
}

/**
 * A fresh launch whose provider has no plan usage left can use a configured or Auto alternative,
 * as `planFirstMove` orders them.
 */
export function failoverLimitedLaunch(
  input: AccountRoutingContext & McpSignIns & LaunchInput,
): LaunchRoute {
  const excludedSet =
    input.excludedInstanceIds && input.excludedInstanceIds.length > 0
      ? new Set<ProviderInstanceId>(input.excludedInstanceIds)
      : undefined;
  if (excludedSet !== undefined && input.selection.autoAccount === true) {
    const remainingProviders = input.providers.filter(
      (provider) => !excludedSet.has(provider.instanceId),
    );
    if (remainingProviders.length === 0) {
      return { selection: input.selection, failover: null };
    }
    const filteredInput = {
      ...input,
      providers: remainingProviders,
      excludedInstanceIds: undefined,
    };
    const resolved = resolveAutoModelSelection({
      selection: input.selection,
      settings: input.settings,
      accounts: remainingProviders,
      projectId: input.projectId,
      started: false,
      background: isBackgroundContext(input),
    });
    if (!excludedSet.has(resolved.instanceId)) {
      const moved = planFirstMove(filteredInput, resolved, false, { allowWhenFailoverOff: true });
      const chosen = moved?.selection ?? resolved;
      return {
        selection: { ...chosen, autoAccount: true },
        failover: { reason: "usageLimit", crossProviderFrom: input.selection.instanceId },
        ...(moved?.degradedReason === undefined ? {} : { degradedReason: moved.degradedReason }),
      };
    }
    const primaryDriver =
      input.providers.find((provider) => provider.instanceId === input.selection.instanceId)
        ?.driver ?? activeAutoModeProvider(input.settings);
    if (primaryDriver !== null) {
      const picked = pickCrossProviderRoute(
        filteredInput,
        crossProviderRoutes(filteredInput, primaryDriver, { allowWhenFailoverOff: true }),
        false,
      );
      if (picked !== null) {
        return {
          selection: { ...picked.selection, autoAccount: true },
          failover: { reason: "usageLimit", crossProviderFrom: input.selection.instanceId },
          ...(picked.degradedReason === undefined ? {} : { degradedReason: picked.degradedReason }),
        };
      }
    }
    for (const candidate of remainingProviders) {
      const candidateModel = candidate.models[0]?.slug;
      if (!candidateModel) continue;
      const room = accountsWithRoom({
        ...filteredInput,
        driver: candidate.driver,
        model: candidateModel,
      });
      const usable = room.find((entry) => entry.instanceId === candidate.instanceId);
      if (usable !== undefined) {
        return {
          selection: {
            instanceId: candidate.instanceId,
            model: usable.model,
            autoAccount: true,
          },
          failover: { reason: "usageLimit", crossProviderFrom: input.selection.instanceId },
        };
      }
    }
    return { selection: input.selection, failover: null };
  }
  if (input.selection.quotaAwareAuto === true)
    return { selection: input.selection, failover: null };
  const primary = primaryLaunch(input);
  const excludedFamilies =
    input.selection.autoAccount === true
      ? excludedVendorFamilies(input.routingConstraints)
      : new Set<string>();
  const hasAutoConstraints =
    input.selection.autoAccount === true &&
    (excludedFamilies.size > 0 ||
      input.routingConstraints?.capabilityTier !== undefined ||
      input.routingConstraints?.minTier !== undefined);
  const unchanged: LaunchRoute =
    input.selection.autoAccount === true
      ? hasAutoConstraints
        ? primary
        : { selection: input.selection, failover: null }
      : primary;
  const backgroundDisallowed =
    isBackgroundContext(input) &&
    !isProviderInstanceBackgroundAllowed(input.settings, primary.selection.instanceId);
  const moved = planFirstMove(input, primary.selection, false, {
    allowWhenFailoverOff: backgroundDisallowed,
  });
  if (moved !== null) {
    return {
      selection: moved.selection,
      failover: { reason: "usageLimit", crossProviderFrom: primary.selection.instanceId },
      ...(moved.degradedReason === undefined ? {} : { degradedReason: moved.degradedReason }),
    };
  }
  if (!backgroundDisallowed) return unchanged;
  const primaryDriver =
    input.providers.find((provider) => provider.instanceId === primary.selection.instanceId)
      ?.driver ??
    (input.selection.autoAccount === true ? activeAutoModeProvider(input.settings) : null);
  if (primaryDriver === null) return unchanged;
  const picked = pickCrossProviderRoute(
    input,
    crossProviderRoutes(input, primaryDriver, { allowWhenFailoverOff: true }),
    false,
  );
  return picked === null
    ? unchanged
    : {
        selection: picked.selection,
        failover: { reason: "usageLimit", crossProviderFrom: primary.selection.instanceId },
        ...(picked.degradedReason === undefined ? {} : { degradedReason: picked.degradedReason }),
      };
}

/** The fallback model selection, when it is another account that can take the launch now. */
function fallbackLaunch(
  input: AccountRoutingContext & { readonly projectId: ProjectId; readonly background?: boolean },
  signedOut: ServerProvider,
): ModelSelection | null {
  const fallback = input.settings.fallbackModelSelection;
  const provider = fallback
    ? input.providers.find((candidate) => candidate.instanceId === fallback.instanceId)
    : undefined;
  if (!fallback || provider === undefined || provider.instanceId === signedOut.instanceId) {
    return null;
  }
  const model = runnableModel(provider, { ...input, model: fallback.model });
  return model === null || accountLimitEnd(provider, input, model) !== null
    ? null
    : { ...fallback, model };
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
 * room again. `started` judges a thread that already ran, whose Auto stays on its provider's model.
 */
function selectionAccounts(
  input: AccountRoutingContext & LaunchInput,
  selection: ModelSelection,
  started: boolean,
) {
  const own = input.providers.find((provider) => provider.instanceId === selection.instanceId);
  if (own === undefined) return null;
  const switching =
    input.settings.failoverLimitedThreads &&
    driverKnowsModelRoom(input, own.driver, selection.model);
  if (input.selection.autoAccount === true && switching) {
    const candidates = autoDriverCandidates(input.settings, input.providers, own.driver);
    if (candidates.length > 1) {
      const byInstance = new Map<
        ProviderInstanceId,
        { instanceId: ProviderInstanceId; end: number | null; planEnd: number | null }
      >();
      const earlier = (a: number | null, b: number | null) =>
        a === null || b === null ? null : Math.min(a, b);
      for (const candidate of candidates) {
        for (const provider of input.providers) {
          const model =
            provider.instanceId === own.instanceId
              ? runnableModel(provider, { ...input, model: candidate.model })
              : provider.driver === own.driver
                ? usableModel(provider, { ...input, background: true, model: candidate.model })
                : null;
          if (model === null) continue;
          const end = accountLimitEnd(provider, input, model);
          const planEnd = accountLimitDetail(provider, input, model, usedUpWindowEnd)?.end ?? null;
          const existing = byInstance.get(provider.instanceId);
          byInstance.set(provider.instanceId, {
            instanceId: provider.instanceId,
            end: existing === undefined ? end : earlier(existing.end, end),
            planEnd: existing === undefined ? planEnd : earlier(existing.planEnd, planEnd),
          });
        }
      }
      return { driver: own.driver, accounts: [...byInstance.values()] };
    }
  }
  const peerModel =
    input.selection.autoAccount === true
      ? resolveAutoRoute({ ...input, started }).searchModel
      : selection.model;
  const accounts = input.providers.flatMap((provider) => {
    const model =
      provider.instanceId === own.instanceId
        ? runnableModel(provider, { ...input, model: selection.model })
        : switching && provider.driver === own.driver
          ? usableModel(provider, { ...input, background: true, model: peerModel })
          : null;
    return model === null
      ? []
      : [
          {
            instanceId: provider.instanceId,
            end: accountLimitEnd(provider, input, model),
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
  started = false,
): UsageWait | null {
  const own = selectionAccounts(input, selection, started);
  const blocked = own === null ? null : waitForRoom(own.driver, own.accounts);
  const startedKnownRoomAuto =
    started &&
    input.selection.autoAccount === true &&
    activeAutoModeProvider(input.settings) !== null &&
    own !== null &&
    driverKnowsModelRoom(input, own.driver, selection.model);
  if (blocked === null || (started && selection === input.selection && !startedKnownRoomAuto)) {
    return blocked;
  }
  const backgroundDisallowed =
    !started &&
    isBackgroundContext(input) &&
    !isProviderInstanceBackgroundAllowed(input.settings, selection.instanceId);
  const waits = [blocked];
  for (const { selection: alternate, driver } of alternateLaunches(input, blocked.driver, {
    allowWhenFailoverOff: backgroundDisallowed,
  })) {
    const accounts = accountsByLimitEnd({
      ...input,
      background: true,
      driver,
      model: alternate.model,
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
  const primary = primaryLaunch({ ...input, mcpSignInsNeeded: new Map() });
  return selectionWait(input, primary.selection);
}

/** The limited thread's own provider, with the first reset the thread can actually use. */
function startedThreadWait(input: AccountRoutingContext & LaunchInput) {
  const { selection, driver } = resolveAutoRoute({ ...input, started: true });
  const wait = selectionWait(input, selection, true);
  return wait === null || driver === undefined ? null : { driver, end: wait.end };
}

/** Delegation can use any account of the provider that can run in the project. */
function delegateWait(
  input: AccountRoutingContext & { readonly projectId: ProjectId },
  driver: ProviderDriverKind,
): UsageWait | null {
  return waitForRoom(
    driver,
    input.providers.flatMap((provider) =>
      provider.driver === driver &&
      canAccountRun(provider, input.settings, input.projectId, { background: true })
        ? [
            {
              instanceId: provider.instanceId,
              end: accountLimitEnd(provider, input),
            },
          ]
        : [],
    ),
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
}

/**
 * Whether a thread has no account left on its provider and stays there until the user moves it,
 * and which accounts of other providers could take it. Null when its provider has room, when its
 * next turn moves on its own, or when usage is not what prevents the turn.
 */
export function threadLimitStand(
  input: AccountRoutingContext & {
    readonly selection: ModelSelection;
    readonly projectId: ProjectId;
  },
): ThreadLimitStand | null {
  const wait = startedThreadWait(input);
  if (wait === null) return null;
  const until = limitEndIso(wait.end);
  if (until === null) return null;
  const seenAlternatives = new Set<ProviderInstanceId>();
  const alternatives = crossProviderSearches(input, wait.driver).flatMap(({ selection, driver }) =>
    accountsWithRoom({
      ...input,
      mcpSignInsNeeded: new Map(),
      driver,
      model: selection.model,
    }).flatMap((account) => {
      if (account.onCredits || seenAlternatives.has(account.instanceId)) return [];
      seenAlternatives.add(account.instanceId);
      return [{ instanceId: account.instanceId, driver, model: account.model }];
    }),
  );
  return {
    driver: wait.driver,
    until,
    alternatives,
  };
}

export interface UsageBlock {
  /** The provider whose accounts are all out of usage; of several, the one that gets room last. */
  readonly driver: ProviderDriverKind;
  /** When the first of that provider's accounts gets room, as an ISO time. */
  readonly until: string | null;
  /** Every out-of-usage account that keeps the run from starting. */
  readonly accounts: ReadonlyArray<ProviderInstanceId>;
}

/**
 * Why a run should not start now: every account a new thread on `selection` could start on, or
 * every account of a provider it delegates to, is out of usage. Null when it can start, or when
 * no account could run it at all, which is not a usage limit. A null selection judges only the
 * delegates, as for a run sent to an existing thread, which waits for its own account.
 */
export function usageBlock(
  input: AccountRoutingContext & {
    readonly selection: ModelSelection | null;
    readonly projectId: ProjectId;
    readonly delegates: ReadonlyArray<ProviderDriverKind>;
    readonly workflow?: ProviderWorkflowRequirements | undefined;
    readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
    readonly routingConstraints?: AutoRoutingConstraints | undefined;
    readonly background?: boolean | undefined;
    readonly scheduled?: boolean | undefined;
  },
): UsageBlock | null {
  const effectiveWorkflow =
    input.workflow ?? workflowFromScheduledDelegates({ delegates: input.delegates });
  const obligations = remainingWorkflowObligations(effectiveWorkflow);
  const delegateDrivers = new Set<ProviderDriverKind>([
    ...input.delegates,
    ...obligations.strictNamedDrivers,
  ]);
  const selectionWait =
    input.selection === null
      ? null
      : input.selection.quotaAwareAuto === true
        ? (() => {
            const freshBlock = freshAutoUsageBlock({
              ...input,
              selection: input.selection,
              mcpSignInsNeeded: new Map(),
            });
            if (freshBlock === null) return null;
            return {
              driver: freshBlock.driver,
              end: freshBlock.until === null ? Infinity : Date.parse(freshBlock.until),
              accounts: freshBlock.accounts,
            };
          })()
        : launchWait({ ...input, selection: input.selection });
  const waits = [
    selectionWait,
    ...[...delegateDrivers].map((driver) => delegateWait(input, driver)),
  ].filter((wait) => wait !== null);

  if (input.workflow !== undefined) {
    const candidateDrivers = [
      ...new Set([
        ...input.providers.map((provider) => provider.driver),
        ...obligations.referencedNamedDrivers,
      ]),
    ];
    const driverWaits = new Map<ProviderDriverKind, NonNullable<ReturnType<typeof delegateWait>>>();
    const roster = candidateDrivers.map((driver) => {
      const wait = delegateWait(input, driver);
      if (wait !== null) {
        driverWaits.set(driver, wait);
      }
      return {
        driver,
        available: wait === null && input.providers.some((provider) => provider.driver === driver),
      };
    });
    const evaluation = evaluateWorkflowAgainstRoster(input.workflow, roster);
    if (!evaluation.feasible && driverWaits.size > 0) {
      const relevantWaits = obligations.referencedNamedDrivers
        .map((driver) => driverWaits.get(driver))
        .filter((wait): wait is NonNullable<typeof wait> => wait !== undefined);
      const pool = relevantWaits.length > 0 ? relevantWaits : [...driverWaits.values()];
      const earliest = pool.reduce((best, wait) => (wait.end < best.end ? wait : best));
      waits.push(earliest);
    }
  }

  if (waits.length === 0) return null;
  const last = waits.reduce((latest, wait) => (wait.end > latest.end ? wait : latest));
  return {
    driver: last.driver,
    until: limitEndIso(last.end),
    accounts: [...new Set(waits.flatMap((wait) => wait.accounts))],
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
    /**
     * Resolves an Auto selection to the model and account its next turn runs on, and says when
     * that moved a started thread to another provider (`autoRoute`).
     */
    readonly route: (
      input: {
        readonly selection: ModelSelection;
        readonly projectId: ProjectId;
        readonly currentInstanceId: ProviderInstanceId | null;
        readonly started: boolean;
        readonly currentHoldsThinking?: boolean | undefined;
        readonly scheduled?: boolean;
        readonly background?: boolean | undefined;
        readonly observe?: ObserveAccount;
        readonly requestPrompt?: AutoRequestPrompt | undefined;
        readonly previousSelection?: ModelSelection | undefined;
        readonly preservePreviousSelection?: boolean | undefined;
        readonly routingConstraints?: AutoRoutingConstraints | undefined;
      } & CreditRequest,
    ) => Effect.Effect<AutoRouteResult>;
    /** Resolves an Auto selection along with any cross-provider move or graceful degradation reason. */
    readonly routeWithDetails?: (
      input: {
        readonly selection: ModelSelection;
        readonly projectId: ProjectId;
        readonly currentInstanceId: ProviderInstanceId | null;
        readonly started: boolean;
        readonly currentHoldsThinking?: boolean | undefined;
        readonly scheduled?: boolean;
        readonly observe?: ObserveAccount;
        readonly requestPrompt?: AutoRequestPrompt | undefined;
        readonly previousSelection?: ModelSelection | undefined;
        readonly preservePreviousSelection?: boolean | undefined;
        readonly routingConstraints?: AutoRoutingConstraints | undefined;
      } & CreditRequest,
    ) => Effect.Effect<AutoRouteResult>;
    /**
     * Subscription accounts that can run this model: plan usage before prepaid credits, signed-in
     * MCP before pending sign-in, then healthy with live usage, unread, and soft-draining; within
     * each tier, remaining headroom, soonest weekly reset, and saved failover order. Lists MCP first.
     */
    readonly accountsWithRoom: (
      input: {
        readonly driver: ProviderDriverKind;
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
    ) => Effect.Effect<
      ProviderRetryUsageLimitResult,
      UnknownAccountError | ApiCreditRecovery.ApiCreditRecoveryError
    >;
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
        readonly projectId: ProjectId;
        readonly allowFailover?: boolean;
        readonly background?: boolean | undefined;
        readonly routingConstraints?: AutoRoutingConstraints | undefined;
      } & CreditRequest,
    ) => Effect.Effect<LaunchLimit | null>;
    /**
     * The account a new thread starts on, and why, when its named one is out of plan usage, signed
     * out, or must sign in to an MCP server again. Lists MCP servers first (bounded wait), so a
     * machine no client polls sees fresh sign-in state; Auto routes from those lists on its first
     * turn unless this launch changes providers.
     */
    readonly failoverLaunch: (
      input: LaunchInput &
        CreditRequest & {
          readonly discoverMcpSignIns?: boolean;
          readonly launchId?: string | undefined;
        },
    ) => Effect.Effect<LaunchRoute>;
    /**
     * `usageBlock` for a scheduled occurrence. The usage of each account in the way is read again
     * first, at most once an hour per account, and a reading that shows room lifts its recorded
     * holds. A failed check returns null, so it never keeps a task from running.
     */
    readonly scheduledRunBlock: (input: {
      readonly selection: ModelSelection | null;
      readonly projectId: ProjectId;
      readonly delegates: ReadonlyArray<ProviderDriverKind>;
      readonly workflow?: ProviderWorkflowRequirements | undefined;
      readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
      readonly routingConstraints?: AutoRoutingConstraints | undefined;
    }) => Effect.Effect<UsageBlock | null>;
    /**
     * Reads the usage of each held Codex account at most every 10 minutes, and lifts its holds as
     * soon as Codex says the account may be used again. True when it lifted one. A failed read
     * leaves the hold to its reset.
     */
    readonly releaseAllowedHolds: Effect.Effect<boolean>;
    /**
     * Single-account usable allowance and earliest credible recovery across executable accounts,
     * deduplicating duplicate local/remote/hub sightings per distinct entitlement.
     */
    readonly usableAllowances: (
      input: {
        readonly projectId: ProjectId;
        readonly modelForProvider: EvaluateUsableAllowancesInput["modelForProvider"];
        readonly observations?: EvaluateUsableAllowancesInput["observations"];
        readonly workspaceFunding?: EvaluateUsableAllowancesInput["workspaceFunding"];
        readonly background?: boolean | undefined;
        readonly scheduled?: boolean | undefined;
        readonly funding?: "verified" | "any";
      } & CreditRequest,
    ) => Effect.Effect<UsableAllowancesResult>;
    /**
     * Single destination-server selector for fresh Auto launches (interactive, scheduled, CLI,
     * MCP, role-Auto delegate, and Auto reviewer). Advances provider-first rotation on selection.
     */
    readonly selectFreshAuto?: (
      input: {
        readonly selection?: ModelSelection | undefined;
        readonly projectId: ProjectId;
        readonly scheduled?: boolean | undefined;
        readonly background?: boolean | undefined;
        readonly routingConstraints?: AutoRoutingConstraints | undefined;
        readonly capabilities?: FreshAutoCapabilityRequirements | undefined;
        readonly discoverMcpSignIns?: boolean | undefined;
        readonly funding?: "verified" | "any" | undefined;
        readonly launchId?: string | undefined;
        readonly requestWorkflowId?: string | undefined;
        readonly preservation?: CrossProviderPreservationInput | undefined;
      } & CreditRequest,
    ) => Effect.Effect<FreshAutoSelectionResult>;
    /** Associates a committed threadId/runId with an admitted fresh Auto launch. */
    readonly attachAutoLaunchRun?: (input: FreshAutoAttachRunInput) => Effect.Effect<void>;
    /** Reconciles a fresh Auto launch lifecycle transition idempotently. */
    readonly reconcileAutoLaunch?: (input: FreshAutoReconcileInput) => Effect.Effect<void>;
    /** Reconciles active Auto runs and releases stale unaccepted reservations after restart. */
    readonly reconcileAutoRestart?: (
      activeRuns: ReadonlyArray<FreshAutoRestartRun>,
    ) => Effect.Effect<void>;
    /** Declares an active cross-provider workflow and replaces prospective allowance. */
    readonly declareCrossProviderWorkflow?: (
      input: Omit<DeclareCrossProviderWorkflowInput, "nowMs"> & {
        readonly nowMs?: number | undefined;
      },
    ) => Effect.Effect<DeclaredCrossProviderWorkflow>;
    /** Rechecks remaining cross-provider workflow obligations at each stage. */
    readonly updateCrossProviderWorkflowStage?: (
      input: Omit<UpdateCrossProviderWorkflowStageInput, "nowMs"> & {
        readonly nowMs?: number | undefined;
      },
    ) => Effect.Effect<DeclaredCrossProviderWorkflow | undefined>;
    /** Attaches a running child run to a cross-provider workflow. */
    readonly attachCrossProviderWorkflowChild?: (input: {
      readonly workflowId: string;
      readonly runId: RunId;
      readonly nowMs?: number | undefined;
    }) => Effect.Effect<boolean>;
    /** Records a wait timeout without freeing any still-running child obligation. */
    readonly recordCrossProviderWaitTimeout?: (input: {
      readonly workflowId: string;
      readonly childRunId: RunId;
      readonly nowMs?: number | undefined;
    }) => Effect.Effect<DeclaredCrossProviderWorkflow | undefined>;
    /** Reconciles a cross-provider child run when it completes, fails, or is cancelled. */
    readonly reconcileCrossProviderChildRun?: (input: {
      readonly runId: RunId;
      readonly status: "running" | "completed" | "failed" | "cancelled";
      readonly driver?: ProviderDriverKind | undefined;
      readonly releaseUnusedOnFailure?: boolean | undefined;
      readonly nowMs?: number | undefined;
    }) => Effect.Effect<DeclaredCrossProviderWorkflow | undefined>;
    /** Releases unused commitments when a cross-provider workflow completes or is cancelled. */
    readonly releaseCrossProviderWorkflow?: (input: {
      readonly workflowId: string;
      readonly outcome: "completed" | "cancelled";
      readonly nowMs?: number | undefined;
    }) => Effect.Effect<DeclaredCrossProviderWorkflow | undefined>;
    /** Durably recovers cross-provider workflow ownership after restart. */
    readonly reconcileCrossProviderRestart?: (input: {
      readonly persistedWorkflows: ReadonlyArray<DeclaredCrossProviderWorkflow>;
      readonly liveOwnerThreadIds: ReadonlySet<ThreadId>;
      readonly liveRunIds: ReadonlySet<RunId>;
      readonly nowMs?: number | undefined;
    }) => Effect.Effect<void>;
    /** Returns a serializable snapshot of active cross-provider workflows. */
    readonly getCrossProviderWorkflowSnapshot?: () => Effect.Effect<
      ReadonlyArray<DeclaredCrossProviderWorkflow>
    >;
    /**
     * Read-only start-eligibility evaluation for fresh Auto launches sharing the exact same
     * candidate evaluation boundary as selectFreshAuto without mutating rotation state.
     */
    readonly checkFreshAutoEligibility?: (
      input: {
        readonly selection?: ModelSelection | undefined;
        readonly projectId: ProjectId;
        readonly scheduled?: boolean | undefined;
        readonly background?: boolean | undefined;
        readonly routingConstraints?: AutoRoutingConstraints | undefined;
        readonly capabilities?: FreshAutoCapabilityRequirements | undefined;
        readonly funding?: "verified" | "any" | undefined;
      } & CreditRequest,
    ) => Effect.Effect<FreshAutoEvaluation>;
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
    (at) => {
      const age = nowMs - Date.parse(at ?? "");
      return !(age >= 0 && age <= CREDIT_READING_MAX_AGE_MS);
    },
  );
}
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
    /** Only this provider's accounts, when the choice is among them. */
    readonly driver?: ProviderDriverKind;
  },
) {
  if (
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
      providerKnowsModelRoom(provider, input) &&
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
    const apiRecovery = yield* Effect.serviceOption(ApiCreditRecovery.ApiCreditRecovery);
    // Without a database nothing is counted against a cap, so no account spends prepaid credits.
    const ledger = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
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
      ) {
        const grants = PrepaidCreditSpend.creditGrants(settings);
        if (grants.size === 0 || ledger === undefined) return PrepaidCreditSpend.NO_CREDIT_ACCESS;
        // The reading this decision is made from counts first, so the cap holds against it.
        yield* PrepaidCreditSpend.recordCreditBalances(ledger, providers, settings);
        const scoped = [...grants.values()].some((grant) => grant.threadIds !== undefined);
        return {
          spent: yield* PrepaidCreditSpend.readCreditSpend(ledger),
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
    // Limits only steer and warn; a failed read leaves every account usable.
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
    const readUsageBlock = Effect.fn("AccountRouting.readUsageBlock")(function* (input: {
      readonly selection: ModelSelection | null;
      readonly projectId: ProjectId;
      readonly delegates: ReadonlyArray<ProviderDriverKind>;
      readonly workflow?: ProviderWorkflowRequirements | undefined;
      readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
      readonly routingConstraints?: AutoRoutingConstraints | undefined;
      readonly background?: boolean | undefined;
      readonly scheduled?: boolean | undefined;
    }) {
      const now = yield* DateTime.now;
      const providers = yield* providerRegistry.getProviders;
      const recordedLimits = yield* readLimits(now, providers);
      const settings = yield* serverSettings.getSettings;
      // An occurrence has no thread yet, so only credits allowed to every thread let it run.
      const block = usageBlock({
        ...input,
        settings,
        providers,
        recordedLimits,
        nowMs: DateTime.toEpochMillis(now),
        creditAccess: yield* readCreditAccess(settings, providers, undefined),
      });
      return { block, providers, recordedLimits };
    });
    const probedAt = yield* Ref.make(new Map<ProviderInstanceId, number>());
    const freshAutoLedger = new FreshAutoLaunchLedger();
    const crossProviderLedger = new CrossProviderWorkflowLedger();
    const freshAutoLaunchLocks = yield* KeyedLock.make<string>();
    const admitFreshAuto = (
      input: Parameters<typeof buildFreshAutoInput>[0] & {
        readonly launchId?: string | undefined;
      },
    ) => {
      const runAdmit = Effect.gen(function* () {
        if (input.launchId !== undefined) {
          const bound = freshAutoLedger.getBound(input.launchId);
          if (
            bound !== undefined &&
            bound.candidate !== undefined &&
            bound.evaluation !== undefined
          ) {
            return {
              status: "selected" as const,
              selection: bound.selection,
              candidate: bound.candidate,
              evaluation: bound.evaluation,
              ...(bound.degradedReason === undefined
                ? {}
                : { degradedReason: bound.degradedReason }),
            };
          }
        }
        const freshInput = yield* buildFreshAutoInput(input);
        const admitted = freshAutoLedger.admit(freshInput, { launchId: input.launchId });
        if (admitted.status === "no_eligible") {
          return admitted;
        }
        if (admitted.candidate !== undefined && admitted.evaluation !== undefined) {
          return {
            status: "selected" as const,
            selection: admitted.selection,
            candidate: admitted.candidate,
            evaluation: admitted.evaluation,
            ...(admitted.degradedReason === undefined
              ? {}
              : { degradedReason: admitted.degradedReason }),
          };
        }
        const evaluation = evaluateFreshAutoCandidates(freshInput);
        const driver =
          freshInput.providers.find(
            (provider) => provider.instanceId === admitted.selection.instanceId,
          )?.driver ?? ProviderDriverKind.make("codex");
        const allowance = evaluation.allowances.accounts.find(
          (account) => account.instanceId === admitted.selection.instanceId,
        ) ?? {
          instanceId: admitted.selection.instanceId,
          driver,
          model: admitted.selection.model,
          entitlementKey: `${driver}:${admitted.selection.instanceId}`,
          executable: true as const,
          eligibility: "eligible" as const,
          usableNow: true,
          onCredits: false,
          meterStatus: "unknown" as const,
          windows: [],
          minRemainingPercent: null,
          blockers: [],
          recovery: { kind: "ready" as const },
        };
        const candidate = evaluation.eligible.find(
          (entry) => entry.instanceId === admitted.selection.instanceId,
        ) ?? {
          instanceId: admitted.selection.instanceId,
          driver,
          model: admitted.selection.model,
          ...(admitted.selection.options === undefined
            ? {}
            : { options: admitted.selection.options }),
          selection: admitted.selection,
          allowance,
          onCredits: false,
          pendingMcpSignIns: [],
        };
        return {
          status: "selected" as const,
          selection: admitted.selection,
          candidate,
          evaluation,
          ...(admitted.degradedReason === undefined
            ? {}
            : { degradedReason: admitted.degradedReason }),
        };
      });
      return input.launchId === undefined
        ? runAdmit
        : freshAutoLaunchLocks.withLock(input.launchId, runAdmit);
    };
    const buildFreshAutoInput = Effect.fn("AccountRouting.buildFreshAutoInput")(function* (input: {
      readonly selection?: ModelSelection | undefined;
      readonly projectId: ProjectId;
      readonly scheduled?: boolean | undefined;
      readonly background?: boolean | undefined;
      readonly routingConstraints?: AutoRoutingConstraints | undefined;
      readonly capabilities?: FreshAutoCapabilityRequirements | undefined;
      readonly discoverMcpSignIns?: boolean | undefined;
      readonly funding?: "verified" | "any" | undefined;
      readonly requesterThreadId?: ThreadId | undefined;
      readonly requestWorkflowId?: string | undefined;
      readonly preservation?: CrossProviderPreservationInput | undefined;
    }) {
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const providers = yield* providerRegistry.getProviders;
      const settings = yield* serverSettings.getSettings;
      const recordedLimits = yield* readLimits(now, providers);
      const mcpSignInsNeeded = yield* readMcpSignIns(mcp, {
        settings,
        providers,
        nowMs,
        mode: input.discoverMcpSignIns === true ? "discover" : "loaded",
      });
      const creditAccess = yield* readCreditAccess(settings, providers, input.requesterThreadId);
      freshAutoLedger.pruneStaleAdmitted(nowMs);
      freshAutoLedger.reconcileUsageReadings(providers);
      return {
        ...(input.selection === undefined ? {} : { selection: input.selection }),
        projectId: input.projectId,
        settings,
        providers,
        recordedLimits,
        mcpSignInsNeeded,
        nowMs,
        creditAccess,
        ...(input.scheduled === undefined ? {} : { scheduled: input.scheduled }),
        ...(input.background === undefined ? {} : { background: input.background }),
        ...(input.routingConstraints === undefined
          ? {}
          : { routingConstraints: input.routingConstraints }),
        ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
        ...(input.funding === undefined ? {} : { funding: input.funding }),
        ...(() => {
          const activeWorkflows =
            input.preservation?.activeWorkflows ?? crossProviderLedger.activeWorkflows();
          const requestWorkflowId =
            input.requestWorkflowId ?? input.preservation?.requestWorkflowId;
          if (
            input.preservation === undefined &&
            activeWorkflows.length === 0 &&
            requestWorkflowId === undefined
          ) {
            return {};
          }
          return {
            preservation: {
              ...input.preservation,
              activeWorkflows,
              ...(requestWorkflowId === undefined ? {} : { requestWorkflowId }),
            } satisfies CrossProviderPreservationInput,
          };
        })(),
      };
    });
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
            refusals.every((refusal) => refusal.appCap === undefined)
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
          const scheduledInput = { ...input, background: true, scheduled: true };
          const read = yield* readUsageBlock(scheduledInput);
          if (read.block === null) return null;
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const probeable = read.block.accounts.filter((instanceId) => {
            const usage = read.providers.find(
              (provider) => provider.instanceId === instanceId,
            )?.usageLimits;
            return usage !== undefined && usage.unavailable?.reason !== "unsupported";
          });
          const due = yield* Ref.modify(probedAt, (probed) => {
            const accounts = probeable.filter(
              (instanceId) =>
                nowMs - (probed.get(instanceId) ?? -Infinity) >= USAGE_PROBE_INTERVAL_MS,
            );
            if (accounts.length === 0) return [accounts, probed] as const;
            const next = new Map(probed);
            for (const instanceId of accounts) next.set(instanceId, nowMs);
            return [accounts, next] as const;
          });
          const found = yield* Effect.forEach(
            due,
            (instanceId) =>
              probeAccount(
                instanceId,
                Math.max(
                  -Infinity,
                  ...(read.recordedLimits.get(instanceId) ?? []).map((refusal) =>
                    Date.parse(refusal.refusedAt),
                  ),
                ),
                usageHasRoom,
              ),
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
      accountsWithRoom: Effect.fn("AccountRouting.accountsWithRoom")(
        function* (input) {
          const now = yield* DateTime.now;
          const providers = yield* providerRegistry.getProviders;
          const settings = yield* serverSettings.getSettings;
          const cwd = input.cwd;
          const checkFunding = providerRegistry.fundingForWorkspace;
          const workspaceFunding = new Map<
            ProviderInstanceId,
            NonNullable<ServerProvider["auth"]["funding"]>
          >();
          if (input.funding === "verified" && cwd && checkFunding) {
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
          return accountsWithRoom({
            ...input,
            workspaceFunding,
            settings,
            providers,
            recordedLimits: yield* readLimits(now, providers),
            mcpSignInsNeeded,
            nowMs: DateTime.toEpochMillis(now),
            creditAccess: yield* readCreditAccess(settings, providers, input.requesterThreadId),
          }).map((account) => ({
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
        let providers = yield* providerRegistry.getProviders;
        let provider = providers.find((entry) => entry.instanceId === instanceId);
        if (provider === undefined) return yield* new UnknownAccountError({ instanceId });
        if (isPayPerUseAccount(provider)) {
          if (Option.isNone(apiRecovery))
            return yield* new ApiCreditRecovery.ApiCreditRecoveryError({
              instanceId,
              detail: "API credit checks are unavailable on this server.",
            });
          yield* apiRecovery.value.check(instanceId);
          providers = yield* providerRegistry.getProviders;
          provider = providers.find((entry) => entry.instanceId === instanceId);
          if (provider === undefined) return yield* new UnknownAccountError({ instanceId });
        }
        yield* projections.liftUsageLimitHolds(instanceId, yield* DateTime.now).pipe(Effect.orDie);
        // Judged from the same reads as every launch, so the report cannot promise what they refuse.
        const now = yield* DateTime.now;
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        return accountAdmission(provider, {
          settings,
          recordedLimits: yield* readLimits(now, providers),
          nowMs: DateTime.toEpochMillis(now),
          creditAccess: yield* readCreditAccess(settings, providers, request?.requesterThreadId),
        });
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
          const providers = yield* providerRegistry.getProviders;
          const settings = yield* serverSettings.getSettings;
          return threadLimitStand({
            selection: shell.modelSelection,
            projectId: shell.projectId,
            settings,
            providers,
            recordedLimits: yield* readLimits(now, providers),
            nowMs: DateTime.toEpochMillis(now),
            creditAccess: yield* readCreditAccess(settings, providers, threadId),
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
          if (input.selection.quotaAwareAuto === true) {
            const freshInput = yield* buildFreshAutoInput({
              selection: input.selection,
              projectId: input.projectId,
              background: input.background,
              routingConstraints: input.routingConstraints,
              requesterThreadId: input.requesterThreadId,
            });
            return freshAutoLaunchLimit(freshInput);
          }
          const now = yield* DateTime.now;
          const providers = yield* providerRegistry.getProviders;
          const limited = yield* readLimits(now, providers);
          const settings = yield* serverSettings.getSettings;
          // A new thread's first turn routes like this, so Auto is judged where it would start.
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
          const selection = routed === input.selection ? primaryLaunch(context).selection : routed;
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
          const hasExclusions =
            input.excludedInstanceIds !== undefined && input.excludedInstanceIds.length > 0;
          if (input.selection.quotaAwareAuto === true) {
            const picked = yield* admitFreshAuto({
              selection: input.selection,
              projectId: input.projectId,
              scheduled: input.scheduled,
              background: input.background,
              routingConstraints: input.routingConstraints,
              ...(hasExclusions
                ? { capabilities: { excludedInstanceIds: new Set(input.excludedInstanceIds) } }
                : {}),
              discoverMcpSignIns: input.discoverMcpSignIns,
              requesterThreadId: input.requesterThreadId,
              ...(input.launchId === undefined ? {} : { launchId: input.launchId }),
            });
            if (picked.status === "no_eligible") return stay;
            return {
              selection: picked.selection,
              failover: null,
              ...(picked.degradedReason === undefined
                ? {}
                : { degradedReason: picked.degradedReason }),
            };
          }
          const settings = yield* serverSettings.getSettings;
          const now = yield* DateTime.now;
          const providers = yield* providerRegistry.getProviders;
          const auto = input.selection.autoAccount === true;
          const named = auto
            ? resolveAutoModelSelection({
                selection: input.selection,
                settings,
                accounts: providers,
                projectId: input.projectId,
                started: false,
                background: isBackgroundContext(input),
              })
            : input.selection;
          const driver = providers.find(
            (provider) => provider.instanceId === named.instanceId,
          )?.driver;
          if (driver === undefined) return stay;
          const billingPriority = providers.some(
            (provider) => provider.driver === driver && isPayPerUseAccount(provider),
          );
          const backgroundDisallowed =
            isBackgroundContext(input) &&
            !isProviderInstanceBackgroundAllowed(settings, named.instanceId);
          const hasAutoConstraints =
            auto &&
            input.routingConstraints !== undefined &&
            (excludedVendorFamilies(input.routingConstraints).size > 0 ||
              input.routingConstraints.capabilityTier !== undefined ||
              input.routingConstraints.minTier !== undefined);
          if (
            !hasExclusions &&
            !settings.failoverLimitedThreads &&
            !backgroundDisallowed &&
            !billingPriority &&
            !hasAutoConstraints
          ) {
            return stay;
          }
          const context = {
            ...input,
            settings,
            providers,
            recordedLimits: yield* readLimits(now, providers),
            nowMs: DateTime.toEpochMillis(now),
            creditAccess: yield* readCreditAccess(settings, providers, input.requesterThreadId),
          };
          if (input.discoverMcpSignIns === false) {
            const mcpSignInsNeeded = yield* readMcpSignIns(mcp, { ...context, mode: "loaded" });
            return failoverLimitedLaunch({ ...context, mcpSignInsNeeded });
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
          return auto &&
            !crossProvider &&
            input.routingConstraints === undefined &&
            !backgroundDisallowed
            ? stay
            : failoverLimitedLaunch({ ...context, mcpSignInsNeeded });
        },
        // Without routing the launch still runs on its own account.
        (effect, input) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.launch-failed", { cause }).pipe(
                Effect.as({ selection: input.selection, failover: null } satisfies LaunchRoute),
              ),
            ),
          ),
      ),
      routeWithDetails: Effect.fn("AccountRouting.routeWithDetails")(
        function* (input) {
          if (input.selection.quotaAwareAuto === true) {
            return { selection: input.selection, move: null };
          }
          const now = yield* DateTime.now;
          const providers = yield* providerRegistry.getProviders;
          const settings = yield* serverSettings.getSettings;
          // A message dispatch must not wait on or start a provider, so only what is loaded counts.
          return routeAutoAccountWithDetails({
            ...input,
            settings,
            providers,
            recordedLimits: yield* readLimits(now, providers),
            mcpSignInsNeeded: yield* readMcpSignIns(mcp, {
              settings,
              providers,
              nowMs: DateTime.toEpochMillis(now),
              mode: "loaded",
            }),
            nowMs: DateTime.toEpochMillis(now),
            creditAccess: yield* readCreditAccess(settings, providers, input.requesterThreadId),
          });
        },
        // Routing only improves where a turn starts; the selected account still runs without it.
        (effect, input) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.failed", { cause }).pipe(
                Effect.as({ selection: input.selection, move: null } satisfies AutoRouteResult),
              ),
            ),
          ),
      ),
      route: Effect.fn("AccountRouting.route")(
        function* (input) {
          if (input.selection.quotaAwareAuto === true) {
            return { selection: input.selection, move: null };
          }
          const now = yield* DateTime.now;
          const providers = yield* providerRegistry.getProviders;
          const settings = yield* serverSettings.getSettings;
          // A message dispatch must not wait on or start a provider, so only what is loaded counts.
          return autoRoute({
            ...input,
            settings,
            providers,
            recordedLimits: yield* readLimits(now, providers),
            mcpSignInsNeeded: yield* readMcpSignIns(mcp, {
              settings,
              providers,
              nowMs: DateTime.toEpochMillis(now),
              mode: "loaded",
            }),
            nowMs: DateTime.toEpochMillis(now),
            creditAccess: yield* readCreditAccess(settings, providers, input.requesterThreadId),
          });
        },
        // Routing only improves where a turn starts; the selected account still runs without it.
        (effect, input) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.failed", { cause }).pipe(
                Effect.as({ selection: input.selection, move: null }),
              ),
            ),
          ),
      ),
      usableAllowances: Effect.fn("AccountRouting.usableAllowances")(
        function* (input) {
          const now = yield* DateTime.now;
          const providers = yield* providerRegistry.getProviders;
          const settings = yield* serverSettings.getSettings;
          return evaluateUsableAllowances({
            providers,
            settings,
            projectId: input.projectId,
            modelForProvider: input.modelForProvider,
            recordedLimits: yield* readLimits(now, providers),
            nowMs: DateTime.toEpochMillis(now),
            creditAccess: yield* readCreditAccess(settings, providers, input.requesterThreadId),
            ...(input.observations === undefined ? {} : { observations: input.observations }),
            ...(input.workspaceFunding === undefined
              ? {}
              : { workspaceFunding: input.workspaceFunding }),
            ...(input.background === undefined ? {} : { background: input.background }),
            ...(input.scheduled === undefined ? {} : { scheduled: input.scheduled }),
            ...(input.funding === undefined ? {} : { funding: input.funding }),
          });
        },
        (effect) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                yield* Effect.logWarning(
                  "orchestration-v2.account-routing.usable-allowances-failed",
                  { cause },
                );
                const now = yield* DateTime.now;
                return {
                  nowMs: DateTime.toEpochMillis(now),
                  accounts: [],
                  usableAccounts: [],
                  distinctEntitlements: [],
                  byDriver: new Map(),
                  overall: {
                    usableNow: false,
                    usableAccountIds: [],
                    earliestReported: null,
                    earliestEstimated: null,
                    unknownRecoveryAccountIds: [],
                    earliestKnown: null,
                  },
                } satisfies UsableAllowancesResult;
              }),
            ),
          ),
      ),
      selectFreshAuto: Effect.fn("AccountRouting.selectFreshAuto")(
        function* (input) {
          return yield* admitFreshAuto(input);
        },
        (effect) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                yield* Effect.logWarning(
                  "orchestration-v2.account-routing.select-fresh-auto-failed",
                  { cause },
                );
                const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
                const emptyAllowances: UsableAllowancesResult = {
                  nowMs,
                  accounts: [],
                  usableAccounts: [],
                  distinctEntitlements: [],
                  byDriver: new Map(),
                  overall: {
                    usableNow: false,
                    usableAccountIds: [],
                    earliestReported: null,
                    earliestEstimated: null,
                    unknownRecoveryAccountIds: [],
                    earliestKnown: null,
                  },
                };
                return {
                  status: "no_eligible",
                  evaluation: {
                    eligible: [],
                    ineligible: [],
                    allowances: emptyAllowances,
                    recovery: null,
                  },
                  recovery: null,
                } satisfies FreshAutoSelectionResult;
              }),
            ),
          ),
      ),
      attachAutoLaunchRun: Effect.fn("AccountRouting.attachAutoLaunchRun")(function* (input) {
        const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
        freshAutoLedger.attachRun({ ...input, nowMs });
      }),
      reconcileAutoLaunch: Effect.fn("AccountRouting.reconcileAutoLaunch")(function* (input) {
        const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
        freshAutoLedger.reconcile({ ...input, nowMs });
      }),
      reconcileAutoRestart: Effect.fn("AccountRouting.reconcileAutoRestart")(
        function* (activeRuns) {
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          freshAutoLedger.reconcileRestart(activeRuns, nowMs);
        },
      ),
      declareCrossProviderWorkflow: Effect.fn("AccountRouting.declareCrossProviderWorkflow")(
        function* (input) {
          const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
          return crossProviderLedger.declare({ ...input, nowMs });
        },
      ),
      updateCrossProviderWorkflowStage: Effect.fn(
        "AccountRouting.updateCrossProviderWorkflowStage",
      )(function* (input) {
        const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
        return crossProviderLedger.updateStage({ ...input, nowMs });
      }),
      attachCrossProviderWorkflowChild: Effect.fn(
        "AccountRouting.attachCrossProviderWorkflowChild",
      )(function* (input) {
        const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
        return crossProviderLedger.attachChildRun(input.workflowId, input.runId, nowMs);
      }),
      recordCrossProviderWaitTimeout: Effect.fn("AccountRouting.recordCrossProviderWaitTimeout")(
        function* (input) {
          const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
          return crossProviderLedger.recordWaitTimeout(input.workflowId, input.childRunId, nowMs);
        },
      ),
      reconcileCrossProviderChildRun: Effect.fn("AccountRouting.reconcileCrossProviderChildRun")(
        function* (input) {
          const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
          return crossProviderLedger.reconcileChildRun({ ...input, nowMs });
        },
      ),
      releaseCrossProviderWorkflow: Effect.fn("AccountRouting.releaseCrossProviderWorkflow")(
        function* (input) {
          const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
          return crossProviderLedger.release(input.workflowId, input.outcome, nowMs);
        },
      ),
      reconcileCrossProviderRestart: Effect.fn("AccountRouting.reconcileCrossProviderRestart")(
        function* (input) {
          const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
          crossProviderLedger.reconcileRestart({ ...input, nowMs });
        },
      ),
      getCrossProviderWorkflowSnapshot: Effect.fn(
        "AccountRouting.getCrossProviderWorkflowSnapshot",
      )(function* () {
        return crossProviderLedger.snapshot();
      }),
      checkFreshAutoEligibility: Effect.fn("AccountRouting.checkFreshAutoEligibility")(
        function* (input) {
          const freshInput = yield* buildFreshAutoInput({
            ...input,
            discoverMcpSignIns: false,
          });
          return evaluateFreshAutoCandidates(freshInput);
        },
        (effect) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                yield* Effect.logWarning(
                  "orchestration-v2.account-routing.check-fresh-auto-failed",
                  { cause },
                );
                const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
                const emptyAllowances: UsableAllowancesResult = {
                  nowMs,
                  accounts: [],
                  usableAccounts: [],
                  distinctEntitlements: [],
                  byDriver: new Map(),
                  overall: {
                    usableNow: false,
                    usableAccountIds: [],
                    earliestReported: null,
                    earliestEstimated: null,
                    unknownRecoveryAccountIds: [],
                    earliestKnown: null,
                  },
                };
                return {
                  eligible: [],
                  ineligible: [],
                  allowances: emptyAllowances,
                  recovery: null,
                } satisfies FreshAutoEvaluation;
              }),
            ),
          ),
      ),
    };
  }),
);
