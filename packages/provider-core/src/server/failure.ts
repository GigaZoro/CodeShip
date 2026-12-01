import type {
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
  OrchestrationV2ProviderFailure as ProviderFailureSchema,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderFailureClass,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { redactSensitiveText, stripTerminalEscapes } from "@t3tools/shared/redaction";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";

import * as IdAllocator from "./IdAllocator.ts";
import type { ProviderAdapterFailureReason } from "./ProviderAdapter.ts";
import * as Schema from "effect/Schema";

export class ContextHandoffBudgetError extends Schema.TaggedError<ContextHandoffBudgetError>()(
  "ContextHandoffBudgetError",
  {},
) {
  override get message() {
    return "The request leaves too little context for a provider handoff. Shorten the request or use a larger-context model; the current request has not been truncated.";
  }
}

export class ContextHandoffBackgroundWorkError extends Schema.TaggedError<ContextHandoffBackgroundWorkError>()(
  "ContextHandoffBackgroundWorkError",
  {},
) {
  override get message() {
    return "The target provider still has background work running. Wait for it to finish or stop it before retrying the handoff.";
  }
}

/** The failure code of a turn a provider refused because this account's login cannot run the model. */
export const MODEL_NOT_SUPPORTED_FAILURE_CODE = "model_not_supported";

/** The failure code when a provider rejects or cannot apply a binding model option (e.g. effort) before sending a prompt. */
export const OPTION_NOT_SUPPORTED_FAILURE_CODE = "option_not_supported";

/**
 * Raised before any prompt is sent when a provider does not expose, rejects, or fails to apply
 * a binding option selection (such as an explicitly requested effort level like `xhigh`).
 */
export class ProviderOptionSelectionError extends Schema.TaggedError<ProviderOptionSelectionError>()(
  "ProviderOptionSelectionError",
  {
    model: Schema.String,
    optionId: Schema.String,
    value: Schema.String,
    reason: Schema.Literals(["missing_option", "unsupported_value", "rejected", "not_applied"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "missing_option":
        return `The provider did not expose option "${this.optionId}" required for "${this.optionId}=${this.value}" on model "${this.model}".`;
      case "unsupported_value":
        return `The model "${this.model}" does not support "${this.optionId}=${this.value}".`;
      case "rejected":
        return `The provider rejected "${this.optionId}=${this.value}" for model "${this.model}".`;
      case "not_applied":
        return `The provider did not apply "${this.optionId}=${this.value}" for model "${this.model}".`;
    }
  }
}

/**
 * True only when the error chain proves the provider rejected a requested model or binding option
 * strictly before a prompt was sent. Never matches timeouts or ambiguous transport errors.
 */
export function isConfirmedPreSendOptionOrModelRejection(cause: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = cause;
  for (let depth = 0; depth < 16 && current != null && !seen.has(current); depth++) {
    seen.add(current);
    if (Cause.isCause(current)) {
      current = Cause.squash(current);
      continue;
    }
    if (typeof current !== "object") break;
    const record = current as Record<string, unknown>;
    const tag = record._tag;
    if (tag === "ProviderStartStepTimeoutError" || tag === "AcpProcessExitedError") {
      return false;
    }
    if (
      tag === "ProviderOptionSelectionError" ||
      tag === "AcpModelSelectionError" ||
      tag === "CursorModelUnavailableError"
    ) {
      return true;
    }
    const failure = record.failure;
    if (isProviderFailure(failure)) {
      if (
        failure.code === OPTION_NOT_SUPPORTED_FAILURE_CODE ||
        failure.code === MODEL_NOT_SUPPORTED_FAILURE_CODE
      ) {
        return true;
      }
    }
    current = record.cause;
  }
  return false;
}

/** The words a model slug is matched by in a model-scoped hold: `gpt-6.2-astra` is `gpt_6_2_astra`. */
export function modelHoldScope(model: string): string {
  return model
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join("_");
}

export const MAX_PROVIDER_FAILURE_MESSAGE_LENGTH = 4_096;
const MAX_PROVIDER_FAILURE_CODE_LENGTH = 128;
const MAX_PROVIDER_FAILURE_DETAIL_LENGTH = 1_024;

const isProviderFailure = Schema.is(ProviderFailureSchema);

const DEFAULT_PROVIDER_FAILURE_MESSAGE = "Provider turn failed.";

const PROVIDER_FAILURE_CATEGORIES: Partial<
  Record<string, { readonly summary: string; readonly guidance: string }>
> = {
  ProviderAdapterTurnStartError: {
    summary: "The provider could not start this turn",
    guidance: "Retry the turn; if it keeps failing, check the provider setup and server logs.",
  },
  ProviderAdapterEventStreamError: {
    summary: "The provider event stream closed unexpectedly",
    guidance: "Retry the turn; if it keeps failing, check the provider and server logs.",
  },
  ProviderAdapterOpenSessionError: {
    summary: "The provider session could not be opened",
    guidance: "Check that the provider is installed and signed in, then retry the turn.",
  },
  ProviderAdapterResumeThreadError: {
    summary: "The provider conversation could not be resumed",
    guidance: "Retry the turn; if it keeps failing, check the provider and server logs.",
  },
};

const PROVIDER_FAILURE_REASONS: Record<ProviderAdapterFailureReason, string> = {
  previous_turn_active: "the previous turn is still running",
  attachment_unreadable: "an attachment could not be read",
  history_from_another_account: "its saved thinking belongs to another account",
};

/**
 * Walks a cause chain for curated text without reading arbitrary provider
 * defect text. `known` is the message of a domain error T3.CodeShip raised itself;
 * `category` is the generic message of the innermost provider wrapper seen.
 */
function curatedCauseMessages(cause: unknown): {
  readonly failure?: OrchestrationV2ProviderFailure;
  readonly known: string | undefined;
  readonly category: string | undefined;
  readonly reason?: string;
} {
  const seen = new Set<unknown>();
  let category: (typeof PROVIDER_FAILURE_CATEGORIES)[string];
  let reason: string | undefined;
  const categoryMessage = () => {
    if (category === undefined) return undefined;
    return reason
      ? `${category.summary}: ${reason}. ${category.guidance}`
      : `${category.summary}. ${category.guidance}`;
  };
  for (let depth = 0; depth < 16 && cause != null && !seen.has(cause); depth++) {
    seen.add(cause);
    try {
      if (Cause.isCause(cause)) {
        cause = Cause.squash(cause);
        continue;
      }
      if (typeof cause !== "object") break;
      const tag = (cause as Record<string, unknown>)._tag;
      switch (tag) {
        case "ProviderAdapterOpenSessionError": {
          const failure = (cause as Record<string, unknown>).failure;
          if (isProviderFailure(failure))
            return { known: failure.message, category: categoryMessage(), failure };
          break;
        }
        // A restricted review that cannot prove its isolation ends before the model sees anything.
        case "ReviewAssignmentRefusedError": {
          const failure = makeProviderFailure({
            message: stringField(cause, "message"),
            class: "permission_error",
            code: "restricted_review_refused",
            retryable: false,
          });
          return { known: failure.message, category: categoryMessage(), failure };
        }
        case "ContextHandoffBudgetError":
          return { known: new ContextHandoffBudgetError().message, category: categoryMessage() };
        case "ContextHandoffBackgroundWorkError":
          return {
            known: new ContextHandoffBackgroundWorkError().message,
            category: categoryMessage(),
          };
        case "ProviderOptionSelectionError": {
          const failure = makeProviderFailure({
            message: stringField(cause, "message"),
            class: "provider_error",
            code: OPTION_NOT_SUPPORTED_FAILURE_CODE,
            retryable: false,
          });
          return { known: failure.message, category: categoryMessage(), failure };
        }
        case "AcpModelSelectionError": {
          const failure = makeProviderFailure({
            message: stringField(cause, "message"),
            class: "provider_error",
            code: MODEL_NOT_SUPPORTED_FAILURE_CODE,
            retryable: false,
          });
          return { known: failure.message, category: categoryMessage(), failure };
        }
        // Setup errors carry text written for the user, never provider output.
        case "ProviderSetupError":
        case "ClaudeBackgroundWorkBlocksQueryReplacementError":
        case "ClaudeAppendSystemPromptFileError":
        case "ClaudeAppendSystemPromptMissingValueError":
        case "ClaudeUltracodeOverriddenError":
        case "ClaudeCodeStartupExitError":
        case "ClaudeTermsReviewRequiredError":
        case "ClaudeSettingsLaunchArgError":
        case "ClaudeProjectConfigRootError":
        case "ClaudeSettingsResolveError":
        case "ClaudeMcpRegistrationTimeoutError":
        case "CursorModelUnavailableError":
          return { known: stringField(cause, "message"), category: categoryMessage() };
        case "AcpProcessExitedError": {
          const exit = `provider process exited${processExitStatus(cause)}`;
          const stage = category === undefined ? `The ${exit}` : `${category.summary}: the ${exit}`;
          return {
            known: `${stage}. Check the server logs for the provider's output, then retry the turn.`,
            category: categoryMessage(),
          };
        }
        case "ContextHandoffDeliveryUncertainError":
          return {
            known:
              "T3.CodeShip could not confirm whether conversation history reached the provider. Retry the turn to recover the session.",
            category: categoryMessage(),
          };
        case "ProviderAdapterProtocolError": {
          const typedReason = (cause as Record<string, unknown>).reason;
          if (
            category !== undefined &&
            typeof typedReason === "string" &&
            Object.hasOwn(PROVIDER_FAILURE_REASONS, typedReason)
          ) {
            reason ??= PROVIDER_FAILURE_REASONS[typedReason as ProviderAdapterFailureReason];
          }
          break;
        }
      }
      if (typeof tag === "string" && Object.hasOwn(PROVIDER_FAILURE_CATEGORIES, tag)) {
        category = PROVIDER_FAILURE_CATEGORIES[tag];
        reason = undefined;
      }
      cause = (cause as Record<string, unknown>).cause;
    } catch {
      break;
    }
  }
  return { known: undefined, category: categoryMessage(), ...(reason ? { reason } : {}) };
}

// Only the structured status; stderr and the spawner cause can carry provider output.
function processExitStatus(exited: object): string {
  const { signal, code } = exited as Record<string, unknown>;
  if (typeof signal === "string" && /^SIG[A-Z0-9]{1,16}$/u.test(signal)) {
    return ` after signal ${signal}`;
  }
  return typeof code === "number" && Number.isSafeInteger(code) ? ` with code ${code}` : "";
}

/**
 * The curated message of a domain error in a failure's cause chain, if any.
 * Callers that pass their own `message` to `makeProviderFailure` check it
 * first, so a known reason is not hidden behind a wrapper's text.
 */
export function knownProviderFailureMessage(cause: unknown): string | undefined {
  return curatedCauseMessages(cause).known;
}

/** Whether a failure names its reason: a domain error, or a typed provider protocol reason. */
export function providerFailureExplained(cause: unknown): boolean {
  const curated = curatedCauseMessages(cause);
  return curated.known !== undefined || curated.reason !== undefined;
}

// Identifiers a provider error names itself by: an errno, a JSON-RPC method, an HTTP status.
const CAUSE_FACT_KEYS = ["method", "operation", "code", "status"] as const;
const CAUSE_FACT_TEXT = /^[A-Za-z][\w./-]{0,63}$/u;

/** Each error's tag with its structured facts, and the innermost message, of a cause chain. */
function describeCause(cause: unknown): {
  readonly links: ReadonlyArray<string>;
  readonly message: string | undefined;
} {
  const seen = new Set<unknown>();
  const links: Array<string> = [];
  let message: string | undefined;
  for (let depth = 0; depth < 16 && cause != null && !seen.has(cause); depth++) {
    seen.add(cause);
    try {
      if (Cause.isCause(cause)) {
        cause = Cause.squash(cause);
        continue;
      }
      if (typeof cause === "string") {
        message = cause.trim() || message;
        break;
      }
      if (typeof cause !== "object") break;
      const record = cause as Record<string, unknown>;
      const named =
        typeof record._tag === "string"
          ? record._tag
          : cause instanceof Error
            ? cause.name
            : undefined;
      // Anyone can name an error, so a name that is not an identifier could be the prompt.
      const name = named !== undefined && CAUSE_FACT_TEXT.test(named) ? named : undefined;
      // Its message repeats the process output, which can carry the prompt or credentials.
      const exited = record.stderr !== undefined;
      const facts = exited
        ? [`exited${processExitStatus(cause)}`]
        : CAUSE_FACT_KEYS.flatMap((key) => {
            const value = record[key];
            return (typeof value === "number" && Number.isSafeInteger(value)) ||
              (typeof value === "string" && CAUSE_FACT_TEXT.test(value))
              ? [`${key} ${value}`]
              : [];
          });
      const link = [name, facts.length === 0 ? undefined : `(${facts.join(", ")})`]
        .filter(Boolean)
        .join(" ");
      if (link !== "") links.push(link);
      if (exited) {
        message = undefined;
        break;
      }
      message = stringField(cause, "message")?.trim() || message;
      cause = record.cause;
    } catch {
      break;
    }
  }
  return { links, message };
}

function boundedDetail(text: string): string | undefined {
  return boundedText(text, MAX_PROVIDER_FAILURE_DETAIL_LENGTH).trim() || undefined;
}

// Message text can quote the prompt or a tool's private output, and stored failures sync to every client.
function providerFailureDetail(cause: unknown): string | undefined {
  return boundedDetail(describeCause(cause).links.join(" > "));
}

/**
 * The cause chain's tags and facts with its innermost message, redacted and bounded: for the server
 * log and for telling a lost connection apart, never for a stored failure.
 */
export function providerFailureDiagnostic(cause: unknown): string | undefined {
  const { links, message } = describeCause(cause);
  return boundedDetail([links.join(" > "), message].filter(Boolean).join(": "));
}

function stringField(value: unknown, key: "message" | "code"): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    const candidate = (value as Record<string, unknown>)[key];
    return typeof candidate === "string" ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function redactUrl(match: string): string {
  const trailing = /[),.;!?]+$/u.exec(match)?.[0] ?? "";
  const candidate = trailing.length === 0 ? match : match.slice(0, -trailing.length);
  try {
    const url = new URL(candidate);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return `${url.toString()}${trailing}`;
  } catch {
    return "[REDACTED_URL]";
  }
}

function replaceUnsafeControlCharacters(value: string): string {
  const sanitized: Array<string> = [];
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    sanitized.push(
      codePoint <= 0x08 ||
        (codePoint >= 0x0b && codePoint <= 0x0c) ||
        (codePoint >= 0x0e && codePoint <= 0x1f) ||
        codePoint === 0x7f
        ? " "
        : character,
    );
  }
  return sanitized.join("");
}

