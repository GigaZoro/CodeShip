import { WorkspaceFundingUnanswered } from "@t3tools/provider-core/server/errors";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";

type AutoProbe = "auto_catalog" | "credential_owner" | "workspace_funding";
type FundingProbe = WorkspaceFundingUnanswered["probe"];

/** Native error text can contain login details, environment values or workspace paths. */
export const autoProbeFailureReason = (
  cause: Cause.Cause<unknown>,
): WorkspaceFundingUnanswered["reason"] =>
  Cause.isTimeoutError(Cause.squash(cause))
    ? "timeout"
    : Cause.hasDies(cause)
      ? "defect"
      : "probe_failed";

const reportFailedProbe = (probe: AutoProbe | FundingProbe, cause: Cause.Cause<unknown>) => {
  if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
  const reason = autoProbeFailureReason(cause);
  return Effect.logWarning("provider.auto-probe-failed", { probe, reason }).pipe(Effect.as(reason));
};

export const recoverAutoProbe =
  <const A extends "unknown" | false | null>(probe: AutoProbe, fallback: A) =>
  (cause: Cause.Cause<unknown>): Effect.Effect<A> =>
    reportFailedProbe(probe, cause).pipe(Effect.as(fallback));

/** For a driver's funding check: only its caller knows whether no answer means a retry. */
export const unansweredFundingProbe =
  (probe: FundingProbe) =>
  (cause: Cause.Cause<unknown>): Effect.Effect<never, WorkspaceFundingUnanswered> =>
    reportFailedProbe(probe, cause).pipe(
      Effect.flatMap((reason) => Effect.fail(new WorkspaceFundingUnanswered({ probe, reason }))),
    );
