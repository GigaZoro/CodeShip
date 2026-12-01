import { autoCoordinatorInstructions } from "@t3tools/provider-core/server/orchestrationInstructions";
import type { RunId, ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import {
  orderProviderInstancesForFailover,
  resolveQuotaAwareAutoProfile,
} from "@t3tools/shared/serverSettings";
import { providerConstraints } from "../provider/providerConstraints.ts";
import {
  automaticAccountEligibility,
  type AccountRouting,
  type AccountRoutingContext,
} from "./AccountRouting.ts";

type QuotaPeerContext = AccountRoutingContext & {
  readonly driver: ProviderDriverKind;
  readonly projectId: ProjectId;
  readonly orchestrationCapableInstanceIds: ReadonlySet<ProviderInstanceId>;
};

/** Each other provider's runnable account with its best built-in Auto profile, in failover order. */
export function quotaCoordinatorPeers(input: QuotaPeerContext) {
  return orderProviderInstancesForFailover(
    input.settings.providerInstanceFailoverOrder,
    input.providers,
  )
    .filter(
      (account) =>
        account.driver !== input.driver &&
        providerConstraints(account, input.orchestrationCapableInstanceIds.has(account.instanceId))
          .length === 0,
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
  return autoCoordinatorInstructions({
    model: input.selection.model,
    quotaPeers: context
      ? quotaCoordinatorPeers({
          ...context,
          driver: input.driver,
          orchestrationCapableInstanceIds: context.executableInstanceIds,
        })
      : [],
  });
});
