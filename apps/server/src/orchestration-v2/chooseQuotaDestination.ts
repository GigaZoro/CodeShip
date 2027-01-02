import type { NodeId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DelegatedTaskRole } from "@t3tools/contracts/delegatedTaskRole";
import { isReasoningEffortOption } from "@t3tools/contracts/model";
import {
  type AutoCapabilityTier,
  type AutoRouteExclusion,
  ModelSelection,
  statesAutoTier,
  type AutoRouteConstraints,
} from "@t3tools/contracts/modelSelection";
import {
  type AutoRouteDecision,
  AutoRouteRefusal,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  bindWorkflowParticipant,
  type ProviderWorkflowParticipation,
  type LinkedWorkflowSeat,
  type ProviderWorkflowParticipant,
  waivableWorkflowParticipants,
  workflowDependents,
  workflowParticipant,
  workflowTargetRank,
} from "@t3tools/contracts/providerWorkflow";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  modelSelectionsEqual,
  modelsBySlug,
  withLegacyOptionSelections,
  withLegacyThinkingLevelOption,
} from "@t3tools/shared/model";
import {
  autoModelEffort,
  isModelHiddenForProvider,
  quotaAwareAutoModelVersion,
  quotaAwareAutoTierDistance,
  resolveQuotaAwareAutoProfiles,
  supportsNativeAutoOptions,
} from "@t3tools/shared/serverSettings";
import { usageObservationAge, usageWindowAppliesToModel } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import {
  allowsProfile,
  type AutoContinuationWay,
  autoDiagnosticModel,
  autoEffortTier,
  autoFundingEvidence,
  automaticAccountEligibility,
  type AutoQuotaCandidateContext,
  isExplicitWorkspaceFundingReading,
  listedModel,
  usageStanding,
} from "./AccountRouting.ts";
import {
  autoQuotaAccountBinding,
  manualQuotaBinding,
  autoQuotaCapacities,
  autoQuotaEntitlementKey,
  earliestAutoQuotaRecovery,
  fundedUsage,
  type AutoQuotaEntitlement,
  type AutoQuotaRoute,
} from "./autoQuotaCapacity.ts";
import {
  autoQuotaChargeIntervals,
  autoQuotaSeriesKey,
  estimateAutoQuotaConsumption,
  observedAutoQuotaRefill,
} from "./autoQuotaCalibration.ts";
import {
  chooseAutoQuotaRoute,
  canStartNow,
  prepareAutoQuotaCandidates,
  quotaPoolSignature,
  type AutoModelStanding,
  type AutoQuotaCandidate,
  type AutoQuotaPoolFacts,
} from "./autoQuotaPolicy.ts";
import {
  captureQuotaSamples,
  readQuotaRuns,
  readQuotaSamples,
  usageHistoryForRoutingMs,
} from "./AutoQuotaHistory.ts";

import { readAcceptedQuotaWorkflows, type WorkflowAssignmentRetry } from "./AutoWorkflowDemand.ts";
import {
  dependentsText,
  workflowDeclarationMissing,
  workflowParticipantRefusal,
  workflowRefusal,
  workflowTargetsText,
} from "./workflowRefusal.ts";
import {
  autoWorkflowPressure,
  prospectiveProviderExchange,
  type QuotaWorkflow,
  type WorkflowChargeRoute,
  type WorkflowQuotaClaim,
} from "./autoWorkflowProtection.ts";

/** Options someone picked on `driver`, to apply there again. */
export type KeptPicks = NonNullable<OrchestrationV2Run["queuePickedOptions"]>;

/** A seat another environment asks this one to run, either to get an offer or to run one it took. */
export interface LinkedSeat extends LinkedWorkflowSeat {
  /** The other environment took this exact profile, so it runs as it is. */
  readonly accepted?: true;
}

interface DestinationOptions {
  readonly requestId?: string;
  readonly retryWorkflowAssignment?: WorkflowAssignmentRetry;
  readonly requesterThreadId?: ThreadId;
  readonly linkedSeat?: LinkedSeat;
  readonly workflow?: ProviderWorkflowParticipation;
  readonly declarationTaskId?: NodeId;
  readonly role?: DelegatedTaskRole;
  readonly reviewOfInstanceId?: ServerProvider["instanceId"];
  readonly accepts?: (provider: ServerProvider, selection: ModelSelection) => boolean;
  readonly requiredOptions?: ModelSelection["options"];
  readonly keepPicks?: KeptPicks;
  /** The ways to go on with a started chat, best first. */
  readonly continuation?: (
    provider: ServerProvider,
    settings?: Pick<AutoQuotaCandidateContext["settings"], "providerModelPreferences">,
  ) => ReadonlyArray<AutoContinuationWay>;
  readonly routingConstraints?: AutoRouteConstraints | undefined;
}

type RouteOptions = Omit<DestinationOptions, "continuation"> & {
  readonly way?: AutoContinuationWay;
};

const workSeries = (workClass: string, role?: DelegatedTaskRole | null) =>
  workClass === "delegated" && role ? workClass + "/" + role : workClass;

