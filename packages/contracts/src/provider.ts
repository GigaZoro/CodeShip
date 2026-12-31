import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { IsoDateTime, ProviderThreadId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ChatAttachment,
} from "./chatAttachment.ts";
import { ModelCapabilities, ServerProviderFunding } from "./model.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { ProviderInteractionMode } from "./providerPolicy.ts";
import { SignInUrl } from "./providerSetup.ts";

export const ServerProviderModel = Schema.Struct({
  slug: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  /** Provider-reported model family when the executable slug is opaque. */
  nativeModelFamily: Schema.optionalKey(TrimmedNonEmptyString),
  shortName: Schema.optional(TrimmedNonEmptyString),
  subProvider: Schema.optional(TrimmedNonEmptyString),
  /** Overrides the account funding when the adapter can identify this model's payer separately. */
  funding: Schema.optionalKey(ServerProviderFunding),
  aliases: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  badge: Schema.optional(Schema.Literal("new")),
  isCustom: Schema.Boolean,
  isDefault: Schema.optional(Schema.Boolean),
  isLegacy: Schema.optional(Schema.Boolean),
  // False when the provider can run this model in sessions but not for
  // application text generation. Absent means supported.
  supportsTextGeneration: Schema.optional(Schema.Boolean),
  capabilities: Schema.NullOr(ModelCapabilities),
});
export type ServerProviderModel = typeof ServerProviderModel.Type;

export const PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS = 5 * 60_000;

export function isProviderWorkspaceSnapshotCurrent(
  snapshot: { readonly checkedAt: string },
  nowMs: number,
): boolean {
  return nowMs - Date.parse(snapshot.checkedAt) < PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS;
}

/** Unavailable snapshots must set installed and enabled false. */
export const ServerProviderAvailability = Schema.Literals(["available", "unavailable"]);
export type ServerProviderAvailability = typeof ServerProviderAvailability.Type;

export const ServerProviderCompatibilityStatus = Schema.Literals([
  "unknown",
  "supported",
  "graceful",
  "unsupported",
  "broken",
]);
export type ServerProviderCompatibilityStatus = typeof ServerProviderCompatibilityStatus.Type;

export const ServerProviderApiCredit = Schema.Struct({
  linkedPlanInstanceId: ProviderInstanceId,
  grantUsd: Schema.Number,
  cycleStart: IsoDateTime,
  cycleEnd: IsoDateTime,
  balanceState: Schema.Literals(["available", "exhausted", "unknown"]),
  checkedAt: IsoDateTime,
  exhaustedAt: Schema.optional(IsoDateTime),
  reason: Schema.optional(TrimmedNonEmptyString),
  spendUsd: Schema.NullOr(Schema.Number),
  estimatedRemainingUsd: Schema.NullOr(Schema.Number),
  spendSource: Schema.Literal("metered"),
  meteringStartedAt: IsoDateTime,
  unpricedUsage: Schema.Boolean,
  /** CodeShip stopped the account at its grant cap, whatever Anthropic would still accept. */
  grantStopped: Schema.optional(Schema.Literal(true)),
  /** Persistent charge lock. Neither a credit check nor a cycle rollover can release it. */
  chargeStopped: Schema.optionalKey(Schema.Literal(true)),
  /** No valid local confirmation for this grant, credential and cycle. */
  unattested: Schema.optionalKey(Schema.Literal(true)),
  billingConfirmedUntil: Schema.optionalKey(IsoDateTime),
  /** Why the metered account is stopped, independent of the plan login. */
  stopKind: Schema.optionalKey(
    Schema.Literals([
      "grant_reached",
      "provider_refused",
      "missing_usage",
      "pricing_unavailable",
      "meter_fault",
      "charge_reported",
    ]),
  ),
  /** Whether included API credits are enabled on this account; omitted means enabled. */
  enabled: Schema.optional(Schema.Boolean),
  /** Non-fatal configuration error for attached API credits; the subscription plan still runs. */
  configurationError: Schema.optional(TrimmedNonEmptyString),
});
export type ServerProviderApiCredit = typeof ServerProviderApiCredit.Type;

