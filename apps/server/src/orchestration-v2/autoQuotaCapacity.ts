import type { ProjectId, RunAttemptId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { usageLoginAccountKey } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  applyUsageLimitsUpdate,
  fullReadAt,
  resolveUsageLimitsAfterProbe,
  usageAccountKey,
  usageWindowCapacity,
} from "@t3tools/provider-core/server/usageLimits";
import * as Schema from "effect/Schema";
import {
  expiringPlanReset,
  apiCreditExpiresAt,
  hasUnreadWeek,
  refusalScopeCoversModel,
  remainingUsagePercent,
  shouldUseClaudeApiCredits,
  softDrainingUsageWindow,
  usageWindowAppliesToModel,
  usageWindowScope,
} from "@t3tools/shared/usageLimits";
import {
  automaticAccountEligibility,
  type AccountRoutingContext,
  type LimitRefusal,
} from "./AccountRouting.ts";
import { quotaEvidenceKey, quotaRouteKey } from "./AutoQuotaShadow.ts";

export type AutoQuotaRecovery =
  | { readonly kind: "ready" }
  | { readonly kind: "unknown" }
  | { readonly kind: "measured" | "estimated"; readonly atMs: number; readonly waitMs: number };

export interface AutoQuotaRoute {
  readonly selection: ModelSelection;
  readonly onCredits: boolean;
  /** When this week's unused plan allowance is lost, however far away. */
  readonly planResetMs?: number;
  /** The week reset after the last reading, and only a turn can read the new one. */
  readonly unreadWeek?: true;
  readonly softDraining?: boolean;
  readonly recovery: AutoQuotaRecovery;
  readonly refusal?: LimitRefusal;
  readonly inventory: "measured" | "partial" | "unknown";
  readonly windows: ReadonlyArray<
    ReturnType<typeof usageWindowCapacity> & {
      readonly scope: ReturnType<typeof usageWindowScope>;
      /** The provider observation, before discounting room for age. */
      readonly usedPercent?: number;
      readonly definitionKey: string | null;
      readonly windowDurationMins?: number | undefined;
    }
  >;
}

export interface AutoQuotaEntitlement {
  readonly driver: ServerProvider["driver"];
  /** Null groups unidentified routes without treating each as a separately measured allowance. */
  readonly key: string | null;
  readonly routes: ReadonlyArray<AutoQuotaRoute>;
}

const emailOf = (p: ServerProvider) => p.auth.email?.trim().toLowerCase();
const accountOf = (p: ServerProvider) => p.usageLimits?.accountKey;
const fingerprintOf = (p: ServerProvider) => p.usageLimits?.credentialFingerprint;
const workspaceOf = (p: ServerProvider) => p.auth.workspaceId;

const loginGeneration = Schema.decodeUnknownOption(
  Schema.Struct({ loginGeneration: Schema.Struct({ id: Schema.String, binding: Schema.String }) }),
);

export function autoQuotaAccountBinding(
  provider: ServerProvider,
  settings: AccountRoutingContext["settings"],
): string | null {
  const config = settings.providerInstances[provider.instanceId]?.config;
  const generation = loginGeneration(config);
  const fields = [
    provider.auth.profileId,
    workspaceOf(provider),
    emailOf(provider),
    accountOf(provider),
    fingerprintOf(provider),
    ...(generation._tag === "Some"
      ? [generation.value.loginGeneration.id, generation.value.loginGeneration.binding]
      : []),
  ];
  return fields.some(Boolean)
    ? usageAccountKey(JSON.stringify([provider.driver, provider.instanceId, ...fields]))!
    : null;
}

/** A workspace, a provisional credential or an instance name alone cannot identify the payer. */
export function manualQuotaBinding(
  provider: ServerProvider,
  settings: AccountRoutingContext["settings"],
  selection: ModelSelection,
  attemptId: RunAttemptId,
): string | null {
  const login = usageLoginAccountKey(provider.driver, provider.usageLimits);
  const entry = settings.providerInstances[provider.instanceId];
  if (
    !login ||
    provider.instanceId !== selection.instanceId ||
    !provider.enabled ||
    provider.status !== "ready" ||
    provider.auth.status !== "authenticated" ||
    provider.usageLimits?.unavailable ||
    (entry && (entry.enabled === false || entry.driver !== provider.driver))
  )
    return null;
  return quotaEvidenceKey(
    "route",
    JSON.stringify([
      "manual",
      attemptId,
      login,
      autoQuotaAccountBinding(provider, settings),
      quotaRouteKey(selection),
    ]),
  );
}

