import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { getProviderOptionDescriptors } from "@t3tools/shared/model";
import {
  canAccountRun,
  firstByRank,
  orderProviderInstancesForFailover,
  quotaAwareAutoProfiles,
} from "@t3tools/shared/serverSettings";

import {
  type AutoRoutingConstraints,
  type AutoRoutingDegradationReason,
  filterEligibleAutoProviders,
} from "./AutoComplexityRouting.ts";
import {
  type AccountAllowanceSnapshot,
  type CredibleRecoveryOpportunity,
  type UsableAllowancesResult,
  evaluateUsableAllowances,
} from "./AutoQuotaAllowance.ts";
import {
  computeCrossProviderPreservation,
  type CrossProviderPreservationDecision,
  type CrossProviderPreservationInput,
} from "./CrossProviderReservation.ts";
import type * as PrepaidCreditSpend from "./PrepaidCreditSpend.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

export interface FreshAutoCapabilityRequirements {
  /** Restrict candidates to providers supporting this runtime mode (when declared). */
  readonly requiredRuntimeMode?: RuntimeMode | undefined;
  /** Restrict candidates to drivers supporting restricted review isolation, etc. */
  readonly requiredDrivers?: ReadonlySet<string> | undefined;
  /** Exclude specific drivers (e.g. when a caller requests an independent provider). */
  readonly excludedDrivers?: ReadonlySet<string> | undefined;
  /** Exclude specific provider instances (e.g. already rejected pre-send). */
  readonly excludedInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  /** Require orchestration/MCP tools capability on the selected instance. */
  readonly requireOrchestrationTools?: boolean | undefined;
  /** Set of instances supporting orchestration tools (from runtime registry). */
  readonly orchestrationCapableInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  /** Options-only target overrides that the selected model must support and preserve. */
  readonly requiredOptions?: ReadonlyArray<ProviderOptionSelection> | undefined;
}

export interface FreshAutoSelectionInput {
  readonly selection?: ModelSelection | undefined;
  readonly projectId: ProjectId;
  readonly settings: Pick<
    ServerSettings,
    | "providerInstances"
    | "projectSettingsOverrides"
    | "providerInstanceFailoverOrder"
    | "autoModeModels"
  >;
  /** Actual destination server provider registry (enumerated without any driver whitelist). */
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly recordedLimits: ReadonlyMap<
    ProviderInstanceId,
    ReadonlyArray<ProjectionStore.RecordedUsageLimit>
  >;
  readonly mcpSignInsNeeded: ReadonlyMap<ProviderInstanceId, ReadonlyArray<string>>;
  readonly nowMs: number;
  readonly creditAccess?: PrepaidCreditSpend.CreditAccess | undefined;
  readonly workspaceFunding?:
    | ReadonlyMap<ProviderInstanceId, NonNullable<ServerProvider["auth"]["funding"]>>
    | undefined;
  readonly scheduled?: boolean | undefined;
  readonly background?: boolean | undefined;
  readonly routingConstraints?: AutoRoutingConstraints | undefined;
  readonly capabilities?: FreshAutoCapabilityRequirements | undefined;
  /** Funding policy for automatic selection. Defaults to "verified" (fail-closed on metered/unknown). */
  readonly funding?: "verified" | "any" | undefined;
  readonly preservation?: CrossProviderPreservationInput | undefined;
}

export type FreshAutoIneligibleReason =
  | "account_unavailable"
  | "missing_runtime_mode"
  | "missing_required_driver"
  | "excluded_driver"
  | "excluded_instance"
  | "missing_orchestration_tools"
  | "options_unsupported"
  | "no_model"
  | "usage_limited"
  | "metered"
  | "funding_unverified";

export interface FreshAutoEligibleCandidate {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly options?: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly selection: ModelSelection;
  readonly allowance: AccountAllowanceSnapshot;
  readonly onCredits: boolean;
  readonly pendingMcpSignIns: ReadonlyArray<string>;
}

export interface FreshAutoIneligibleCandidate {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly reason: FreshAutoIneligibleReason;
}