// Older readers discard the entire account on an unknown literal. Keep their
// existing unavailable-credit shape and distinguish it from a spent grant.
const CreditOnWire = Schema.Struct({
  ...ServerProviderApiCredit.fields,
  balanceUnknown: Schema.optionalKey(Schema.Literal(true)),
});
export const CompatibleServerProviderApiCredit = CreditOnWire.pipe(
  Schema.decodeTo(
    Schema.toType(ServerProviderApiCredit),
    SchemaTransformation.transform<ServerProviderApiCredit, typeof CreditOnWire.Type>({
      decode: ({ balanceUnknown, ...credit }) =>
        balanceUnknown ? { ...credit, balanceState: "unknown" } : credit,
      encode: (credit) =>
        credit.balanceState === "unknown"
          ? { ...credit, balanceState: "exhausted", balanceUnknown: true }
          : credit,
    }),
  ),
);

export const isProviderAvailable = (snapshot: {
  readonly availability?: ServerProviderAvailability | undefined;
}): boolean => snapshot.availability !== "unavailable";

/** Legacy producers omit this field and support text generation. */
export const isProviderTextGenerationCapable = (snapshot: {
  readonly supportsTextGeneration?: boolean | undefined;
}): boolean => snapshot.supportsTextGeneration !== false;

export class ServerProviderUpdateError extends Schema.TaggedError<ServerProviderUpdateError>()(
  "ServerProviderUpdateError",
  {
    provider: ProviderDriverKind,
    reason: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider update failed for ${this.provider}: ${this.reason}`;
  }
}

export const ProviderSendTurnInput = Schema.Struct({
  threadId: ThreadId,
  /** Internal recovery: permits empty turns only for adapters supporting promptless continuation. */
  continuation: Schema.optional(Schema.Boolean),
  input: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  ),
  attachments: Schema.optional(
    Schema.Array(ChatAttachment).check(
      Schema.makeFilter((attachments) => getProviderAttachmentLimitError(attachments) ?? true),
    ),
  ),
  modelSelection: Schema.optional(ModelSelection),
  interactionMode: Schema.optional(ProviderInteractionMode),
});
export type ProviderSendTurnInput = typeof ProviderSendTurnInput.Type;

export const ProviderUploadFeedbackInput = Schema.Struct({
  threadId: ThreadId,
  reason: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderUploadFeedbackInput = typeof ProviderUploadFeedbackInput.Type;

export const ProviderUploadFeedbackResult = Schema.Struct({
  feedbackId: TrimmedNonEmptyString,
});
export type ProviderUploadFeedbackResult = typeof ProviderUploadFeedbackResult.Type;

const McpServerName = TrimmedNonEmptyString.check(Schema.isMaxLength(256));

/** One of an agent's MCP servers, in the thread whose session asked for a sign-in. */
export const ProviderMcpSignInStartInput = Schema.Struct({
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
  server: McpServerName,
});
export type ProviderMcpSignInStartInput = typeof ProviderMcpSignInStartInput.Type;

export const ProviderMcpSignInStartResult = Schema.Struct({
  /** The page to approve the sign-in on; null when the server needs none any more. */
  authorizationUrl: Schema.NullOr(SignInUrl),
  /** The environment's time when it found the server already signed in. */
  signedInAt: Schema.NullOr(IsoDateTime),
});
export type ProviderMcpSignInStartResult = typeof ProviderMcpSignInStartResult.Type;

export const ProviderMcpSignInCompleteInput = Schema.Struct({
  ...ProviderMcpSignInStartInput.fields,
  /** The address the browser was sent to after approving, usually a localhost page. */
  callbackUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)),
});
export type ProviderMcpSignInCompleteInput = typeof ProviderMcpSignInCompleteInput.Type;

export const ProviderMcpSignInCompleteResult = Schema.Struct({
  /** The environment's time, so a later notice that needs a sign-in again offers one. */
  signedInAt: IsoDateTime,
});
export type ProviderMcpSignInCompleteResult = typeof ProviderMcpSignInCompleteResult.Type;

/** Safe to show: never carries the callback URL, codes or tokens. */
export class ProviderMcpSignInError extends Schema.TaggedError<ProviderMcpSignInError>()(
  "ProviderMcpSignInError",
  {
    server: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class ProviderUploadFeedbackError extends Schema.TaggedError<ProviderUploadFeedbackError>()(
  "ProviderUploadFeedbackError",
  {
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to upload feedback for thread ${this.threadId}.`;
  }
}

