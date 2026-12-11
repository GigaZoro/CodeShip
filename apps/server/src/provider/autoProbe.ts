import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";

type AutoProbe =
  | "auto_catalog"
  | "active_account"
  | "credential_owner"
  | "workspace_funding"
  | "claude_workspace"
  | "codex_workspace"
  | "codex_client"
  | "codex_managed";

/** Native error text can contain login details, environment values or workspace paths. */
export const recoverAutoProbe =
  <const A extends "unknown" | false | null>(probe: AutoProbe, fallback: A) =>
  (cause: Cause.Cause<unknown>): Effect.Effect<A> => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
    const reason = Cause.isTimeoutError(Cause.squash(cause))
      ? "timeout"
      : Cause.hasDies(cause)
        ? "defect"
        : "probe_failed";
    return Effect.logWarning("provider.auto-probe-failed", { probe, reason }).pipe(
      Effect.as(fallback),
    );
  };
