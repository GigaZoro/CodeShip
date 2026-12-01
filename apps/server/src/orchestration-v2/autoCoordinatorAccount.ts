import { autoCoordinatorInstructions } from "@t3tools/provider-core/server/orchestrationInstructions";
import type { RunId, ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DelegatedTaskRole } from "@t3tools/contracts/delegatedTaskRole";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  isProviderInstanceBackgroundAllowed,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import {
  CLAUDE_CODE_EFFORT_LEVELS,
  createModelSelection,
  modelSelectionsEqual,
  offeredOptionSelections,
} from "@t3tools/shared/model";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import {
  autoModeModelFor,
  effectiveAutoModeModelFor,
  fallbackAutoProfile,
  firstByRank,
  orderProviderInstancesForFailover,
  quotaAwareAutoProfiles,
  resolveQuotaAwareAutoProfile,
} from "@t3tools/shared/serverSettings";
import { exhaustedModelUsageWindow } from "@t3tools/shared/usageLimits";
import { providerConstraints } from "../provider/providerConstraints.ts";
import {
  automaticAccountEligibility,
  modelScopeHolds,
  modelWithRoom,
  type AccountRouting,
  type AccountRoutingContext,
} from "./AccountRouting.ts";

type AutoCoordinatorContext = AccountRoutingContext & {
  readonly settings: Pick<ServerSettings, "delegatedTaskModelSelections">;
  readonly driver: ProviderDriverKind;
  readonly projectId: ProjectId;
  readonly orchestrationCapableInstanceIds: ReadonlySet<ProviderInstanceId>;
};

function otherDriverOf(driver: ProviderDriverKind) {
  return driver === "claudeAgent"
    ? ProviderDriverKind.make("codex")
    : driver === "codex"
      ? ProviderDriverKind.make("claudeAgent")
      : undefined;
}

/** Accounts that can run a delegated task, in failover order. */
function runnableAccounts(input: AutoCoordinatorContext) {
  return orderProviderInstancesForFailover(
    input.settings.providerInstanceFailoverOrder,
    input.providers,
  ).filter(
    (provider) =>
      isProviderInstanceBackgroundAllowed(input.settings, provider.instanceId) &&
      providerConstraints(provider, input.orchestrationCapableInstanceIds.has(provider.instanceId))
        .length === 0,
  );
}

/** `driver`'s accounts that can run a delegated task, in failover order. */
function delegateAccounts(input: AutoCoordinatorContext, driver: ProviderDriverKind) {
  return runnableAccounts(input).filter((provider) => provider.driver === driver);
}

/** Other providers' accounts that can run a delegated task, paired provider first, then failover order. */
function otherDelegateAccounts(input: AutoCoordinatorContext) {
  const paired = otherDriverOf(input.driver);
  const eligible = runnableAccounts(input).filter((provider) => provider.driver !== input.driver);
  return paired === undefined
    ? eligible
    : [
        ...eligible.filter((provider) => provider.driver === paired),
        ...eligible.filter((provider) => provider.driver !== paired),
      ];
}

/** Other providers' accounts a delegate can run on now, each with its current models that have room. */
export function autoCoordinatorAccounts(input: AutoCoordinatorContext) {
  return otherDelegateAccounts(input).flatMap((provider) => {
    const models = provider.models.filter(
      (model) =>
        !model.isLegacy && modelWithRoom(provider, { ...input, model: model.slug }) !== null,
    );
    return models.length === 0 ? [] : [{ ...provider, models }];
  });
}

/**
 * `driver`'s reviewer on its first account with room: its Settings primary, even if legacy. An
 * unsaved default the catalog lists only as an alias (Antigravity's `antigravity-default`) stands
 * for the session's current model, so those accounts review on their Auto profile instead.
 */
function reviewerOn(input: AutoCoordinatorContext, driver: ProviderDriverKind) {
  const saved = input.settings.autoModeModels[driver] !== undefined;
  const primary = autoModeModelFor(input.settings, driver);
  // The primary ranks with an account's best profile, so failover order decides between them.
  const choice = firstByRank(
    delegateAccounts(input, driver).map((account) =>
      primary !== null &&
      (saved || account.models.some((candidate) => candidate.slug === primary.model))
        ? [
            () => {
              // The account's own id: delegate_task rejects a display name it does not list.
              const model = modelWithRoom(account, { ...input, model: primary.model });
              return model === null
                ? null
                : createModelSelection(
                    account.instanceId,
                    model,
                    offeredOptionSelections(
                      account.models.find((candidate) => candidate.slug === model)?.capabilities
                        ?.optionDescriptors,
                      primary.options,
                    ),
                  );
            },
          ]
        : [
            ...quotaAwareAutoProfiles(
              account,
              (slug) => modelWithRoom(account, { ...input, model: slug }) !== null,
            ),
            () =>
              fallbackAutoProfile(
                account,
                (slug) => modelWithRoom(account, { ...input, model: slug }) !== null,
              ),
          ],
    ),
  );
  return choice === null
    ? undefined
    : {
        model: choice.model,
        providerInstanceId: choice.instanceId,
        options: choice.options ?? [],
      };
}

