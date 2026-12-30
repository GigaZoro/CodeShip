import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  AutoRouteDecision,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { modelSelectionsEqual, pinnedModelSelection } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";

import type { OrchestratorV2 } from "./Orchestrator.ts";
import { followsCurrentConversation } from "./QueuedRunOrder.ts";

type RouteOwner = Pick<OrchestrationV2Run, "id" | "ordinal" | "autoRoute">;

/** Whether an Auto message can stay on the thread's saved selection without a new route. An agent
 * that changes its own mode changes the saved options but not the route that proved them. */
export const holdsProvenAutoRoute = Effect.fn("autoRouteProof.holdsProvenAutoRoute")(function* (
  threads: Pick<OrchestratorV2["Service"], "getThreadRecords">,
  thread: Pick<OrchestrationV2ThreadShell, "id" | "autoRouteOwnerRunId" | "modelSelection">,
) {
  const ownerId = thread.autoRouteOwnerRunId;
  if (ownerId === undefined) return false;
  const { runs } = yield* threads.getThreadRecords(thread.id, ["runs"], { runIds: [ownerId] });
  const nextMessage = {
    ordinal: Number.MAX_SAFE_INTEGER,
    modelSelection: pinnedModelSelection(thread.modelSelection),
  };
  return matchingAutoRoute(ownerId, nextMessage, runs) !== null;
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

/** The decision a run that has none of its own shares with its chat. The options and the review its
 * owner asked for stay the owner's; its constraints hold for all later work in the chat. */
export function inheritedAutoRoute(
  ownerId: RunId | undefined,
  run: { readonly ordinal: number; readonly modelSelection: ModelSelection },
  runs: readonly RouteOwner[],
): AutoRouteDecision | undefined {
  const { ordinal, modelSelection } = run;
  const route = matchingAutoRoute(ownerId, { ordinal, modelSelection }, runs);
  if (route === null) return undefined;
  const { requiredOptions: _options, reviewOfInstanceId: _review, ...shared } = route;
  return shared;
}

/** A run that waits in the queue, or returns to it, with the decision it shares with its chat. On its
 * own, the model it holds would read as one its message named. */
export function withChatRoute(
  thread: Pick<OrchestrationV2AppThread, "autoRouteOwnerRunId">,
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage | undefined,
  runs: readonly RouteOwner[],
): OrchestrationV2Run {
  if (run.autoRoute !== undefined || followsCurrentConversation(message)) return run;
  const autoRoute = inheritedAutoRoute(thread.autoRouteOwnerRunId, run, runs);
  return autoRoute === undefined ? run : { ...run, autoRoute };
}