export interface FreshAutoEvaluation {
  readonly eligible: ReadonlyArray<FreshAutoEligibleCandidate>;
  readonly ineligible: ReadonlyArray<FreshAutoIneligibleCandidate>;
  readonly allowances: UsableAllowancesResult;
  readonly recovery: CredibleRecoveryOpportunity | null;
  readonly degradedReason?: AutoRoutingDegradationReason | undefined;
}

export interface FreshAutoRotationState {
  readonly providerStarts: Map<ProviderDriverKind, number>;
  readonly accountStarts: Map<ProviderInstanceId, number>;
  lastDriver: ProviderDriverKind | null;
}

export function createFreshAutoRotationState(): FreshAutoRotationState {
  return {
    providerStarts: new Map(),
    accountStarts: new Map(),
    lastDriver: null,
  };
}

export type FreshAutoSelectionResult =
  | {
      readonly status: "selected";
      readonly selection: ModelSelection;
      readonly candidate: FreshAutoEligibleCandidate;
      readonly evaluation: FreshAutoEvaluation;
      readonly degradedReason?: AutoRoutingDegradationReason | undefined;
      readonly preservation?:
        | CrossProviderPreservationDecision<FreshAutoEligibleCandidate>
        | undefined;
    }
  | {
      readonly status: "no_eligible";
      readonly evaluation: FreshAutoEvaluation;
      readonly recovery: CredibleRecoveryOpportunity | null;
    };

export interface FreshAutoLaunchLimit {
  readonly instanceId: ProviderInstanceId;
  readonly limitedUntil: string | null;
}

export interface FreshAutoUsageBlock {
  readonly driver: ProviderDriverKind;
  readonly until: string | null;
  readonly accounts: ReadonlyArray<ProviderInstanceId>;
}

function modelSupportsOptions(
  model: ServerProvider["models"][number],
  requiredOptions: ReadonlyArray<ProviderOptionSelection>,
): boolean {
  if (requiredOptions.length === 0) return true;
  if (model.capabilities == null) return false;
  const descriptors = getProviderOptionDescriptors({ caps: model.capabilities });
  for (const required of requiredOptions) {
    const descriptor = descriptors.find((candidate) => candidate.id === required.id);
    if (descriptor === undefined) return false;
    if (descriptor.type === "select") {
      if (
        typeof required.value !== "string" ||
        !descriptor.options.some((choice) => choice.id === required.value)
      ) {
        return false;
      }
    } else if (descriptor.type === "boolean") {
      if (typeof required.value !== "boolean") return false;
    } else {
      return false;
    }
  }
  return true;
}

function mergeRequiredOptions(
  base: ReadonlyArray<ProviderOptionSelection> | undefined,
  required: ReadonlyArray<ProviderOptionSelection>,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (required.length === 0) return base;
  const byId = new Map<string, ProviderOptionSelection>();
  for (const entry of base ?? []) {
    byId.set(entry.id, entry);
  }
  for (const entry of required) {
    byId.set(entry.id, entry);
  }
  const merged = [...byId.values()];
  return merged.length > 0 ? merged : undefined;
}

function resolveRequiredOptions(
  input: FreshAutoSelectionInput,
): ReadonlyArray<ProviderOptionSelection> {
  if (input.capabilities?.requiredOptions && input.capabilities.requiredOptions.length > 0) {
    return input.capabilities.requiredOptions;
  }
  if (
    input.selection?.quotaAwareAuto === true &&
    input.selection.options &&
    input.selection.options.length > 0
  ) {
    return input.selection.options;
  }
  return [];
}

function fallbackSelectableModel(
  provider: ServerProvider,
  acceptsModel: (slug: string) => boolean,
): ModelSelection | null {
  const selectable = provider.models.filter((model) => acceptsModel(model.slug));
  const picked =
    selectable.find((model) => !model.isCustom && model.isDefault === true) ??
    selectable.find((model) => !model.isCustom) ??
    selectable.find((model) => model.isDefault === true) ??
    selectable[0];
  return picked === undefined ? null : { instanceId: provider.instanceId, model: picked.slug };
}

