import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { CodexAppServerRequestError } from "effect-codex-app-server/errors";
import { codexSignedOutFailure, isCodexLoginRejected } from "./CodexLoginRejected.ts";

export const CODEX_WORKSPACE_ROUTING_FAILURE_CODE = "codex_workspace_routing_unavailable";

const DISCOVERY = /\bworkspace routing discovery\b/i;
const isRequestError = Schema.is(CodexAppServerRequestError);
const PERMANENT =
  /\b(?:unauthori[sz]ed|forbidden|not found|access denied|permission denied|no longer (?:exists|available)|(?:workspace|project) (?:is )?(?:gone|deleted))\b|\b(?:400|401|402|403|404|405|410|422|432|451)\b/i;
const NETWORK =
  /\b(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT)\b|\b(?:dns|network (?:is )?unreachable|connection (?:refused|reset)|error sending request|(?:server|service) (?:is )?starting|temporarily unavailable|50[234])\b/i;

export function codexWorkspaceRoutingPermanent(
  message: string | null | undefined,
  details?: string | null,
  status?: number | null,
): "permission_error" | "validation_error" | undefined {
  const text = `${message ?? ""}\n${details ?? ""}`;
  if (/\bselected workspace missing from routing discovery\b/i.test(text))
    return "validation_error";
  if (!DISCOVERY.test(text)) return;
  if (
    status === 401 ||
    status === 403 ||
    /\b(?:401|403|forbidden|unauthori[sz]ed|access denied|permission denied)\b/i.test(text)
  )
    return "permission_error";
  if (
    PERMANENT.test(text) ||
    (status != null && status >= 400 && status < 500 && status !== 408 && status !== 429)
  )
    return "validation_error";
}

export function codexWorkspaceRoutingRequest(error: unknown) {
  if (!isRequestError(error) || error.operation !== "receive-response") return;
  const details =
    Predicate.hasProperty(error.data, "additionalDetails") &&
    typeof error.data.additionalDetails === "string"
      ? error.data.additionalDetails
      : undefined;
  const status =
    Predicate.hasProperty(error.data, "httpStatusCode") &&
    typeof error.data.httpStatusCode === "number"
      ? error.data.httpStatusCode
      : undefined;
  return { message: error.errorMessage, details, status };
}

export function codexWorkspaceRoutingRetryCause(
  message: string | null | undefined,
  details?: string | null,
  status?: number | null,
): "discovery_failed" | "discovery_timeout" | "discovery_unreachable" | undefined {
  const text = `${message ?? ""}\n${details ?? ""}`;
  if (!DISCOVERY.test(text) || PERMANENT.test(text)) return;
  if (status != null && ![408, 500, 502, 503, 504].includes(status)) return;
  if (status === 408 || /\b(?:timed out|timeout)\b/i.test(text)) return "discovery_timeout";
  if (status != null || NETWORK.test(text)) return "discovery_unreachable";
  // Codex can drop the underlying transport error from the terminal frame.
  if (/^workspace routing discovery failed[.!]?$/i.test(text.trim())) return "discovery_failed";
}

/** A JSON-RPC rejection confirms the request ended before starting its turn. */
export function codexWorkspaceRoutingReplyFailure(
  error: unknown,
): OrchestrationV2ProviderFailure | undefined {
  for (let depth = 0; depth < 16 && Predicate.isObject(error); depth++) {
    const reply = codexWorkspaceRoutingRequest(error);
    if (reply !== undefined) {
      const { message, details, status } = reply;
      if (
        isCodexLoginRejected({ message, additionalDetails: details ?? null }) ||
        (status === 401 && DISCOVERY.test(message))
      )
        return codexSignedOutFailure();
      const permanent = codexWorkspaceRoutingPermanent(message, details, status);
      if (permanent !== undefined)
        return {
          class: permanent,
          message:
            permanent === "permission_error"
              ? "Codex workspace routing discovery was denied. Check workspace access."
              : "Codex workspace routing discovery could not find or use this workspace.",
          code: null,
          retryable: false,
        };
      const cause = codexWorkspaceRoutingRetryCause(message, details, status);
      if (cause !== undefined)
        return {
          class: "transport_error",
          message: "Codex workspace routing discovery failed.",
          detail: cause,
          code: CODEX_WORKSPACE_ROUTING_FAILURE_CODE,
          retryable: true,
        };
      return;
    }
    error = error.cause;
  }
}
export const isCodexWorkspaceRoutingFailure = (failure: OrchestrationV2ProviderFailure | null) =>
  failure?.class === "transport_error" && failure.code === CODEX_WORKSPACE_ROUTING_FAILURE_CODE;
