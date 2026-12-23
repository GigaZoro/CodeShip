import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  AutoRouteDecision,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { modelSelectionsEqual, pinnedModelSelection } from "@t3tools/shared/model";

type RouteOwner = Pick<OrchestrationV2Run, "id" | "ordinal" | "autoRoute">;

/** What Auto last decided for a started chat. Its latest run can be a background wake on an older
 * pick, so only the run that owns the decision may speak for the chat. */
export function autoOwnerSelection(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "modelSelection" | "latestRunId" | "latestRunModelSelection" | "autoRouteOwnerRunId"
  >,
): ModelSelection {
  const ownerIsLatest =
    thread.modelSelection.quotaAwareAuto === true &&
    thread.autoRouteOwnerRunId !== undefined &&
    thread.autoRouteOwnerRunId === thread.latestRunId;
  return pinnedModelSelection(
    (ownerIsLatest ? thread.latestRunModelSelection : undefined) ?? thread.modelSelection,
  );
}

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
