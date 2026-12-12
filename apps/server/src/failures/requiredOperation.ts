// @effect-diagnostics nodeBuiltinImport:off -- synchronous identity shared by command launch and the read-only capture audit.
import * as NodeCrypto from "node:crypto";
import { isLandingOrCheckRun, isLandingRun } from "../peer/ThreadIntent.ts";

export const landingAttemptRef = (taskId: string) =>
  NodeCrypto.createHash("sha256").update(taskId, "utf8").digest("hex");

export function requiredOperation(command: string) {
  if (isLandingRun(command)) return "landing";
  const marker =
    /^\s*(?:env\s+)?T3_REQUIRED_OPERATION=(migration|packaging|delivery|ci|post_sync|scheduled_final)(?=\s)/.exec(
      command,
    );
  return marker?.[1] ?? (isLandingOrCheckRun(command) ? "repository_gate" : null);
}