const acceptedDemand = Effect.fn("AutoQuota.acceptedDemand")(function* (
  projectId: ProjectId,
  options: DestinationOptions,
) {
  const workflow = options.workflow;
  const id = workflow?.declaredBy ?? options.declarationTaskId;
  const stored = yield* readAcceptedQuotaWorkflows(projectId, id);
  const plans: QuotaWorkflow[] = stored.filter((plan) => plan.projectId === projectId);
  const retry = options.retryWorkflowAssignment;
  if (!workflow) return retry ? null : { plans };
  if (!id || options.linkedSeat) return null;
  const source = stored.find((p) => p.declarationTaskId === id);
  const member = source?.members.get(workflow.participant);
  if (retry) {
    if (
      !source ||
      !member ||
      member.taskId !== retry.taskId ||
      member.driver !== retry.expectedDriver ||
      !member.childThreadId ||
      member.childThreadId !== options.requesterThreadId ||
      member.childProjectId !== projectId ||
      member.environmentId ||
      member.status === "completed" ||
      (member.role && member.role !== options.role)
    )
      return null;
  } else if (
    source &&
    ((options.requesterThreadId && source.parentThreadId !== options.requesterThreadId) ||
      (source.projectId !== projectId && !options.requesterThreadId))
  ) {
    return { refusal: workflowDeclarationMissing(id) };
  } else {
    const rounds = source?.rounds ?? (workflow.declaredBy ? undefined : workflow.rounds);
    const roster = [...(source?.members ?? [])].map(([participant, accepted]) => ({
      participant,
      taskId: accepted.taskId,
      status: accepted.status,
      driver: accepted.driver,
    }));
    // Auto reads only active workflows, so here a finished declaration looks the same as a missing one.
    const refusal = rounds
      ? workflowParticipantRefusal({ membership: workflow, rounds, roster, role: options.role })
      : workflowRefusal(
          "declaration_inactive",
          `Workflow declaration "${id}" is not active in this parent thread: none of its tasks is running or awaiting delivery, its declaring run was stopped, or it does not exist. Auto routes only participants of active workflows, so name a target for this participant, or declare a new workflow with rounds.`,
        );
    if (refusal) return { refusal };
  }
  const rounds = source?.rounds ?? (!workflow.declaredBy && !retry ? workflow.rounds : undefined);
  const round = rounds?.find((r) => r.participants.some((p) => p.id === workflow.participant));
  const seat = round?.participants.find((p) => p.id === workflow.participant);
  if (!rounds || !round || !seat || (seat.role && options.role && seat.role !== options.role))
    return null;
  const assignments = new Map(source?.assignments);
  assignments.delete(seat.id);
  const plan: QuotaWorkflow = {
    declarationTaskId: id,
    projectId: source?.projectId ?? projectId,
    rounds,
    assignments,
    ...(source ? { members: source.members } : {}),
    ...(source?.ended ? { ended: source.ended } : {}),
  };
  if (plan.projectId === projectId) {
    const index = plans.findIndex((p) => p.declarationTaskId === id);
    if (index === -1) plans.push(plan);
    else plans[index] = plan;
  }
  const waivable = waivableWorkflowParticipants(rounds, source?.ended);
  // A later participant keeps the target it was accepted with: a reassignment, and a seat that
  // joins after one accepted while its reference here was waived, must take another driver.
  const dependent = source ? workflowDependents(rounds, seat.id, source.members, waivable) : [];
  const used = new Set(
    round.participants.flatMap((p) => (assignments.has(p.id) ? [assignments.get(p.id)!] : [])),
  );
  const remaining = round.participants.filter((p) => !assignments.has(p.id)).length;
  const needsNewDriver = used.size + remaining - 1 < (round.minimumDistinctDrivers ?? 0);
  // An unknown route may need any driver other than the original, so a reassignment keeps it.
  const allowedDriver = (driver: ServerProvider["driver"]) =>
    (!needsNewDriver || !used.has(driver)) &&
    (driver === retry?.expectedDriver ||
      !dependent.some((peer) => (retry !== undefined && peer.unknown) || peer.driver === driver));
  return {
    plans,
    plan,
    seat,
    waivable,
    dependent,
    allowedDriver,
    claim: { declarationTaskId: id, participant: seat.id },
  };
});

export const quotaWorkflowSeats = Effect.fn("AutoQuota.workflowSeats")(function* (
  projectId: ProjectId,
  options: DestinationOptions,
) {
  const demand = yield* acceptedDemand(projectId, options);
  if (!demand || "refusal" in demand) return [];
  const local = demand.plans.flatMap((plan) =>
    plan.rounds.flatMap((round) =>
      round.participants.filter((member) => !plan.assignments.has(member.id)),
    ),
  );
  // A parent may explicitly delegate across projects. Only this seat is being priced in the destination.
  return demand.seat && demand.plan?.projectId !== projectId ? [...local, demand.seat] : local;
});

function mapNonEmpty<A, B>(items: readonly [A, ...A[]], map: (item: A) => B): readonly [B, ...B[]] {
  return [map(items[0]), ...items.slice(1).map(map)];
}

// A workspace funding proof belongs to the exact model queried at this destination.
function selectionsForSeat(
  context: AutoQuotaCandidateContext,
  seat?: ProviderWorkflowParticipant,
  required: NonNullable<ModelSelection["options"]> = [],
  includeTierAlternatives = false,
  /** Null adds no effort to a seat that names its whole profile. */
  effortTier: AutoCapabilityTier | null = autoEffortTier(undefined, seat?.role),
  /** Models to find the choices of as if their funding were proven. */
  supposedlyFunded?: ReadonlySet<string>,
  ignoreHidden = false,
) {
  const selections: ModelSelection[] = [];
  if (new Set(required.map((option) => option.id)).size !== required.length) return selections;
  const append = (selection: ModelSelection) => {
    if (!selections.some((s) => modelSelectionsEqual(s, selection))) selections.push(selection);
  };
  for (const account of context.providers) {
    if (!context.executableInstanceIds.has(account.instanceId)) continue;
    const base = context.selections.find((s) => s.instanceId === account.instanceId);
    const models = modelsBySlug(account.models);
    const funded = (slug: string) => {
      const model = models.get(slug);
      if (!model) return false;
      if (!ignoreHidden && isModelHiddenForProvider(context.settings, account.instanceId, model))
        return false;
      if (supposedlyFunded?.has(slug)) return true;
      if (account.auth.fundingScope !== "workspace")
        return (model.funding ?? account.auth.funding) === "included";
      if (model.funding === "unknown" || model.funding === "metered") return false;
      return context.workspaceFundingByModel
        ? context.workspaceFundingByModel.get(account.instanceId)?.get(slug) === "included"
        : slug === base?.model && context.workspaceFunding?.get(account.instanceId) === "included";
    };
    const accountOptionIds = account.models.flatMap((m) => m.capabilities?.optionDescriptors ?? []);
    for (const target of seat?.targets ?? [{}]) {
      if (
        target.environmentId !== undefined ||
        (target.driverKind && target.driverKind !== account.driver) ||
        (target.providerInstanceId && target.providerInstanceId !== account.instanceId)
      )
        continue;
      if (target.model === undefined) {
        const targetOptions = withLegacyThinkingLevelOption(accountOptionIds, target.options ?? []);
        const requiredOptions = withLegacyThinkingLevelOption(accountOptionIds, required);
        if (
          requiredOptions.some((o) =>
            targetOptions.some((t) => t.id === o.id && t.value !== o.value),
          )
        )
          continue;
        const requested = new Map([...targetOptions, ...requiredOptions].map((o) => [o.id, o]));
        const options = [...requested.values()];
        if (!base && !options.length && supposedlyFunded === undefined && !ignoreHidden) continue;
        for (const profile of resolveQuotaAwareAutoProfiles(
          account,
          funded,
          options,
          includeTierAlternatives,
          effortTier ?? undefined,
        ))
          append(profile);
        continue;
      }
      const model = models.get(target.model);
      if (!model || !funded(model.slug)) continue;
      const descriptors = model.capabilities?.optionDescriptors ?? [];
      const targetOptions = withLegacyOptionSelections(descriptors, target.options) ?? [];
      const requiredOptions = withLegacyOptionSelections(descriptors, required) ?? [];
      if (
        requiredOptions.some((o) => targetOptions.some((t) => t.id === o.id && t.value !== o.value))
      )
        continue;
      const requested = new Map([...targetOptions, ...requiredOptions].map((o) => [o.id, o]));
      const options = [...requested.values()];
      if (!supportsNativeAutoOptions(model, options)) continue;
      const effort = effortTier && autoModelEffort(model, effortTier);
      const merged = new Map([...(effort ? [effort] : []), ...options].map((o) => [o.id, o]));
      append({
        instanceId: account.instanceId,
        model: model.slug,
        ...(merged.size ? { options: [...merged.values()] } : {}),
      });
    }
  }
  return selections;
}