function resolveProviderCandidateSelection(
  provider: ServerProvider,
  requiredOptions: ReadonlyArray<ProviderOptionSelection>,
): ModelSelection | null {
  const acceptsModel = (slug: string) => {
    const model = provider.models.find((entry) => entry.slug === slug);
    if (model === undefined) return false;
    return modelSupportsOptions(model, requiredOptions);
  };
  const nativeOrFallback =
    firstByRank([quotaAwareAutoProfiles(provider, acceptsModel)]) ??
    fallbackSelectableModel(provider, acceptsModel);
  if (nativeOrFallback === null) return null;
  const options = mergeRequiredOptions(nativeOrFallback.options, requiredOptions);
  return {
    instanceId: provider.instanceId,
    model: nativeOrFallback.model,
    ...(options === undefined || options.length === 0 ? {} : { options }),
    autoAccount: true,
  };
}

/**
 * Single destination-server evaluation boundary for fresh Auto launches.
 * Both start eligibility and dispatch consume this exact evaluation so they always agree.
 * Enumerates all project-enabled instances from the actual destination registry without any
 * driver whitelist, and ignores the started-thread failover setting.
 */
export function evaluateFreshAutoCandidates(input: FreshAutoSelectionInput): FreshAutoEvaluation {
  const background = input.background === true || input.scheduled === true;
  const requiredOptions = resolveRequiredOptions(input);
  const orderedProviders = orderProviderInstancesForFailover(
    input.settings.providerInstanceFailoverOrder,
    input.providers,
  );

  const ineligible: Array<FreshAutoIneligibleCandidate> = [];
  const capabilityMatched: Array<{
    readonly provider: ServerProvider;
    readonly selection: ModelSelection;
  }> = [];

  for (const provider of orderedProviders) {
    if (!canAccountRun(provider, input.settings, input.projectId, { background })) {
      ineligible.push({
        instanceId: provider.instanceId,
        driver: provider.driver,
        reason: "account_unavailable",
      });
      continue;
    }
    const caps = input.capabilities;
    if (caps?.requiredDrivers !== undefined && !caps.requiredDrivers.has(provider.driver)) {
      ineligible.push({
        instanceId: provider.instanceId,
        driver: provider.driver,
        reason: "missing_required_driver",
      });
      continue;
    }
    if (caps?.excludedDrivers !== undefined && caps.excludedDrivers.has(provider.driver)) {
      ineligible.push({
        instanceId: provider.instanceId,
        driver: provider.driver,
        reason: "excluded_driver",
      });
      continue;
    }
    if (
      caps?.excludedInstanceIds !== undefined &&
      caps.excludedInstanceIds.has(provider.instanceId)
    ) {
      ineligible.push({
        instanceId: provider.instanceId,
        driver: provider.driver,
        reason: "excluded_instance",
      });
      continue;
    }
    if (
      caps?.requiredRuntimeMode !== undefined &&
      provider.supportedRuntimeModes !== undefined &&
      !provider.supportedRuntimeModes.includes(caps.requiredRuntimeMode)
    ) {
      ineligible.push({
        instanceId: provider.instanceId,
        driver: provider.driver,
        reason: "missing_runtime_mode",
      });
      continue;
    }
    if (
      caps?.requireOrchestrationTools === true &&
      caps.orchestrationCapableInstanceIds !== undefined &&
      !caps.orchestrationCapableInstanceIds.has(provider.instanceId)
    ) {
      ineligible.push({
        instanceId: provider.instanceId,
        driver: provider.driver,
        reason: "missing_orchestration_tools",
      });
      continue;
    }

    const candidateSelection = resolveProviderCandidateSelection(provider, requiredOptions);
    if (candidateSelection === null) {
      ineligible.push({
        instanceId: provider.instanceId,
        driver: provider.driver,
        reason:
          requiredOptions.length > 0 && provider.models.length > 0
            ? "options_unsupported"
            : "no_model",
      });
      continue;
    }

    capabilityMatched.push({ provider, selection: candidateSelection });
  }

  const selectionByInstance = new Map(
    capabilityMatched.map((entry) => [entry.provider.instanceId, entry.selection] as const),
  );

  const allowances = evaluateUsableAllowances({
    providers: capabilityMatched.map((entry) => entry.provider),
    settings: input.settings,
    projectId: input.projectId,
    recordedLimits: input.recordedLimits,
    nowMs: input.nowMs,
    ...(input.creditAccess === undefined ? {} : { creditAccess: input.creditAccess }),
    ...(input.workspaceFunding === undefined ? {} : { workspaceFunding: input.workspaceFunding }),
    background,
    scheduled: input.scheduled,
    funding: input.funding ?? "verified",
    modelForProvider: (provider) => selectionByInstance.get(provider.instanceId)?.model ?? null,
  });

  const rawEligible: Array<FreshAutoEligibleCandidate> = [];
  for (const snapshot of allowances.accounts) {
    const selection = selectionByInstance.get(snapshot.instanceId);
    if (selection === undefined) continue;
    if (!snapshot.usableNow) {
      ineligible.push({
        instanceId: snapshot.instanceId,
        driver: snapshot.driver,
        reason:
          snapshot.eligibility === "metered"
            ? "metered"
            : snapshot.eligibility === "funding_unverified"
              ? "funding_unverified"
              : snapshot.eligibility === "usage_limited"
                ? "usage_limited"
                : "account_unavailable",
      });
      continue;
    }
    rawEligible.push({
      instanceId: snapshot.instanceId,
      driver: snapshot.driver,
      model: selection.model,
      ...(selection.options === undefined ? {} : { options: selection.options }),
      selection,
      allowance: snapshot,
      onCredits: snapshot.onCredits,
      pendingMcpSignIns: input.mcpSignInsNeeded.get(snapshot.instanceId) ?? [],
    });
  }

  const filtered = filterEligibleAutoProviders(
    rawEligible.map((candidate) => ({
      ...candidate,
      hasQuota: true,
    })),
    input.routingConstraints,
  );

  const eligible: ReadonlyArray<FreshAutoEligibleCandidate> = filtered.providers.map(
    ({ hasQuota: _hasQuota, ...candidate }) => candidate,
  );

  return {
    eligible,
    ineligible,
    allowances,
    recovery: allowances.overall.earliestKnown,
    ...(filtered.degradedReason === undefined ? {} : { degradedReason: filtered.degradedReason }),
  };
}