export function autoCoordinatorBriefInput(
  input: AutoCoordinatorContext & {
    readonly selection: ModelSelection;
    readonly quotaAware?: boolean;
  },
): Parameters<typeof autoCoordinatorInstructions>[0] {
  if (input.quotaAware === true) {
    const peers = orderProviderInstancesForFailover(
      input.settings.providerInstanceFailoverOrder,
      input.providers,
    )
      .filter(
        (account) =>
          account.driver !== input.driver &&
          providerConstraints(
            account,
            input.orchestrationCapableInstanceIds.has(account.instanceId),
          ).length === 0,
      )
      .flatMap((account) => {
        const profile = resolveQuotaAwareAutoProfile(
          account,
          (model) => automaticAccountEligibility(account, { ...input, model }).kind === "eligible",
        );
        return profile === null
          ? []
          : [
              {
                driver: account.driver,
                providerInstanceId: account.instanceId,
                model: profile.model,
                ...(profile.options === undefined ? {} : { options: profile.options }),
              },
            ];
      });
    return {
      driver: input.driver,
      model: input.selection.model,
      primary: input.selection,
      models: [],
      quotaPeers: peers,
    };
  }
  const others = autoCoordinatorAccounts(input);
  const own = input.providers.find(
    (provider) => provider.instanceId === input.selection.instanceId,
  );
  // The paired provider reviews first; any other enabled provider covers it when it cannot run.
  const paired = otherDriverOf(input.driver);
  const reviewDrivers = new Set([
    ...(paired === undefined ? [] : [paired]),
    ...otherDelegateAccounts(input).map((provider) => provider.driver),
  ]);
  const otherReviewer = [...reviewDrivers]
    .map((driver) => reviewerOn(input, driver))
    .find((reviewer) => reviewer !== undefined);
  const ownReviewer = reviewerOn(input, input.driver);
  const version = own?.version;
  const resolvedPrimary = effectiveAutoModeModelFor(
    input.settings,
    input.driver,
    own ? [own] : input.providers,
  ) ?? {
    model: input.selection.model,
    ...(input.selection.options === undefined ? {} : { options: input.selection.options }),
  };
  return {
    driver: input.driver,
    model: input.selection.model,
    primary: resolvedPrimary,
    canDelegate: input.orchestrationCapableInstanceIds.has(input.selection.instanceId),
    configuredWorkerRoles: DelegatedTaskRole.literals.filter(
      (role) => input.settings.delegatedTaskModelSelections[role] !== undefined,
    ),
    nativeClaudeEfforts:
      input.driver === "claudeAgent" &&
      !!version &&
      parseSemver(version) !== null &&
      compareSemverVersions(version, "2.1.292") >= 0
        ? CLAUDE_CODE_EFFORT_LEVELS
        : [],
    ...(otherReviewer === undefined ? {} : { otherReviewer }),
    ...(ownReviewer === undefined ? {} : { ownReviewer }),
    models:
      own?.models.filter(
        // An account-wide limit leaves these: the coordinator is running on this account now.
        (model) =>
          !model.isLegacy &&
          exhaustedModelUsageWindow(own, input.nowMs, model.slug) === undefined &&
          !modelScopeHolds(own, input, model.slug),
      ) ?? [],
    otherProviders: others.map((provider) => ({
      providerInstanceId: provider.instanceId,
      displayName: provider.displayName ?? provider.instanceId,
      driver: provider.driver,
      models: provider.models,
    })),
  };
}

export function ownedQuotaRoute(
  ownerId: RunId | undefined,
  current: Pick<OrchestrationV2Run, "ordinal" | "modelSelection">,
  runs: readonly Pick<OrchestrationV2Run, "id" | "ordinal" | "autoRoute">[],
) {
  const owner = ownerId && runs.find((candidate) => candidate.id === ownerId);
  return owner?.autoRoute &&
    owner.ordinal <= current.ordinal &&
    modelSelectionsEqual(owner.autoRoute.selection, current.modelSelection)
    ? owner.autoRoute
    : null;
}

export const readQuotaCoordinatorBrief = Effect.fn("AutoCoordinator.readBrief")(function* (input: {
  readonly routing: Pick<AccountRouting["Service"], "quotaCandidateContext"> | null;
  readonly driver: ProviderDriverKind;
  readonly selection: ModelSelection;
  readonly projectId: ProjectId;
  readonly requesterThreadId: ThreadId;
  readonly cwd: string | null;
  readonly runtimeMode: RuntimeMode;
  readonly registered: ReadonlySet<ProviderInstanceId>;
}) {
  const context = input.routing
    ? yield* input.routing
        .quotaCandidateContext({
          projectId: input.projectId,
          requesterThreadId: input.requesterThreadId,
          cwd: input.cwd,
          registered: input.registered,
          seats: [],
          acceptsAccount: (peer) =>
            peer.driver !== input.driver &&
            (!peer.supportedRuntimeModes?.length ||
              peer.supportedRuntimeModes.includes(input.runtimeMode)),
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.auto-brief.peer-catalog-unavailable", {
              cause,
            }).pipe(Effect.as(null)),
          ),
        )
    : null;
  return autoCoordinatorInstructions(
    context
      ? autoCoordinatorBriefInput({
          ...context,
          driver: input.driver,
          selection: input.selection,
          quotaAware: true,
          orchestrationCapableInstanceIds: context.executableInstanceIds,
        })
      : {
          driver: input.driver,
          model: input.selection.model,
          primary: input.selection,
          models: [],
          quotaPeers: [],
        },
  );
});
