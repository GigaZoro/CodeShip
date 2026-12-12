import { isLandingOrCheckRun } from "../peer/ThreadIntent.ts";

export function requiredOperation(command: string) {
  // The lander owns its terminal receipt across rebase and pre-push.
  if (/\blanding-turn\.cjs["']?\s+land(?:-rebased)?(?=[\s;&|]|$)/i.test(command)) return null;
  const marker =
    /^\s*(?:env\s+)?T3_REQUIRED_OPERATION=(migration|packaging|delivery|ci|post_sync|scheduled_final)(?=\s)/.exec(
      command,
    );
  return marker?.[1] ?? (isLandingOrCheckRun(command) ? "repository_gate" : null);
}
