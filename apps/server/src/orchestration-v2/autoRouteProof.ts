import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  AutoRouteDecision,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";

import type { OrchestratorV2 } from "./Orchestrator.ts";

type RouteOwner = Pick<OrchestrationV2Run, "id" | "ordinal" | "autoRoute">;

/** The selection `matchingAutoRoute` holds a thread's next Auto message to, or undefined when no
 * run on the thread proves one and the message needs a new route. The shell's `latestRun*` fields
 * cannot answer this: they skip a silent compaction, which can own the route. */
export const readAutoRouteOwnerSelection = Effect.fn("autoRouteProof.readAutoRouteOwnerSelection")(
  function* (
    threads: Pick<OrchestratorV2["Service"], "getThreadRecords">,
    thread: Pick<OrchestrationV2ThreadShell, "id" | "autoRouteOwnerRunId">,
  ) {
    const ownerId = thread.autoRouteOwnerRunId;
    if (ownerId === undefined) return undefined;
    const { runs } = yield* threads.getThreadRecords(thread.id, ["runs"], { runIds: [ownerId] });
    return runs.find((run) => run.id === ownerId)?.autoRoute?.selection;
  },
);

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
