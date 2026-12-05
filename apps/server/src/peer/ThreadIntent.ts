import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { isPassiveThreadIntentTag, passiveIntentOfTag } from "@t3tools/contracts/repoCap";

const CHECK_OR_TEST_COMMAND_PATTERN =
  /(?:^|[;&|()]\s*)(?:\w+=\S+\s+)*(?:timeout\s+\d+[smh]?\s+)?(?:vp\s+(?:run\s+(?:--filter(?:=|\s+)\S+\s+)?)?(?:build|test|typecheck|check[:-]?changed|check)|node\s+(?:--test|(?:\S*\/)?check-changed\.ts)|(?:npx\s+)?vitest|(?:pnpm|dotnet)\s+test)(?=[:\s;&|()]|$)/i;

export function isCheckOrTestCommand(command: string): boolean {
  return CHECK_OR_TEST_COMMAND_PATTERN.test(command.trim().replace(/['"\\]/g, ""));
}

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

export function isReviewThread(
  thread: Pick<OrchestrationV2AppThread, "reviewAssignment" | "tags">,
): boolean {
  return (
    thread.reviewAssignment !== undefined ||
    thread.tags?.some((tag) => passiveIntentOfTag(tag) === "review") === true
  );
}
