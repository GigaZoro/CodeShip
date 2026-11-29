import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { isPassiveThreadIntentTag } from "@t3tools/contracts/repoCap";

const LANDING_OR_CHECK_COMMAND_PATTERN = /landing-turn|check[:-]?changed|upstream-sync\.ts/i;

/** Matched without shell quotes and escapes, which split a name without changing what runs. */
export function isLandingOrCheckCommand(command: string): boolean {
  return LANDING_OR_CHECK_COMMAND_PATTERN.test(command.replace(/['"\\]/g, ""));
}

/** A thread that holds no repository slot, so it may not land or run check:changed either. */
export function isNonImplementationThread(
  thread: Pick<OrchestrationV2AppThread, "interactionMode" | "reviewAssignment" | "tags">,
): boolean {
  if (thread.interactionMode === "plan") return true;
  if (thread.reviewAssignment !== undefined) return true;
  return thread.tags?.some(isPassiveThreadIntentTag) === true;
}