// Within an instance use the first catalog model when the policy cannot distinguish the choices.
function preferredInstanceRoutes(
  candidates: readonly AutoQuotaCandidate[],
  ordered: readonly ModelSelection[],
  equivalent: (a: AutoQuotaCandidate, b: AutoQuotaCandidate) => boolean,
) {
  const byInstance = Map.groupBy(candidates, (c) => c.route.selection.instanceId);
  const preferred = new Map<ServerProvider["instanceId"], AutoQuotaCandidate[]>();
  for (const selection of ordered) {
    const next = byInstance
      .get(selection.instanceId)
      ?.find((c) => modelSelectionsEqual(c.route.selection, selection));
    if (!next) continue;
    const kept = preferred.get(selection.instanceId) ?? [];
    if (!kept.some((prior) => equivalent(prior, next))) {
      kept.push(next);
      preferred.set(selection.instanceId, kept);
    }
  }
  return [...preferred.values()].flat();
}

const sameFuturePools = (a: AutoQuotaCandidate, b: AutoQuotaCandidate) =>
  a.route.onCredits === b.route.onCredits &&
  quotaPoolSignature(a) === quotaPoolSignature(b) &&
  a.route.windows.every((window, i) => {
    const other = b.route.windows[i];
    if (!other || window.id !== other.id) return false;
    const cost = (candidate: AutoQuotaCandidate, key: string | null) =>
      key === null ? undefined : candidate.facts.pools.get(key)?.calibration?.percentPerTurn;
    return cost(a, window.definitionKey) === cost(b, other.definitionKey);
  });

function chargeRoute(
  projectId: ProjectId,
  candidate: AutoQuotaCandidate,
  role?: DelegatedTaskRole,
): WorkflowChargeRoute {
  const meters =
    candidate.budgets?.map((b, i) => {
      const key = candidate.route.windows[i]!.definitionKey!;
      const percentPerTurn = candidate.facts.pools.get(key)!.calibration!.percentPerTurn;
      return { key, percentPerTurn, remainingPercent: b.remaining * percentPerTurn };
    }) ?? null;
  return {
    projectId,
    ...(role ? { role } : {}),
    driver: candidate.entitlement.driver,
    selection: candidate.route.selection,
    entitlementKey: candidate.entitlement.key,
    meters,
  };
}

function protectQuotaCandidates(
  projectId: ProjectId,
  candidates: readonly AutoQuotaCandidate[],
  future: readonly WorkflowChargeRoute[],
  plans: readonly QuotaWorkflow[],
  claim?: WorkflowQuotaClaim,
) {
  // The hypothetical provider exchange cannot reserve a turn when no route
  // has a price. Always evaluate real workflows, even with no cost history.
  if (
    !plans.length &&
    !claim &&
    candidates.every((c) => !c.budgets) &&
    future.every((r) => !r.meters)
  )
    return candidates;
  const charges = candidates.map((c) => chargeRoute(projectId, c));
  const pressure = autoWorkflowPressure(
    charges,
    future,
    plans,
    prospectiveProviderExchange(projectId, future),
    claim,
  );
  return candidates.map((candidate, i): AutoQuotaCandidate => {
    const p = pressure.get(charges[i]!)!;
    const reserved = p.protectedTurns;
    return {
      ...candidate,
      facts: {
        ...candidate.facts,
        acceptedContributionsLost: p.acceptedContributionsLost,
        prospectiveContributionsLost: p.prospectiveContributionsLost,
        pools: new Map(
          [...candidate.facts.pools].map(([key, f]) => [
            key,
            { ...f, protectedTurns: reserved === null ? null : (reserved.get(key) ?? 0) },
          ]),
        ),
      },
      budgets:
        reserved === null
          ? null
          : (candidate.budgets?.map((b, j) => ({
              ...b,
              reserved: reserved.get(candidate.route.windows[j]!.definitionKey!) ?? 0,
            })) ?? null),
    };
  });
}

const decodeSelection = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));
const decodeRefusals = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct(
        Struct.pick(AutoRouteRefusal.fields, [
          "driver",
          "selection",
          "entitlement",
          "accountBinding",
          "decidedAt",
          "refusedAt",
        ]),
      ),
    ),
  ),
);
const hourMs = 3_600_000;

function matchesToken(value: string, token: string): boolean {
  return new RegExp(`(?:^|[-_. ])${token}(?:$|[-_. \\[])`, "i").test(value);
}

function normalizeVendorFamily(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0) return "";
  switch (normalized) {
    case "anthropic":
    case "claude":
    case "claudeagent":
    case "claude-agent":
    case "claude_agent":
    case "claude-code":
    case "claudecode":
      return "anthropic";
    case "openai":
    case "codex":
    case "gpt":
    case "chatgpt":
      return "openai";
    case "google":
    case "gemini":
    case "antigravity":
      return "google";
    case "xai":
    case "x-ai":
    case "x.ai":
    case "grok":
      return "xai";
    case "muse":
    case "musecode":
    case "muse-code":
      return "muse";
    default:
      return normalized;
  }
}

const KNOWN_SLICE_VENDORS = new Set(["anthropic", "openai", "google", "xai"]);