function redactProviderFailureText(value: string): string {
  // URLs are rebuilt only after redaction, which finds user info by the URL's own `@`.
  return redactSensitiveText(replaceUnsafeControlCharacters(stripTerminalEscapes(value)))
    .replace(/\bhttps?:\/\/[^\s<>"']+/giu, redactUrl)
    .replace(/\b(Basic)\s+[^\s,;]+/giu, "$1 [REDACTED]")
    .replace(
      /(["'][\w-]*(?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)["']\s*:\s*["'])[^"']*(["'])/giu,
      "$1[REDACTED]$2",
    )
    .replace(
      /((?<![\w-])[\w-]*(?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
      "$1[REDACTED]",
    )
    .trim();
}

function boundedText(value: string, maxLength: number): string {
  const redacted = redactProviderFailureText(value);
  if (redacted.length <= maxLength) return redacted;
  let end = Math.max(0, maxLength - 1);
  const finalCodeUnit = redacted.charCodeAt(end - 1);
  if (finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff) {
    end -= 1;
  }
  return `${redacted.slice(0, end)}…`;
}

// Socket and DNS failures, as Node, Rust and Go clients word them. A lost connection
// clears up on its own, so these turns resume once the network is back. TLS, certificate
// and proxy sign-in errors are left out: waiting does not fix them.
const CONNECTION_FAILURE_TEXT =
  /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ENETDOWN|ETIMEDOUT)\b|getaddrinfo|fetch failed|socket hang up|(?:socket|connection|connect) timed out|connection (?:reset|refused)|network is unreachable|error sending request/i;

/** The class of a provider-reported error: a lost connection, or the provider's own error. */
export function providerErrorClass(
  message: string | null | undefined,
): "transport_error" | "provider_error" {
  return message != null && CONNECTION_FAILURE_TEXT.test(message)
    ? "transport_error"
    : "provider_error";
}

export function makeProviderFailure(input: {
  readonly cause?: unknown;
  readonly message?: string | undefined;
  readonly code?: string | null | undefined;
  readonly class?: OrchestrationV2ProviderFailureClass;
  readonly retryable?: boolean | null;
  readonly resetAt?: string | null;
  readonly modelScope?: string | undefined;
  readonly detail?: string | undefined;
}): OrchestrationV2ProviderFailure {
  const curated = curatedCauseMessages(input.cause);
  if (curated.failure !== undefined)
    return makeProviderFailure({ ...curated.failure, resetAt: curated.failure.resetAt ?? null });
  const rawMessage =
    input.message ?? curated.known ?? curated.category ?? DEFAULT_PROVIDER_FAILURE_MESSAGE;
  // A caller that words the message keeps the cause out: it can carry another tool's private output.
  const detail =
    input.detail === undefined
      ? input.message === undefined && curated.known === undefined
        ? providerFailureDetail(input.cause)
        : undefined
      : boundedDetail(input.detail);
  const message = boundedText(rawMessage, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH);
  const rawCode = input.code ?? stringField(input.cause, "code") ?? null;
  const code =
    rawCode === null ? null : boundedText(rawCode, MAX_PROVIDER_FAILURE_CODE_LENGTH) || null;

  return {
    class: input.class ?? "unknown",
    message: message || DEFAULT_PROVIDER_FAILURE_MESSAGE,
    code,
    retryable: input.retryable ?? null,
    ...(input.modelScope === undefined ? {} : { modelScope: input.modelScope }),
    ...(detail === undefined ? {} : { detail }),
    ...(input.class === "usage_limit" &&
    input.resetAt != null &&
    Number.isFinite(Date.parse(input.resetAt))
      ? { resetAt: DateTime.formatIso(DateTime.makeUnsafe(input.resetAt)) }
      : {}),
  };
}

/** The agent did not start before it received the message, for a reason that waiting fixes. */
export function promptNotSentFailure(
  message: string | undefined,
  cause?: unknown,
): OrchestrationV2ProviderFailure {
  return makeProviderFailure({
    cause,
    message,
    class: "transport_error",
    code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
    retryable: true,
  });
}

export function makeProviderFailureTurnItem(input: {
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly nodeId: NodeId | null;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly itemOrdinal: number;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly retry?: OrchestrationV2ProviderRetry;
  readonly retryStartedAt?: DateTime.Utc;
  readonly occurredAt: DateTime.Utc;
}): Extract<OrchestrationV2TurnItem, { readonly type: "error" }> {
  return {
    id: IdAllocator.derive.turnItemFromProviderItem({
      driver: input.driver,
      nativeItemId: `terminal-failure:${input.providerTurnId}`,
    }),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.nodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.itemOrdinal,
    status: "failed",
    title: input.failure.class === "usage_limit" ? "Usage limit reached" : "Provider error",
    startedAt: input.retryStartedAt ?? input.occurredAt,
    completedAt: input.occurredAt,
    updatedAt: input.occurredAt,
    type: "error",
    failure: input.failure,
    ...(input.retry === undefined ? {} : { retry: input.retry }),
  };
}

export function makeProviderRetryTurnItem(input: {
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly nodeId: NodeId | null;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly itemOrdinal: number;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly retry: OrchestrationV2ProviderRetry;
  readonly status: Extract<
    OrchestrationV2TurnItem["status"],
    "running" | "completed" | "failed" | "interrupted" | "cancelled"
  >;
  readonly startedAt: DateTime.Utc;
  readonly updatedAt: DateTime.Utc;
}): Extract<OrchestrationV2TurnItem, { readonly type: "error" }> {
  const completed = input.status !== "running";
  let title = "Provider retry";
  if (input.status === "completed") {
    title = "Provider recovered";
  } else if (input.status === "failed") {
    title = input.failure.class === "usage_limit" ? "Usage limit reached" : "Provider error";
  } else if (input.status === "interrupted" || input.status === "cancelled") {
    title = "Provider retry stopped";
  }
  return {
    id: IdAllocator.derive.turnItemFromProviderItem({
      driver: input.driver,
      nativeItemId: `terminal-failure:${input.providerTurnId}`,
    }),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.nodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.itemOrdinal,
    status: input.status,
    title,
    startedAt: input.startedAt,
    completedAt: completed ? input.updatedAt : null,
    updatedAt: input.updatedAt,
    type: "error",
    failure: input.failure,
    retry: input.retry,
  };
}
