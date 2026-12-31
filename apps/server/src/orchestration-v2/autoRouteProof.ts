import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  AutoRouteDecision,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { modelSelectionsEqual, pinnedModelSelection } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";

import type { OrchestratorV2 } from "./Orchestrator.ts";

type RouteOwner = Pick<OrchestrationV2Run, "id" | "ordinal" | "autoRoute">;

/** The route a thread's saved selection came from, if that route proved it: an Auto message can
 * then stay on the selection without a new one. An agent that changes its own mode changes the
 * saved options but not the route that proved them. */
export const provenAutoRoute = Effect.fn("autoRouteProof.provenAutoRoute")(function* (
  threads: Pick<OrchestratorV2["Service"], "getThreadRecords">,
  thread: Pick<OrchestrationV2ThreadShell, "id" | "autoRouteOwnerRunId" | "modelSelection">,
) {
  const ownerId = thread.autoRouteOwnerRunId;
  if (ownerId === undefined) return null;
  const { runs } = yield* threads.getThreadRecords(thread.id, ["runs"], { runIds: [ownerId] });
  const nextMessage = {
    ordinal: Number.MAX_SAFE_INTEGER,
    modelSelection: pinnedModelSelection(thread.modelSelection),
  };
  return matchingAutoRoute(ownerId, nextMessage, runs);
});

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