function vendorFamilyOfDriver(driver: string, modelSlug?: string | null | undefined): string {
  const trimmedModel = modelSlug?.trim();
  if (trimmedModel !== undefined && trimmedModel.length > 0) {
    const slashIndex = trimmedModel.indexOf("/");
    if (slashIndex > 0) {
      const prefixVendor = normalizeVendorFamily(trimmedModel.slice(0, slashIndex));
      if (KNOWN_SLICE_VENDORS.has(prefixVendor)) {
        return prefixVendor;
      }
    }
    if (
      matchesToken(trimmedModel, "claude") ||
      matchesToken(trimmedModel, "opus") ||
      matchesToken(trimmedModel, "sonnet") ||
      matchesToken(trimmedModel, "haiku")
    ) {
      return "anthropic";
    }
    if (
      matchesToken(trimmedModel, "gpt") ||
      matchesToken(trimmedModel, "codex") ||
      matchesToken(trimmedModel, "astra") ||
      matchesToken(trimmedModel, "sol") ||
      matchesToken(trimmedModel, "terra") ||
      matchesToken(trimmedModel, "luna") ||
      /^(?:openai\.)?(?:o1|o3|o4)(?:$|[-_.])/i.test(trimmedModel)
    ) {
      return "openai";
    }
    if (
      matchesToken(trimmedModel, "gemini") ||
      matchesToken(trimmedModel, "neon") ||
      matchesToken(trimmedModel, "argon")
    ) {
      return "google";
    }
    if (matchesToken(trimmedModel, "grok")) {
      return "xai";
    }
  }
  return normalizeVendorFamily(String(driver));
}

function excludedVendorFamilies(
  constraints: AutoRouteConstraints | undefined,
): ReadonlySet<string> {
  if (constraints?.excludeVendorFamily === undefined) return new Set();
  const values =
    typeof constraints.excludeVendorFamily === "string"
      ? [constraints.excludeVendorFamily]
      : constraints.excludeVendorFamily;
  const result = new Set<string>();
  for (const value of values) {
    const normalized = normalizeVendorFamily(value);
    if (normalized.length > 0) {
      result.add(normalized);
    }
  }
  return result;
}

/** Whether `constraints` exclude the vendor family of `model` on `driver`. */
export function excludesQuotaVendor(
  constraints: AutoRouteConstraints | undefined,
  driver: ServerProvider["driver"],
  model: string,
): boolean {
  return excludedVendorFamilies(constraints).has(vendorFamilyOfDriver(driver, model));
}

/**
 * Only a scheduled task must wait for an allowed vendor. Interactive and delegated requests
 * can fall back to the excluded family when no other family has room.
 */
const chooseWithVendorRules = Effect.fn("AutoQuota.chooseWithVendorRules")(function* (
  context: AutoQuotaCandidateContext,
  workClass: AutoRouteDecision["workClass"],
  options: RouteOptions,
) {
  const { routingConstraints } = options;
  if (excludedVendorFamilies(routingConstraints).size > 0) {
    const dissimilar = yield* chooseRoute(context, workClass, {
      ...options,
      accepts: (provider, selection) =>
        !excludesQuotaVendor(routingConstraints, provider.driver, selection.model) &&
        (!options.accepts || options.accepts(provider, selection)),
    });
    if (workClass === "scheduled" || dissimilar.kind === "selected") return dissimilar;
  }
  return yield* chooseRoute(context, workClass, options);
});

/** A catalog without a way to go on still gets a verdict, which names what each account lacks. */
const NO_WAY: AutoContinuationWay = { requiredOptions: undefined, continues: () => false };

export const chooseQuotaDestination = Effect.fn("AutoQuota.chooseDestination")(function* (
  context: AutoQuotaCandidateContext,
  workClass: AutoRouteDecision["workClass"],
  options: DestinationOptions = {},
) {
  const { continuation, ...request } = options;
  if (continuation === undefined) return yield* chooseWithVendorRules(context, workClass, options);
  const choose = (way: AutoContinuationWay) =>
    chooseWithVendorRules(context, workClass, {
      ...request,
      way,
      accepts: (provider, selection) =>
        (request.accepts?.(provider, selection) ?? true) && way.continues(provider, selection),
    });
  const [best = NO_WAY, ...others] = context.providers.flatMap((provider) =>
    continuation(provider, context.settings),
  );
  const first = yield* choose(best);
  if (first.kind === "selected") return first;
  for (const way of others) {
    const next = yield* choose(way);
    if (next.kind === "selected") return next;
  }
  return first;
});

function fundingIssue(auth: ServerProvider["auth"], source: AutoRouteExclusion["fundingSource"]) {
  if (
    source === "snapshot" &&
    auth.type === "chatgpt" &&
    auth.subscriptionSharing &&
    !auth.workspaceId
  )
    return "missing_chatgpt_workspace" as const;
  if (
    source === "workspace" &&
    (auth.type === "oauthToken" || auth.profileId?.startsWith("oauth-token:"))
  )
    return "claude_setup_token" as const;
  return undefined;
}

/** The picks that `model` offers, under the ids it uses for them. */
function picksOffered(
  provider: ServerProvider,
  slug: string,
  picks: KeptPicks | undefined,
): NonNullable<ModelSelection["options"]> {
  const model = picks?.driver === provider.driver && modelsBySlug(provider.models).get(slug);
  if (!picks || !model) return [];
  const descriptors = model.capabilities?.optionDescriptors ?? [];
  return (withLegacyOptionSelections(descriptors, picks.options) ?? []).filter((option) =>
    supportsNativeAutoOptions(model, [option]),
  );
}

/** What `seat` and the request's own rules let this destination run. */
function requestSelections(
  context: AutoQuotaCandidateContext,
  seat: ProviderWorkflowParticipant | undefined,
  options: RouteOptions,
  role: DelegatedTaskRole | undefined,
  supposedlyFunded?: ReadonlySet<string>,
  ignoreHidden = false,
) {
  const providers = new Map(context.providers.map((p) => [p.instanceId, p]));
  return selectionsForSeat(
    context,
    seat,
    options.way ? options.way.requiredOptions : options.requiredOptions,
    statesAutoTier(options.routingConstraints),
    options.linkedSeat?.accepted ? null : autoEffortTier(options.routingConstraints, role),
    supposedlyFunded,
    ignoreHidden,
  )
    .map((selection) => {
      const kept = picksOffered(
        providers.get(selection.instanceId)!,
        selection.model,
        options.keepPicks,
      );
      const merged = new Map([...(selection.options ?? []), ...kept].map((o) => [o.id, o]));
      return kept.length ? { ...selection, options: [...merged.values()] } : selection;
    })
    .filter((selection) => allowsProfile(options, providers.get(selection.instanceId)!, selection));
}

/** What the request could run on one account, also as if some models' funding were proven. */
type RunsOn = (
  provider: ServerProvider,
  supposedlyFunded?: ReadonlySet<string>,
) => readonly ModelSelection[];

