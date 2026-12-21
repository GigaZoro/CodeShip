import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { AutoRouteDecision, OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { modelSelectionsEqual } from "@t3tools/shared/model";

type RouteOwner = Pick<OrchestrationV2Run, "id" | "ordinal" | "autoRoute">;

/** A decision belongs to the exact account, model and options it verified. Never use an
 * older owner to excuse a mismatched decision on this run. The provider checks it again
 * against the initialized workspace before sending a prompt. */
export function matchingAutoRoute(
  ownerId: RunId | undefined,
  current: {
    readonly ordinal: number;
    readonly modelSelection: ModelSelection;
    readonly autoRoute?: AutoRouteDecision | undefined;
  },
  runs: readonly RouteOwner[],
) {
  if (current.modelSelection.quotaAwareAuto === true) return null;
  const owner =
    ownerId === undefined ? undefined : runs.find((candidate) => candidate.id === ownerId);
  const route =
    current.autoRoute ?? (owner && owner.ordinal <= current.ordinal ? owner.autoRoute : undefined);
  return route &&
    route.selection.quotaAwareAuto !== true &&
    modelSelectionsEqual(route.selection, current.modelSelection)
    ? route
    : null;
}