/**
 * Selects one candidate from the destination-server fresh Auto evaluation.
 * Uses provider-first rotation across equally eligible candidates so N jobs across P providers
 * distribute evenly by provider even when one provider has many accounts.
 */
export function selectFreshAutoCandidate(
  input: FreshAutoSelectionInput,
  rotation: FreshAutoRotationState = createFreshAutoRotationState(),
  options?: { readonly recordSelection?: boolean | undefined },
): FreshAutoSelectionResult {
  const evaluation = evaluateFreshAutoCandidates(input);
  if (evaluation.eligible.length === 0) {
    return {
      status: "no_eligible",
      evaluation,
      recovery: evaluation.recovery,
    };
  }

  // Prefer plan/included capacity over prepaid extra spend, then clean MCP sign-in state.
  const planTier = evaluation.eligible.filter((candidate) => !candidate.onCredits);
  const fundingTier = planTier.length > 0 ? planTier : evaluation.eligible;
  const signedInTier = fundingTier.filter((candidate) => candidate.pendingMcpSignIns.length === 0);
  const topTier = signedInTier.length > 0 ? signedInTier : fundingTier;
  const preservation =
    input.preservation === undefined
      ? undefined
      : computeCrossProviderPreservation(topTier, input.preservation);
  const selectionTier = preservation === undefined ? topTier : preservation.preferred;

  // Group selection-tier candidates by provider (driver) preserving registry/failover discovery order.
  const byDriver = new Map<ProviderDriverKind, Array<FreshAutoEligibleCandidate>>();
  for (const candidate of selectionTier) {
    const bucket = byDriver.get(candidate.driver);
    if (bucket === undefined) {
      byDriver.set(candidate.driver, [candidate]);
    } else {
      bucket.push(candidate);
    }
  }
  const drivers = [...byDriver.keys()];

  // Provider-first rotation: choose the driver with the fewest fresh starts, breaking ties
  // round-robin after the last selected driver.
  const lastIndex = rotation.lastDriver === null ? -1 : drivers.indexOf(rotation.lastDriver);
  const rotatedDrivers =
    lastIndex >= 0
      ? [...drivers.slice(lastIndex + 1), ...drivers.slice(0, lastIndex + 1)]
      : drivers;

  let chosenDriver = rotatedDrivers[0]!;
  let minDriverStarts = rotation.providerStarts.get(chosenDriver) ?? 0;
  for (const driver of rotatedDrivers.slice(1)) {
    const count = rotation.providerStarts.get(driver) ?? 0;
    if (count < minDriverStarts) {
      chosenDriver = driver;
      minDriverStarts = count;
    }
  }

  // Within the chosen provider, pick the account with the fewest fresh starts.
  const accounts = byDriver.get(chosenDriver)!;
  let chosen = accounts[0]!;
  let minAccountStarts = rotation.accountStarts.get(chosen.instanceId) ?? 0;
  for (const candidate of accounts.slice(1)) {
    const count = rotation.accountStarts.get(candidate.instanceId) ?? 0;
    if (count < minAccountStarts) {
      chosen = candidate;
      minAccountStarts = count;
    }
  }

  if (options?.recordSelection !== false) {
    rotation.providerStarts.set(chosenDriver, minDriverStarts + 1);
    rotation.accountStarts.set(chosen.instanceId, minAccountStarts + 1);
    rotation.lastDriver = chosenDriver;
  }

  return {
    status: "selected",
    selection: chosen.selection,
    candidate: chosen,
    evaluation,
    ...(evaluation.degradedReason === undefined
      ? {}
      : { degradedReason: evaluation.degradedReason }),
    ...(preservation === undefined ? {} : { preservation }),
  };
}