/** Why an account cannot take `model` now. Funding counts only when nothing else stops it too. */
function exclusionReasons(context: AutoQuotaCandidateContext) {
  const usageOf = fundedUsage(context);
  return (provider: ServerProvider, model: string): AutoRouteExclusion["reason"] => {
    const { kind } = automaticAccountEligibility(provider, { ...context, model });
    if (kind === "eligible" || kind === "account_unavailable") return "not_eligible";
    const { observed, context: known } = usageOf(provider, model);
    return usageStanding(observed, known, model).limited ? "usage_limited" : kind;
  };
}

/**
 * The model this request would run on an account it left out: one it could already pay for, else
 * one that only its own funding rules out. Another model's funding would mislead.
 */
function excludedModel(
  provider: ServerProvider,
  runsOn: RunsOn,
  reasonFor: ReturnType<typeof exclusionReasons>,
): string | null {
  const [funded] = runsOn(provider);
  if (funded) return funded.model;
  const blocked = Map.groupBy(
    provider.models.map(({ slug }) => slug),
    (model) => reasonFor(provider, model),
  );
  for (const models of new Set([
    blocked.get("funding_unverified"),
    blocked.get("metered"),
    ...blocked.values(),
  ])) {
    const [choice] = models ? runsOn(provider, new Set(models)) : [];
    if (choice) return choice.model;
  }
  return null;
}

function routeExclusions(
  context: AutoQuotaCandidateContext,
  eligibleAccounts: readonly AutoQuotaEntitlement[],
  runsOn: RunsOn,
): AutoRouteExclusion[] {
  const routes = Map.groupBy(
    eligibleAccounts.flatMap((account) => account.routes),
    (route) => route.selection.instanceId,
  );
  const reasonFor = exclusionReasons(context);
  const drops = new Map(context.dropped?.map((entry) => [entry.instanceId, entry]));
  const exclusions: AutoRouteExclusion[] = [];
  for (const provider of context.providers) {
    const drop = drops.get(provider.instanceId);
    if (drop) {
      const onlyFunding =
        drop.reason !== "metered" ||
        runsOn(provider, new Set(provider.models.map(({ slug }) => slug))).some(
          ({ model }) => reasonFor(provider, model) === "metered",
        );
      exclusions.push(
        onlyFunding ? drop : { ...drop, reason: "not_eligible", fundingSource: "none" },
      );
      continue;
    }
    const admitted = routes.get(provider.instanceId);
    if (admitted?.some((route) => route.recovery.kind === "ready")) continue;
    const limited = admitted?.[0];
    const model = limited?.selection.model ?? excludedModel(provider, runsOn, reasonFor);
    const { source } = autoFundingEvidence(provider, model, context);
    let reason: AutoRouteExclusion["reason"] = "not_eligible";
    if (limited) {
      reason = "usage_limited";
    } else if (context.executableInstanceIds.has(provider.instanceId) && model !== null) {
      reason = reasonFor(provider, model);
    }
    const issue = reason === "funding_unverified" ? fundingIssue(provider.auth, source) : undefined;
    exclusions.push({
      instanceId: provider.instanceId,
      model: autoDiagnosticModel(provider, model),
      reason,
      fundingSource: source,
      ...(issue ? { fundingIssue: issue } : {}),
    });
  }
  return exclusions;
}

