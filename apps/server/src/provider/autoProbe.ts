import { AutoStartAccountUnanswered } from "@t3tools/provider-core/server/failure";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const isUnanswered = Schema.is(AutoStartAccountUnanswered);

/**
 * Limits each check of the account a turn is about to start on. One can start the provider's CLI or
 * queue behind another refresh, which runs well past 10 seconds on a loaded machine, and a timeout
 * delays the turn to a retry.
 */
export const AUTO_START_CHECK_TIMEOUT = "60 seconds";

export type AutoProbe =
  | "auto_catalog"
  | "credential_owner"
  | "workspace_funding"
  | "claude_workspace"
  | "codex_workspace"
  | "codex_client"
  | "codex_managed";

/** Native error text can contain login details, environment values or workspace paths. */
export const autoProbeFailureReason = (cause: Cause.Cause<unknown>) =>
  Cause.isTimeoutError(Cause.squash(cause))
    ? ("timeout" as const)
    : Cause.hasDies(cause)
      ? ("defect" as const)
      : ("probe_failed" as const);

/** Fails a probe that did not finish, logging the one record of which probe it was and why. */
export const unansweredAutoProbe = (
  probe: AutoProbe,
  reason:
    | ReturnType<typeof autoProbeFailureReason>
    | "no_usage"
    | "no_owner"
    | "account_unready"
    | "login_refresh_cooldown"
    | "instance_replaced",
): Effect.Effect<never, AutoStartAccountUnanswered> =>
  Effect.logWarning("provider.auto-probe-failed", { probe, reason }).pipe(
    Effect.andThen(
      Effect.fail(
        new AutoStartAccountUnanswered({
          detail: `its ${probe} check gave no answer (${reason}).`,
        }),
      ),
    ),
  );

/** A probe that did not finish says nothing about the account, so no caller may read it as a "no". */
export const failAutoProbe =
  (probe: AutoProbe) =>
  (cause: Cause.Cause<unknown>): Effect.Effect<never, AutoStartAccountUnanswered> => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
    const error = Cause.squash(cause);
    // Probes nest, and the inner one already logged the reason.
    return isUnanswered(error)
      ? Effect.fail(error)
      : unansweredAutoProbe(probe, autoProbeFailureReason(cause));
  };
