import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { isPassiveThreadIntentTag } from "@t3tools/contracts/repoCap";

// A package-runner prefix (`pnpm exec`, `npx`) still runs the same check; missing it let the
// settle gate skip a passing `pnpm exec vp test` and judge an older failed run instead.
const CHECK_OR_TEST_COMMAND_PATTERN =
  /(?:^|[;&|()]\s*)(?:\w+=\S+\s+)*(?:timeout\s+\d+[smh]?\s+)?(?:(?:pnpm|npm|yarn|bun)\s+exec\s+|(?:npx|bunx|pnpm)\s+)?(?:vp\s+(?:run\s+(?:--filter(?:=|\s+)\S+\s+)?)?(?:build|test|typecheck|check[:-]?changed|check)|node\s+(?:--test|(?:\S*\/)?check-changed\.ts)|vitest|(?:pnpm|dotnet)\s+test)(?=[:\s;&|()]|$)/i;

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
