import {
  AuthDiagnosticsReadScope,
  sessionGrantsScope,
  type ServerConfig,
  type SessionGrantInput,
  type UsageAccessRequest,
  type UsageSummary,
} from "@t3tools/contracts";

import type { EnvironmentConnectionPresentation } from "../connection/presentation.ts";
import { msg, t, type Message } from "@t3tools/shared/i18n";

type UsageAccessInput = {
  readonly connection: Pick<EnvironmentConnectionPresentation, "phase" | "error">;
  readonly session: SessionGrantInput | null;
  readonly hasSessionError: boolean;
};

export function usageAccessMessage(input: UsageAccessInput) {
  if (input.hasSessionError) {
    return {
      canReadDiagnostics: false,
      isPending: false,
      error: msg("Could not check this connection's access to diagnostics and usage."),
    };
  }
  if (input.session === null) {
    // An attempt that already failed cannot block totals while it retries.
    const { phase, error } = input.connection;
    const isPending =
      error === null &&
      (phase === "connected" || phase === "connecting" || phase === "reconnecting");
    return {
      canReadDiagnostics: false,
      isPending,
      error: isPending ? null : msg("This environment is not connected."),
    };
  }
  const canReadDiagnostics = sessionGrantsScope(input.session, AuthDiagnosticsReadScope);
  return {
    canReadDiagnostics,
    isPending: false,
    error: canReadDiagnostics
      ? null
      : msg("This connection does not have access to diagnostics and usage."),
  };
}

export function resolveUsageAccess(
  input: UsageAccessInput,
  resolve: (message: Message) => string = t,
) {
  const access = usageAccessMessage(input);
  return { ...access, error: access.error === null ? null : resolve(access.error) };
}

/**
 * The agents a session can still answer for. A summary lists who was unanswered when its scan
 * began, and a first scan can run long, so it is checked against the live settings.
 */
export function unansweredUsageAccessRequests(input: {
  readonly canAnswer: boolean;
  readonly summary: Pick<UsageSummary, "accessRequests"> | null;
  /** Null until the environment's settings and provider list have loaded. */
  readonly config: Pick<ServerConfig, "settings" | "providers"> | null;
}): readonly UsageAccessRequest[] {
  const { config } = input;
  // An answer is saved by rewriting the instance from live settings, so nothing is asked before they load.
  if (!input.canAnswer || config === null) return [];
  return (input.summary?.accessRequests ?? []).filter(
    (request) =>
      config.settings.providerInstances[request.instanceId]?.usageAccess === undefined &&
      // An agent removed or turned off since the scan must not be saved back into settings.
      config.providers.some(
        (provider) => provider.instanceId === request.instanceId && provider.enabled,
      ),
  );
}

/** What usage access lets T3.CodeShip read for an agent, as the short note beside its switch. */
export function usageAccessReadsLabel(driver: string, resolve: typeof t = t): string {
  switch (driver) {
    case "claudeAgent":
    case "grok":
      return resolve(msg("Session history and sign-in"));
    case "opencode":
      return resolve(msg("Usage database and Go key"));
    case "antigravity":
      return resolve(msg("Conversation history"));
    case "cursor":
      return resolve(msg("Account usage from Cursor"));
    default:
      return resolve(msg("Session history"));
  }
}
