import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

export const autoQuotaRollout = Effect.map(HostProcess.Environment, (env) => {
  const mode = env.T3CODE_QUOTA_AWARE_AUTO;
  return mode === "canary" || mode === "shadow" ? mode : "off";
});