export const CLAUDE_OAUTH_TOKEN_PREFIX = "sk-ant-oat01-";
export const CLAUDE_OAUTH_TOKEN_MAX_LENGTH = 8192;
export const CLAUDE_OAUTH_TOKEN_PATTERN = /^sk-ant-oat01-[A-Za-z0-9_-]+$/;

export const SetClaudeOAuthTokenRequest = Schema.Struct({
  instanceId: Schema.String,
  token: Schema.RedactedFromValue(Schema.String),
  expiresAt: Schema.optionalKey(Schema.String),
});
export type SetClaudeOAuthTokenRequest = typeof SetClaudeOAuthTokenRequest.Type;

const SetClaudeOAuthTokenStatus = Schema.Literals(["installed", "unchanged"]);

export const SetClaudeOAuthTokenResult = Schema.Struct({
  instanceId: ProviderInstanceId,
  status: SetClaudeOAuthTokenStatus,
});
export type SetClaudeOAuthTokenResult = typeof SetClaudeOAuthTokenResult.Type;

export const ClaudeOAuthTokenInstanceStatus = Schema.Struct({
  instanceId: ProviderInstanceId,
  tokenSet: Schema.Boolean,
  fingerprintPrefix: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Schema.String),
});
export type ClaudeOAuthTokenInstanceStatus = typeof ClaudeOAuthTokenInstanceStatus.Type;

export const ClaudeOAuthTokenStatusResult = Schema.Struct({
  instances: Schema.Array(ClaudeOAuthTokenInstanceStatus),
});
export type ClaudeOAuthTokenStatusResult = typeof ClaudeOAuthTokenStatusResult.Type;

export class ClaudeOAuthTokenUnknownInstanceError extends Schema.TaggedError<ClaudeOAuthTokenUnknownInstanceError>()(
  "ClaudeOAuthTokenUnknownInstanceError",
  {
    instanceId: Schema.String,
  },
  { httpApiStatus: 404 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(ClaudeOAuthTokenUnknownInstanceError)(this, {
      status: 404,
    });
  }

  override get message(): string {
    return `Unknown provider instance '${this.instanceId}'.`;
  }
}

export class ClaudeOAuthTokenNotClaudeInstanceError extends Schema.TaggedError<ClaudeOAuthTokenNotClaudeInstanceError>()(
  "ClaudeOAuthTokenNotClaudeInstanceError",
  {
    instanceId: Schema.String,
    driver: ProviderDriverKind,
  },
  { httpApiStatus: 400 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(ClaudeOAuthTokenNotClaudeInstanceError)(this, {
      status: 400,
    });
  }

  override get message(): string {
    return `Provider instance '${this.instanceId}' uses driver '${this.driver}', not Claude.`;
  }
}

export class ClaudeOAuthTokenInvalidTokenError extends Schema.TaggedError<ClaudeOAuthTokenInvalidTokenError>()(
  "ClaudeOAuthTokenInvalidTokenError",
  {
    reason: Schema.Literals(["invalid_format", "too_long"]),
  },
  { httpApiStatus: 400 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(ClaudeOAuthTokenInvalidTokenError)(this, { status: 400 });
  }

  override get message(): string {
    return this.reason === "too_long"
      ? `Invalid Claude OAuth token: exceeds ${CLAUDE_OAUTH_TOKEN_MAX_LENGTH} characters.`
      : `Invalid Claude OAuth token: expected a token starting with '${CLAUDE_OAUTH_TOKEN_PREFIX}'.`;
  }
}

export class ClaudeOAuthTokenInvalidExpiresAtError extends Schema.TaggedError<ClaudeOAuthTokenInvalidExpiresAtError>()(
  "ClaudeOAuthTokenInvalidExpiresAtError",
  {
    reason: Schema.Literals(["malformed", "in_past"]),
  },
  { httpApiStatus: 400 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(ClaudeOAuthTokenInvalidExpiresAtError)(this, {
      status: 400,
    });
  }

  override get message(): string {
    return this.reason === "in_past"
      ? "Invalid expiresAt value: expiry date must be in the future."
      : "Invalid expiresAt value: expected an ISO-8601 date (YYYY-MM-DD) or timestamp.";
  }
}