const chooseRoute = Effect.fn("AutoQuota.chooseRoute")(function* (
  context: AutoQuotaCandidateContext,
  workClass: AutoRouteDecision["workClass"],
  options: RouteOptions,
) {
  const demand = yield* acceptedDemand(context.projectId, options);
  if (!demand || "refusal" in demand)
    return {
      kind: "unavailable" as const,
      recovery: { kind: "unknown" as const, selection: null },
      limited: undefined,
      hiddenModelsBlocked: undefined,
      // No account could take a request whose workflow is refused.
      exclusions: routeExclusions(context, [], () => []),
      workflowRefusal: demand?.refusal,
    };
  const { plans, plan, claim } = demand;
  const role =
    options.role ??
    options.linkedSeat?.participant.role ??
    demand.seat?.role ??
    options.routingConstraints?.role ??
    (workClass === "delegated" ? "general" : undefined);
  const defaults = context.settings.delegatedTaskModelSelections;
  const applyRolePin = (member: ProviderWorkflowParticipant): ProviderWorkflowParticipant => {
    const pin = defaults[member.role ?? "general"];
    if (!pin || pin.quotaAwareAuto || member.targets) return member;
    return {
      ...member,
      targets: [{ providerInstanceId: pin.instanceId, model: pin.model, options: pin.options }],
    };
  };
  const futurePlans = plans.map((p) => ({
    ...p,
    rounds: mapNonEmpty(p.rounds, (round) => ({
      ...round,
      participants: mapNonEmpty(round.participants, applyRolePin),
    })),
  }));
  const effectivePlan =
    claim && futurePlans.find((p) => p.declarationTaskId === claim.declarationTaskId);
  const declaredSeat =
    (claim && effectivePlan
      ? workflowParticipant(effectivePlan.rounds, claim.participant)
      : undefined) ?? (demand.seat ? applyRolePin(demand.seat) : undefined);
  // The sending environment binds a linked seat; it alone knows the workflow's other tasks.
  const seat = options.linkedSeat
    ? applyRolePin(options.linkedSeat.participant)
    : declaredSeat && plan && demand.waivable
      ? bindWorkflowParticipant(declaredSeat, plan.assignments, demand.waivable)
      : declaredSeat;
  const futureSeats = futurePlans
    .flatMap((p) => p.rounds.flatMap((r) => r.participants.filter((s) => !p.assignments.has(s.id))))
    .slice(0, 128);
  const accountOf = ({ instanceId }: ModelSelection) =>
    context.providers.find((p) => p.instanceId === instanceId);
  const modelStanding = ({ route: { selection } }: AutoQuotaCandidate): AutoModelStanding => {
    const model = listedModel(accountOf(selection), selection.model);
    return {
      tierDistance: quotaAwareAutoTierDistance(model, options.routingConstraints) ?? Infinity,
      version: quotaAwareAutoModelVersion(model),
    };
  };
  const currentSelections = requestSelections(context, seat, options, role);
  const future: readonly ProviderWorkflowParticipant[] = futureSeats.length
    ? futureSeats
    : [{ id: "prospective" }];
  const futureChoices = future.flatMap((member) =>
    (member.targets ?? [undefined]).map((target) => ({
      role: member.role ?? "general",
      profiles: selectionsForSeat(context, target ? { ...member, targets: [target] } : member),
    })),
  );
  const selections = [...currentSelections];
  for (const { profiles } of futureChoices)
    for (const s of profiles)
      if (!selections.some((p) => modelSelectionsEqual(p, s))) selections.push(s);
  const accounts = autoQuotaCapacities({ ...context, selections });
  const now = context.nowMs;
  const since = now - usageHistoryForRoutingMs;
  // Use a sliding hour of committed starts. Crossing a wall-clock boundary
  // must not suddenly erase the previous request in a burst.
  const epochStartMs = Math.max(0, now - hourMs);
  yield* captureQuotaSamples(accounts, now);
  const rows = yield* readQuotaRuns(
    [...context.executableInstanceIds],
    DateTime.formatIso(DateTime.makeUnsafe(since)),
  );
  const history = yield* readQuotaSamples(accounts, since);
  const samples = Map.groupBy(
    history.map((row) => ({
      definitionKey: row.meter,
      atMs: row.observed_ms,
      resetAtMs: row.reset_ms,
      usedPercent: row.percent_used,
    })),
    (row) => row.definitionKey,
  );
  const current = new Map(context.providers.map((provider) => [provider.instanceId, provider]));
  const bindings = new Map(
    context.providers.map((p) => [p.instanceId, autoQuotaAccountBinding(p, context.settings)]),
  );
  const runs = rows.map((row) => {
    const modelSelection = Option.getOrNull(decodeSelection(row.selection));
    const provider = current.get(row.account);
    const manual =
      row.auto_decided === null &&
      row.manual_binding !== null &&
      row.attempt_id !== null &&
      modelSelection !== null &&
      provider !== undefined &&
      manualQuotaBinding(provider, context.settings, modelSelection, row.attempt_id) ===
        row.manual_binding;
    return { ...row, modelSelection, manual };
  });
  const jobs = [...new Map(runs.map((run) => [run.run_id, run])).values()];
  // A decision commits under the admission permit before native work starts.
  // Native starts provide cost evidence only, never recency or demand.
  const decisions = jobs.flatMap((run) => {
    if (
      run.auto_decided === null ||
      !run.owner ||
      current.get(run.account)?.driver !== run.driver ||
      (run.binding !== null && run.binding !== bindings.get(run.account))
    )
      return [];
    const at = Date.parse(run.auto_decided);
    return at >= since && at <= now ? [{ ...run, at }] : [];
  });
  // A refused job moves to another account, so only its refusals still name the first one.
  const refusals = jobs.flatMap((run) => {
    const refused =
      run.refusals === null ? [] : Option.getOrElse(decodeRefusals(run.refusals), () => []);
    return refused.map((decision) => ({
      driver: decision.driver,
      owner: decision.entitlement,
      account: decision.selection.instanceId,
      binding: decision.accountBinding ?? null,
      at: Date.parse(decision.refusedAt ?? decision.decidedAt),
    }));
  });
  const arrivals = decisions.filter((run) => run.at >= now - 24 * hourMs).length / 24;
  const latest = (events: readonly { readonly at: number }[]) =>
    events.reduce<number | null>((last, event) => Math.max(last ?? 0, event.at), null);
  const facts = (account: AutoQuotaEntitlement, route: AutoQuotaRoute, seriesClass: string) => {
    const sameAccount = accounts.find((a) => a.driver === account.driver && a.key === account.key)!;
    const aliases = new Set(sameAccount.routes.map((member) => member.selection.instanceId));
    const ownedHere = (
      job: Pick<(typeof runs)[number], "owner" | "driver" | "binding" | "account">,
    ) =>
      job.owner !== null &&
      job.owner === account.key &&
      job.driver === account.driver &&
      (job.binding === null || job.binding === bindings.get(job.account));
    const matching = runs.filter((run) =>
      run.owner !== null ? ownedHere(run) : aliases.has(run.account),
    );
    const entitlementStarts = decisions.filter(
      (run) => run.driver === account.driver && run.owner === account.key,
    );
    const recentStarts = entitlementStarts.filter((run) => run.at >= epochStartMs);
    const given = runs.filter(ownedHere);
    const refusedHere = refusals.filter(ownedHere);
    const lastEnd = (status: string) =>
      Math.max(
        epochStartMs,
        ...given.flatMap((run) =>
          run.status === status && run.completed !== null ? [Date.parse(run.completed)] : [],
        ),
      );
    const lastFailure = Math.max(lastEnd("failed"), ...refusedHere.map((refused) => refused.at));
    const pools = new Map<string, AutoQuotaPoolFacts>();
    const provider = current.get(route.selection.instanceId)!;
    for (const window of route.windows) {
      const definition = window.definitionKey;
      if (definition === null) continue;
      const readings = samples.get(definition) ?? [];
      const declaredWindow = provider.usageLimits?.windows.find((w) => w.id === window.id);
      const applies = (selection: ModelSelection | null, owner: ServerProvider | undefined) =>
        !selection ||
        !owner ||
        !declaredWindow ||
        usageWindowAppliesToModel(owner, declaredWindow, selection.model);
      const relevant = matching.filter((run) =>
        applies(run.modelSelection, current.get(run.account)),
      );
      const charges = relevant.flatMap((run) => {
        if (!run.native_start || !run.native_id) return [];
        return [
          {
            id: run.native_id,
            series:
              run.modelSelection &&
              (run.manual || (run.owner !== null && run.owner === account.key))
                ? autoQuotaSeriesKey(
                    definition,
                    run.modelSelection,
                    workSeries(run.work_class, run.delegated_role),
                  )
                : null,
            flexible: run.auto_decided !== null,
            startedAtMs: Date.parse(run.native_start),
            endedAtMs: run.native_end === null ? null : Date.parse(run.native_end),
          },
        ];
      });
      const series = autoQuotaSeriesKey(definition, route.selection, seriesClass);
      const intervals = autoQuotaChargeIntervals({
        definitionKey: definition,
        series,
        samples: readings,
        turns: charges,
        coveredSinceMs: since,
        nowMs: now,
      });
      const calibration = estimateAutoQuotaConsumption(series, intervals, since, now);
      const refill =
        declaredWindow?.refillKind === "renew" && declaredWindow.resetsAt === window.resetsAt
          ? { kind: "renew" as const }
          : observedAutoQuotaRefill(series, intervals, since, now);
      const measuredAt = Date.parse(window.observedAt ?? "");
      // Streams update inside turns. Neither an expired meter nor a completed
      // turn that saw a reading keeps an unpriced weekly balance pending.
      const streamed =
        provider.usageLimits?.streamOnly && (route.planResetMs !== undefined || route.unreadWeek);
      const priced = calibration !== null && route.inventory === "measured";
      const outstanding = new Set<string>();
      const active = new Set<string>();
      const started = new Set<string>();
      for (const run of relevant) {
        if (
          run.completed === null &&
          run.deleted_at === null &&
          (run.status === "running" || run.status === "waiting")
        )
          active.add(run.run_id);
        if (run.native_id === null) continue;
        if (
          streamed &&
          run.native_end &&
          (window.timeToResetMs === 0 ||
            (!priced && run.native_start && Date.parse(run.native_start) < measuredAt))
        ) {
          started.add(run.run_id);
          continue;
        }
        if (
          run.native_end === null ||
          Date.parse(run.native_end) + (calibration?.chargeDelayMs ?? 0) > measuredAt
        ) {
          outstanding.add(run.native_id);
          started.add(run.run_id);
        }
      }
      // A queued request and the native turn it spawned represent the same debit.
      for (const run of relevant) {
        if (run.completed === null && run.deleted_at === null && !started.has(run.run_id))
          outstanding.add(run.run_id);
      }
      pools.set(definition, {
        calibration,
        activeRuns: active.size,
        outstandingTurns: outstanding.size,
        protectedTurns: 0,
        refill: typeof refill === "number" ? { kind: "add", percent: refill } : refill,
      });
    }
    return {
      pools,
      knownChargePath: account.key !== null && !route.onCredits,
      needsSignIn: (context.mcpSignInsNeeded.get(route.selection.instanceId)?.length ?? 0) > 0,
      acceptedContributionsLost: 0,
      prospectiveContributionsLost: 0,
      flexibleStartsInEpoch: recentStarts.length,
      lastJobFailed: lastFailure > lastEnd("completed"),
      // Provider and instance recency only exist in the offline rotation baseline.
      lastProviderStart: null,
      // A refused start spent nothing, but it was this account's turn.
      lastEntitlementStart:
        account.key === null ? null : latest([...entitlementStarts, ...refusedHere]),
      lastInstanceStart: null,
    };
  };
  const prepare = (selections: readonly ModelSelection[], seriesClass: string) => {
    const allowed = accounts.map((a) => ({
      ...a,
      routes: a.routes.filter((r) => selections.some((s) => modelSelectionsEqual(s, r.selection))),
    }));
    return prepareAutoQuotaCandidates(allowed, seriesClass, (a, r) => facts(a, r, seriesClass));
  };
  const linked = options.linkedSeat;
  const assigned = linked ? new Map(linked.assignments) : plan?.assignments;
  const seatRank = (
    { driver, key }: Pick<AutoQuotaEntitlement, "driver" | "key">,
    selection: ModelSelection,
  ) =>
    (linked && (key === null || linked.excludedDrivers.includes(driver))) ||
    (demand.allowedDriver && !demand.allowedDriver(driver))
      ? null
      : seat && assigned
        ? workflowTargetRank(seat, driver, selection, assigned)
        : 0;
  const admitted = prepare(currentSelections, workSeries(workClass, role)).flatMap((c) => {
    const score = seatRank(c.entitlement, c.route.selection);
    return score === null ? [] : [{ c, score }];
  });
  const best = Math.min(...admitted.filter((a) => canStartNow(a.c)).map((a) => a.score));
  const atBest = admitted.filter((a) => a.score === best).map((a) => a.c);
  const ranked = atBest.filter(canStartNow);
  const eligibleFuture: WorkflowChargeRoute[] = [];
  for (const [futureRole, choices] of Map.groupBy(futureChoices, (choice) => choice.role)) {
    const profiles = choices.flatMap((choice) => choice.profiles);
    const priced = prepare(profiles, workSeries("delegated", futureRole)).filter(canStartNow);
    const preferred = new Set(
      choices.flatMap((choice) =>
        preferredInstanceRoutes(priced, choice.profiles, sameFuturePools),
      ),
    );
    for (const c of preferred) eligibleFuture.push(chargeRoute(context.projectId, c, futureRole));
  }
  const protectedRoutes = protectQuotaCandidates(
    context.projectId,
    ranked,
    eligibleFuture,
    futurePlans,
    claim,
  );
  // Keep catalog order for equivalent profiles. The ranker groups aliases
  // only after funding, workflow and tier constraints and pool scoring.
  const candidates = [...protectedRoutes, ...atBest.filter((c) => !canStartNow(c))];
  const result = chooseAutoQuotaRoute(
    candidates,
    {
      nowMs: now,
      epochStartMs,
      expiryHorizonMs: 24 * hourMs,
      flexibleArrivalsPerHour: arrivals || null,
    },
    context.providers.find((p) => p.instanceId === options.reviewOfInstanceId)?.driver,
    modelStanding,
    options.requestId,
  );
  const eligibleAccounts = accounts.map((a) => ({
    ...a,
    routes: a.routes.filter(
      (r) =>
        currentSelections.some((s) => modelSelectionsEqual(s, r.selection)) &&
        seatRank(a, r.selection) !== null,
    ),
  }));
  const executable = context.providers.filter((p) =>
    context.executableInstanceIds.has(p.instanceId),
  );
  const runsOn: RunsOn = (provider, supposedlyFunded) => {
    const { driver, instanceId } = provider;
    const entitlement = { driver, key: autoQuotaEntitlementKey(provider, executable) };
    return requestSelections(
      { ...context, providers: [provider], executableInstanceIds: new Set([instanceId]) },
      seat,
      options,
      role,
      supposedlyFunded,
    ).filter((selection) => seatRank(entitlement, selection) !== null);
  };
  const exclusions = routeExclusions(context, eligibleAccounts, runsOn);
  if (!result) {
    const recovery = earliestAutoQuotaRecovery(eligibleAccounts);
    const limitedEntries =
      recovery.kind === "ready"
        ? []
        : eligibleAccounts.flatMap((a) =>
            a.routes
              .filter((r) => r.recovery.kind !== "ready")
              .map((r) => ({ driver: a.driver, instanceId: r.selection.instanceId })),
          );
    const limitedAccounts = [...new Set(limitedEntries.map((entry) => entry.instanceId))];
    const limitedDriver = limitedEntries[0]?.driver ?? null;
    const hiddenModelsBlocked =
      eligibleAccounts.every((account) => account.routes.length === 0) &&
      executable.some((provider) => {
        const hiddenModels = provider.models.filter((model) =>
          isModelHiddenForProvider(context.settings, provider.instanceId, model),
        );
        if (hiddenModels.length === 0) return false;
        const unprobedHiddenWorkspace =
          provider.auth.fundingScope === "workspace"
            ? new Set(
                hiddenModels
                  .filter(
                    (model) =>
                      model.funding !== "metered" &&
                      model.funding !== "unknown" &&
                      !isExplicitWorkspaceFundingReading(provider, model.slug, context),
                  )
                  .map((model) => model.slug),
              )
            : undefined;
        const entitlement = {
          driver: provider.driver,
          key: autoQuotaEntitlementKey(provider, executable),
        };
        return requestSelections(
          {
            ...context,
            providers: [provider],
            executableInstanceIds: new Set([provider.instanceId]),
          },
          seat,
          options,
          role,
          unprobedHiddenWorkspace?.size ? unprobedHiddenWorkspace : undefined,
          true,
        ).some((selection) => {
          if (
            !isModelHiddenForProvider(
              context.settings,
              provider.instanceId,
              listedModel(provider, selection.model),
            ) ||
            seatRank(entitlement, selection) === null
          ) {
            return false;
          }
          const assumedWorkspaceFunding = unprobedHiddenWorkspace?.has(selection.model)
            ? new Map([[provider.instanceId, new Map([[selection.model, "included" as const]])]])
            : context.workspaceFundingByModel;
          const admission = automaticAccountEligibility(provider, {
            ...context,
            ...(assumedWorkspaceFunding === undefined
              ? {}
              : { workspaceFundingByModel: assumedWorkspaceFunding }),
            model: selection.model,
            allowHidden: true,
          });
          return admission.kind === "eligible" || admission.kind === "usage_limited";
        });
      });
    return {
      kind: "unavailable" as const,
      recovery,
      exclusions,
      ...(hiddenModelsBlocked ? { hiddenModelsBlocked: true as const } : {}),
      workflowRefusal:
        claim && seat && eligibleAccounts.every((account) => account.routes.length === 0)
          ? workflowRefusal(
              "no_route",
              `Auto found no eligible route for workflow participant "${seat.id}", which permits: ${workflowTargetsText(seat, assigned ?? new Map())}.${dependentsText(seat.id, demand.dependent ?? [], options.retryWorkflowAssignment?.expectedDriver)}`,
            )
          : undefined,
      ...(limitedDriver !== null && limitedAccounts.length > 0
        ? { limited: { driver: limitedDriver, accounts: limitedAccounts } }
        : {}),
    };
  }
  const { winner, alternative, effectiveResetAtMs, alternativeResetAtMs } = result;
  const observed = winner.route.windows
    .flatMap((window) =>
      window.observedAt && usageObservationAge(window.observedAt, now) !== null
        ? [window.observedAt]
        : [],
    )
    .sort();
  const binding = winner.budgets
    ?.map((budget, i) => ({ budget, window: winner.route.windows[i]! }))
    .sort(
      (a, b) =>
        Number(b.budget.resetAtMs === effectiveResetAtMs && effectiveResetAtMs !== null) -
          Number(a.budget.resetAtMs === effectiveResetAtMs && effectiveResetAtMs !== null) ||
        a.budget.remaining - a.budget.reserved - (b.budget.remaining - b.budget.reserved),
    )[0];
  const winnerProvider = current.get(winner.route.selection.instanceId);
  const model = modelsBySlug(winnerProvider?.models ?? []).get(winner.route.selection.model);
  const descriptors = model?.capabilities?.optionDescriptors;
  const effortOption = descriptors?.find(isReasoningEffortOption);
  const selectedEffort = winner.route.selection.options?.find(
    (o) => o.id === effortOption?.id,
  )?.value;
  const effort = effortOption?.options.find((o) => o.id === selectedEffort)?.label;
  const poolMinutes = binding?.window.windowDurationMins;
  const scope = binding?.window.scope;
  const poolScope =
    scope === "account" || scope === "model"
      ? scope
      : typeof scope === "object" && scope.models.length === 1
        ? "model"
        : scope !== undefined && scope !== "unknown" && scope !== "spending-cap"
          ? "shared"
          : undefined;
  const decision: AutoRouteDecision = {
    version: 1,
    selection: winner.route.selection,
    driver: winner.entitlement.driver,
    entitlement: winner.entitlement.key,
    accountBinding: autoQuotaAccountBinding(winnerProvider!, context.settings),
    decidedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    workClass,
    onCredits: winner.route.onCredits,
    ...(effort && effort.length <= 64 ? { effort } : {}),
    ...(poolScope ? { poolScope } : {}),
    ...(poolMinutes !== undefined && Number.isSafeInteger(poolMinutes) && poolMinutes > 0
      ? { poolMinutes }
      : {}),
    ...(role ? { role } : {}),
    ...(binding?.window.definitionKey
      ? { pool: binding.window.definitionKey, protectedTurns: binding.budget.reserved }
      : {}),
    ...(result.comparisonUnavailable ? { comparisonUnavailable: true } : {}),
    reason: result.reason,
    alternative: alternative?.entitlement.driver ?? null,
    ...(alternativeResetAtMs === null
      ? {}
      : { alternativeResetsAt: DateTime.formatIso(DateTime.makeUnsafe(alternativeResetAtMs)) }),
    resetsAt:
      effectiveResetAtMs === null
        ? null
        : DateTime.formatIso(DateTime.makeUnsafe(effectiveResetAtMs)),
    observedAt: binding?.window.observedAt ?? observed[0] ?? null,
    inventory: winner.route.inventory,
  };
  // A continuation can reuse Auto's effort without pinning it for the next turn.
  const requiredOptions =
    options.requiredOptions === undefined
      ? winnerProvider && picksOffered(winnerProvider, decision.selection.model, options.keepPicks)
      : options.way
        ? withLegacyOptionSelections(descriptors, options.requiredOptions)?.filter(
            ({ id, value }) =>
              decision.selection.options?.some((o) => o.id === id && o.value === value),
          )
        : options.requiredOptions;
  return {
    kind: "selected" as const,
    decision,
    requiredOptions: requiredOptions?.length ? requiredOptions : undefined,
    exclusions,
    fundingEvidence:
      winnerProvider &&
      autoFundingEvidence(winnerProvider, decision.selection.model, context).funding === "included"
        ? ("known" as const)
        : ("unknown" as const),
    comparisonFailure: result.comparisonFailure,
    replay: result.replay,
  };
});