const entitlementFields = [
  [0, accountOf],
  [2, fingerprintOf],
  [1, emailOf],
] as const;

export function autoQuotaEntitlementKey(
  provider: ServerProvider,
  providers: readonly ServerProvider[],
): string | null {
  const peers = providers.filter(
    (peer) =>
      peer.driver === provider.driver &&
      entitlementFields.some(
        ([, field]) => field(provider) !== undefined && field(provider) === field(peer),
      ) &&
      [accountOf, workspaceOf].every(
        (field) => !field(provider) || !field(peer) || field(provider) === field(peer),
      ),
  );
  if (!workspaceOf(provider) && peers.some(workspaceOf)) return null;
  for (const [index, field] of entitlementFields) {
    if (field === emailOf && !workspaceOf(provider) && peers.length > 1) return null;
    const value = field(provider);
    if (value)
      return usageAccountKey(
        JSON.stringify([provider.driver, index, value, workspaceOf(provider) ?? null]),
      )!;
    // A shared email alone cannot identify another login's native account or credential.
    if (peers.some(field)) return null;
  }
  return null;
}

// A mirror's newer heartbeat cannot overwrite a newer observation of an individual meter.
function mergedEntitlementLimits(members: readonly ServerProvider[]) {
  const reports = members.flatMap((member) => (member.usageLimits ? [member.usageLimits] : []));
  let merged: ServerProvider["usageLimits"];
  for (const probed of reports
    .filter((report) => fullReadAt(report) !== undefined)
    .toSorted(
      (a, b) =>
        Date.parse(fullReadAt(a)!) - Date.parse(fullReadAt(b)!) ||
        Number(a.usageAllowed === false) - Number(b.usageAllowed === false),
    )) {
    merged = resolveUsageLimitsAfterProbe({ published: merged, probed });
  }
  for (const report of reports) {
    if (fullReadAt(report) !== undefined || report.unavailable?.reason === "unsupported") continue;
    for (const window of report.windows) {
      if (!window.observedAt) continue;
      merged = applyUsageLimitsUpdate({
        previous: merged,
        update: {
          windows: [window],
          ...(report.streamOnly && !report.unavailable ? { available: true as const } : {}),
        },
        checkedAt: window.observedAt,
      });
    }
    if (report.creditsObservedAt) {
      merged = applyUsageLimitsUpdate({
        previous: merged,
        update: { windows: [], credits: report.credits ?? null },
        checkedAt: report.creditsObservedAt,
      });
    }
  }
  return merged;
}

function hasCompleteInventory(provider: ServerProvider, model: string, nowMs: number): boolean {
  const limits = provider.usageLimits;
  if (!limits || limits.unavailable) return false;
  const read = fullReadAt(limits);
  if (read) {
    // A sparse tick cannot renew the original inventory after its windows have aged out.
    return limits.windows.every(
      (window) =>
        !usageWindowAppliesToModel(provider, window, model) ||
        remainingUsagePercent(limits, window, read, nowMs) !== null,
    );
  }
  const expected = provider.expectedRateWindows;
  return (
    !!expected?.length &&
    expected.every((id) =>
      limits.windows.some(
        (window) =>
          window.id === id &&
          usageWindowScope(provider.driver, window) === "account" &&
          usageWindowAppliesToModel(provider, window, null),
      ),
    ) &&
    // Only a turn renews a stream. Age alone must not make unused allowance look
    // spent, or no turn would ever return to the account.
    limits.windows.every(
      (window) =>
        window.usedPercent > 99 ||
        !usageWindowAppliesToModel(provider, window, model) ||
        (remainingUsagePercent(limits, window, window.observedAt, nowMs) ?? 0) >= 1,
    )
  );
}

function recoveryOf(
  admission: Extract<ReturnType<typeof automaticAccountEligibility>, { readonly model: string }>,
  nowMs: number,
): AutoQuotaRecovery {
  if (admission.kind === "eligible") return { kind: "ready" };
  if (admission.limitedUntilMs === null) return { kind: "unknown" };
  return {
    kind: admission.limitedUntilEstimated ? "estimated" : "measured",
    atMs: admission.limitedUntilMs,
    waitMs: Math.max(0, admission.limitedUntilMs - nowMs),
  };
}

interface AllowanceInput extends AccountRoutingContext {
  readonly projectId: ProjectId;
  readonly executableInstanceIds: ReadonlySet<ProviderInstanceId>;
}