/**
 * Start-eligibility check returning a LaunchLimit when no fresh Auto candidate can run,
 * or null when at least one candidate is eligible. Shares evaluateFreshAutoCandidates with dispatch.
 */
export function freshAutoLaunchLimit(input: FreshAutoSelectionInput): FreshAutoLaunchLimit | null {
  const evaluation = evaluateFreshAutoCandidates(input);
  if (evaluation.eligible.length > 0) return null;
  if (evaluation.recovery !== null) {
    return {
      instanceId: evaluation.recovery.instanceId,
      limitedUntil: evaluation.recovery.resetsAt,
    };
  }
  const limited =
    evaluation.ineligible.find((entry) => entry.reason === "usage_limited") ??
    evaluation.ineligible[0];
  if (limited === undefined) {
    return input.selection === undefined
      ? null
      : { instanceId: input.selection.instanceId, limitedUntil: null };
  }
  return {
    instanceId: limited.instanceId,
    limitedUntil: null,
  };
}

/**
 * Scheduled-run start-eligibility block sharing evaluateFreshAutoCandidates with dispatch.
 */
export function freshAutoUsageBlock(input: FreshAutoSelectionInput): FreshAutoUsageBlock | null {
  const evaluation = evaluateFreshAutoCandidates(input);
  if (evaluation.eligible.length > 0) return null;
  if (evaluation.recovery !== null) {
    const driver = evaluation.recovery.driver;
    const accounts = evaluation.allowances.accounts
      .filter((account) => account.driver === driver)
      .map((account) => account.instanceId);
    return {
      driver,
      until: evaluation.recovery.resetsAt,
      accounts: accounts.length > 0 ? accounts : [evaluation.recovery.instanceId],
    };
  }
  const firstLimited =
    evaluation.ineligible.find((entry) => entry.reason === "usage_limited") ??
    evaluation.ineligible[0];
  if (firstLimited === undefined) return null;
  const accounts = evaluation.ineligible
    .filter((entry) => entry.driver === firstLimited.driver)
    .map((entry) => entry.instanceId);
  return {
    driver: firstLimited.driver,
    until: null,
    accounts,
  };
}
