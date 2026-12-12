import { isLandingOrCheckRun, isLandingRun } from "../peer/ThreadIntent.ts";

export function requiredOperation(command: string) {
  if (isLandingRun(command)) return "landing";
  const marker =
    /^\s*(?:env\s+)?T3_REQUIRED_OPERATION=(migration|packaging|delivery|ci|post_sync|scheduled_final)(?=\s)/.exec(
      command,
    );
  return marker?.[1] ?? (isLandingOrCheckRun(command) ? "repository_gate" : null);
}