/** The accounts this destination can run, by the allowance they share. */
function allowances(input: AllowanceInput) {
  const executable = input.providers.filter((p) => input.executableInstanceIds.has(p.instanceId));
  const groups = new Map<string, { key: string | null; members: ServerProvider[] }>();
  for (const provider of executable) {
    const key = autoQuotaEntitlementKey(provider, executable);
    const groupKey = JSON.stringify([provider.driver, key]);
    const group = groups.get(groupKey) ?? { key, members: [] };
    group.members.push(provider);
    groups.set(groupKey, group);
  }
  return [...groups.values()];
}

/** What the members on `provider`'s plan that count for `model` have seen of their allowance. */
function allowanceEvidence(
  input: AllowanceInput,
  members: ReadonlyArray<ServerProvider>,
  provider: ServerProvider,
  model: string,
  counts: (peer: ServerProvider) => boolean = () => false,
) {
  const compatible = members.filter((peer) => {
    if (peer.usageLimits?.plan !== provider.usageLimits?.plan) return false;
    if (counts(peer)) return true;
    // Hiding a model on one account stops Auto starting it there; what that account saw of the
    // allowance they share still holds for the others.
    const admission = automaticAccountEligibility(peer, { ...input, model, allowHidden: true });
    return admission.kind === "eligible" || admission.kind === "usage_limited";
  });
  return {
    limits: compatible.length > 1 ? mergedEntitlementLimits(compatible) : undefined,
    refusals: compatible.flatMap((p) => input.recordedLimits.get(p.instanceId) ?? []),
  };
}

/** The account and the refusals to judge it by once its allowance's other accounts are heard. */
const withEvidence = <Input extends AccountRoutingContext>(
  input: Input,
  provider: ServerProvider,
  evidence: ReturnType<typeof allowanceEvidence> | undefined,
) => ({
  observed: evidence?.limits ? { ...provider, usageLimits: evidence.limits } : provider,
  context: evidence?.refusals.length
    ? { ...input, recordedLimits: new Map([[provider.instanceId, evidence.refusals]]) }
    : input,
});

/** Judges an account Auto left out by the usage its route would meet if its funding were proven. */
export function fundedUsage<Input extends AllowanceInput>(input: Input) {
  const shared = allowances(input).filter(({ key, members }) => key !== null && members.length > 1);
  return (provider: ServerProvider, model: string) => {
    const group = shared.find(({ members }) => members.includes(provider));
    return withEvidence(
      input,
      provider,
      group && allowanceEvidence(input, group.members, provider, model, (p) => p === provider),
    );
  };
}

/** Concrete routes from this destination only. Multiple executable aliases still share one entitlement. */
export function autoQuotaCapacities(
  input: AllowanceInput & { readonly selections: ReadonlyArray<ModelSelection> },
): AutoQuotaEntitlement[] {
  const selectionsByInstance = Map.groupBy(input.selections, (selection) => selection.instanceId);
  const result: AutoQuotaEntitlement[] = [];
  for (const { key, members } of allowances(input)) {
    const evidenceByModelAndPlan = new Map<string, ReturnType<typeof allowanceEvidence>>();
    const routes: AutoQuotaRoute[] = [];
    for (const provider of members) {
      for (const selection of selectionsByInstance.get(provider.instanceId) ?? []) {
        const cacheKey = JSON.stringify([selection.model, provider.usageLimits?.plan ?? null]);
        let evidence = evidenceByModelAndPlan.get(cacheKey);
        if (!evidence && key !== null && members.length > 1) {
          evidence = allowanceEvidence(input, members, provider, selection.model);
          evidenceByModelAndPlan.set(cacheKey, evidence);
        }
        const { observed, context } = withEvidence(input, provider, evidence);
        const admission = automaticAccountEligibility(observed, {
          ...context,
          model: selection.model,
        });
        if (admission.kind !== "eligible" && admission.kind !== "usage_limited") continue;
        const planRefused = (context.recordedLimits.get(observed.instanceId) ?? []).some(
          (refusal) =>
            refusal.apiCredit !== true &&
            (refusal.modelScope === undefined ||
              refusalScopeCoversModel(observed, refusal.modelScope, admission.model)),
        );
        const usingIncludedApiCredits =
          observed.payPerUse !== undefined &&
          shouldUseClaudeApiCredits(observed, input.nowMs, admission.model, planRefused);
        const limits = observed.usageLimits;
        let windows: AutoQuotaRoute["windows"];
        let inventory: AutoQuotaRoute["inventory"];
        if (usingIncludedApiCredits && observed.payPerUse !== undefined) {
          const credit = observed.payPerUse;
          const remainingPercent =
            credit.estimatedRemainingUsd !== null && credit.grantUsd > 0
              ? Math.max(0, Math.min(100, (credit.estimatedRemainingUsd / credit.grantUsd) * 100))
              : null;
          const expiresAt = apiCreditExpiresAt(credit);
          const cycleEndMs = Date.parse(expiresAt);
          const cycleStartMs = Date.parse(credit.cycleStart);
          const windowDurationMins =
            Number.isFinite(cycleEndMs) &&
            Number.isFinite(cycleStartMs) &&
            cycleEndMs > cycleStartMs
              ? Math.round((cycleEndMs - cycleStartMs) / 60_000)
              : undefined;
          const definitionKey =
            key === null
              ? null
              : usageAccountKey(JSON.stringify([provider.driver, key, "api_credit", expiresAt]))!;
          windows = [
            {
              id: "api_credit",
              evidence: remainingPercent !== null ? "measured" : "unknown",
              remainingPercent,
              timeToResetMs: Number.isFinite(cycleEndMs)
                ? Math.max(0, cycleEndMs - input.nowMs)
                : null,
              resetsAt: expiresAt,
              observedAt: credit.checkedAt,
              ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
              scope: "account",
              definitionKey,
            },
          ];
          inventory = remainingPercent !== null ? "measured" : "unknown";
        } else {
          windows =
            !limits || limits.unavailable?.reason === "unsupported"
              ? []
              : limits.windows
                  .filter((window) => usageWindowAppliesToModel(observed, window, admission.model))
                  .map((window) => {
                    const scope = usageWindowScope(provider.driver, window);
                    const membership = typeof scope === "object" ? [...scope.models].sort() : scope;
                    const definitionKey =
                      key === null
                        ? null
                        : usageAccountKey(
                            JSON.stringify([
                              provider.driver,
                              key,
                              limits.plan ?? null,
                              window.id,
                              window.kind,
                              membership,
                              window.model ?? null,
                              window.windowDurationMins ?? null,
                            ]),
                          )!;
                    return {
                      ...usageWindowCapacity(limits, window, input.nowMs),
                      usedPercent: window.usedPercent,
                      ...(window.windowDurationMins === undefined
                        ? {}
                        : { windowDurationMins: window.windowDurationMins }),
                      scope,
                      definitionKey,
                    };
                  });
          const fresh = windows.filter((window) => window.evidence === "measured").length;
          inventory = !fresh
            ? "unknown"
            : fresh === windows.length &&
                hasCompleteInventory(observed, admission.model, input.nowMs)
              ? "measured"
              : "partial";
        }
        const onPlan = !admission.onCredits && !usingIncludedApiCredits;
        const planReset = onPlan
          ? expiringPlanReset(observed, input.nowMs, admission.model, Infinity)
          : null;
        routes.push({
          selection: { ...selection, model: admission.model },
          onCredits: admission.onCredits,
          ...(planReset !== null ? { planResetMs: planReset } : {}),
          ...(onPlan && hasUnreadWeek(observed, input.nowMs, admission.model)
            ? { unreadWeek: true as const }
            : {}),
          ...(!usingIncludedApiCredits &&
          softDrainingUsageWindow(observed, input.nowMs, admission.model)
            ? { softDraining: true }
            : {}),
          recovery: recoveryOf(admission, input.nowMs),
          ...(admission.refusal ? { refusal: admission.refusal } : {}),
          inventory,
          windows,
        });
      }
    }
    if (routes.length) result.push({ driver: members[0]!.driver, key, routes });
  }
  return result;
}

/** Returns both the opportunity and the concrete account/model the destination can use. */
export function earliestAutoQuotaRecovery(
  accounts: readonly AutoQuotaEntitlement[],
): AutoQuotaRecovery & {
  readonly selection: ModelSelection | null;
} {
  let earliest:
    | (Extract<AutoQuotaRecovery, { atMs: number }> & { selection: ModelSelection })
    | undefined;
  for (const account of accounts) {
    for (const { recovery, selection } of account.routes) {
      if (recovery.kind === "ready") return { ...recovery, selection };
      if (recovery.kind === "unknown") continue;
      if (
        !earliest ||
        recovery.atMs < earliest.atMs ||
        (recovery.atMs === earliest.atMs && recovery.kind === "measured")
      )
        earliest = { ...recovery, selection };
    }
  }
  return earliest ?? { kind: "unknown", selection: null };
}
