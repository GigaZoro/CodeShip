import type { ServerProviderFunding } from "@t3tools/contracts/model";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";

const CLAUDE_OVERAGE_ATTESTATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CLAUDE_OVERAGE_FUTURE_SKEW_MS = 2 * 60 * 1000;

// claudeFunding.test.ts checks these against the selectors the installed Claude Agent SDK reads.
const ALTERNATE_BACKEND_ENV_KEYS = new Set([
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_GATEWAY",
]);

// Each one hands Claude a credential, a credential source, a settings file, or a route other than
// the one checked.
const FORBIDDEN_AUTH_ENV_KEYS = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_UNIX_SOCKET",
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_IDENTITY_TOKEN",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "CLAUDE_CODE_API_BASE_URL",
  "CLAUDE_CODE_CUSTOM_OAUTH_URL",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
  "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
  "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
  "CLAUDE_CODE_HOST_CREDS_FILE",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
  "CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR",
  "CCR_AGENT_PROXY_TOKEN_FILE_DESCRIPTOR",
  // Reads cowork_settings.json in place of the settings.json CodeShip checks.
  "CLAUDE_CODE_USE_COWORK_PLUGINS",
]);

// Each one moves the folder or Keychain item Claude reads its login and settings from.
const CREDENTIAL_LOCATION_ENV_KEYS = new Set([
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "HOME",
  "USERPROFILE",
]);

const OVERRIDE_SENSITIVE_ENV_KEYS = new Set([
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
]);

const POLICY_DISABLED_OVERAGE_REASONS = new Set<string>([
  "org_level_disabled",
  "seat_tier_level_disabled",
  "member_level_disabled",
  "org_service_level_disabled",
  "overage_not_provisioned",
]);

const ZERO_LIMIT_OVERAGE_REASONS = new Set<string>([
  "seat_tier_zero_credit_limit",
  "group_zero_credit_limit",
  "member_zero_credit_limit",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNonEmptyEnvValue = (value: unknown): boolean =>
  typeof value === "string" ? value.trim().length > 0 : value !== undefined && value !== null;

export function allClaudeEnvEntriesMatch(
  env: Readonly<Record<string, unknown>>,
  upperKey: string,
  expectedValue: string,
): boolean {
  let matched = false;
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() !== upperKey) continue;
    if (value !== expectedValue) return false;
    matched = true;
  }
  return matched;
}

export function hasNonEmptyClaudeEnvEntry(
  env: Readonly<Record<string, unknown>>,
  upperKey: string,
): boolean {
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() !== upperKey) continue;
    // Untrimmed: whether Claude reads a blank token as a login is not ours to guess.
    if (value !== undefined && value !== null && value !== "") return true;
  }
  return false;
}

const readEnvValue = (env: Readonly<Record<string, unknown>>, upperKey: string): unknown => {
  if (env[upperKey] !== undefined) return env[upperKey];
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upperKey) return value;
  }
  return undefined;
};

/** The home CodeShip reads Claude's login and settings under, and the platform that names it. */
export interface ClaudeHost {
  readonly home: string;
  readonly platform: NodeJS.Platform;
}

// Claude normalizes its config folder to NFC and resolves a relative one, or a drive-less root,
// against its own working folder and drive; CodeShip reads it trimmed, against its own.
const isStableAbsolutePath = (value: string, platform: NodeJS.Platform) =>
  value === value.trim().normalize("NFC") &&
  (platform === "win32" ? /^[A-Za-z]:[\\/]/.test(value) : value.startsWith("/"));

// Claude reads these as spelled (POSIX names are case-sensitive); CodeShip reads them upper-case.
const movesClaudeCredentials = (
  env: Readonly<Record<string, unknown>>,
  key: string,
  upper: string,
  raw: unknown,
  host: ClaudeHost,
): boolean => {
  if (raw === undefined) return false;
  if (key !== upper || typeof raw !== "string") return true;
  switch (upper) {
    case "CLAUDE_CONFIG_DIR":
      return !isStableAbsolutePath(raw, host.platform);
    case "CLAUDE_SECURESTORAGE_CONFIG_DIR":
      // Set, even empty, it names the Keychain item Claude logs in from; the payer is read from
      // the item CLAUDE_CONFIG_DIR names.
      return raw !== (env.CLAUDE_CONFIG_DIR ?? "");
    default:
      return upper === (host.platform === "win32" ? "USERPROFILE" : "HOME") && raw !== host.home;
  }
};

/**
 * Rejects alternate backends, custom routes, other settings files, homes or Keychain items, and
 * every credential source but the allowed API key.
 */
export function hasUnsafeClaudeEnvironment(
  env: Readonly<Record<string, unknown>>,
  options: { readonly host: ClaudeHost; readonly allowedApiKey?: string },
): boolean {
  const allowedApiKey =
    options.allowedApiKey && options.allowedApiKey.trim().length > 0
      ? options.allowedApiKey
      : undefined;
  // Without a config folder both read the one under the home, which must then be as stable.
  if (
    env.CLAUDE_CONFIG_DIR === undefined &&
    !isStableAbsolutePath(options.host.home, options.host.platform)
  )
    return true;
  for (const [key, raw] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (ALTERNATE_BACKEND_ENV_KEYS.has(upper)) {
      if (raw === undefined || raw === null) continue;
      if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean") {
        return true;
      }
      const value = String(raw).trim().toLowerCase();
      if (value !== "" && value !== "0" && value !== "false") return true;
      continue;
    }
    if (upper === "ANTHROPIC_BASE_URL") {
      if (raw === undefined || raw === null) continue;
      if (typeof raw !== "string") return true;
      const trimmed = raw.trim();
      if (trimmed && URL.parse(trimmed)?.href !== "https://api.anthropic.com/") return true;
      continue;
    }
    if (CREDENTIAL_LOCATION_ENV_KEYS.has(upper)) {
      if (movesClaudeCredentials(env, key, upper, raw, options.host)) return true;
      continue;
    }
    if (upper === "ANTHROPIC_API_KEY" && allowedApiKey !== undefined) {
      if (raw !== allowedApiKey) return true;
      continue;
    }
    if (FORBIDDEN_AUTH_ENV_KEYS.has(upper) && isNonEmptyEnvValue(raw)) return true;
  }
  return false;
}

export function hasConflictingClaudeEnvOverride(
  launchEnv: NodeJS.ProcessEnv,
  overrides: Readonly<Record<string, unknown>>,
): boolean {
  for (const [key, value] of Object.entries(overrides)) {
    const upper = key.toUpperCase();
    if (!OVERRIDE_SENSITIVE_ENV_KEYS.has(upper)) continue;
    if (value !== undefined && String(value) !== readEnvValue(launchEnv, upper)) return true;
  }
  return false;
}

export function hasUnsafeClaudeSettingsTier(
  tier: Readonly<Record<string, unknown>>,
  workspaceId: string | undefined,
): boolean {
  if (tier.apiKeyHelper) return true;
  if (tier.forceLoginMethod && tier.forceLoginMethod !== "claudeai") return true;
  const org = tier.forceLoginOrgUUID;
  if (org !== undefined && org !== null && org !== "") {
    if (typeof org === "string") {
      if (!workspaceId || workspaceId !== org) return true;
    } else if (Array.isArray(org)) {
      if (org.length > 0 && (!workspaceId || !org.includes(workspaceId))) return true;
    } else {
      return true;
    }
  }
  return false;
}

/** Whether a read gave no plan usage; Claude also answers with limits it has but could not get. */
export const isClaudeUsageUnread = (usage: unknown): boolean =>
  usage === undefined ||
  (isRecord(usage) && usage.rate_limits_available === true && usage.rate_limits == null);

export function classifyClaudeUsageFunding(
  usage: unknown,
  streamedLimits?: ServerProviderUsageLimits,
  nowMs?: number,
): ServerProviderFunding {
  if (!isRecord(usage) || usage.rate_limits_available !== true) return "unknown";
  const limits = usage.rate_limits;
  if (!isRecord(limits)) return "unknown";
  const spend = limits.spend;
  if (spend != null) {
    if (!isRecord(spend) || typeof spend.enabled !== "boolean") return "unknown";
    if (spend.enabled === true) return "metered";
  }
  const extra = limits.extra_usage;
  if (!isRecord(extra) || typeof extra.is_enabled !== "boolean") return "unknown";
  if (extra.is_enabled === false) return "included";
  // A $0 monthly limit cannot bill extra usage while spend is disabled or absent, unless
  // recent streamed overage already tripped the mid-turn metered-overage guard.
  if (extra.monthly_limit === 0) {
    return streamedLimits !== undefined &&
      nowMs !== undefined &&
      hasFreshMeteredStreamedOverage(streamedLimits, nowMs)
      ? "metered"
      : "included";
  }
  return "metered";
}

const isZeroLimitPolicy = (overage: NonNullable<ServerProviderUsageLimits["overage"]>): boolean =>
  overage.status === "rejected" &&
  overage.inUse !== true &&
  overage.disabledReason !== undefined &&
  ZERO_LIMIT_OVERAGE_REASONS.has(overage.disabledReason);

const hasFreshOverageTimestamp = (observedAt: string | undefined, nowMs: number): boolean => {
  if (!observedAt) return false;
  const observedMs = Date.parse(observedAt);
  return (
    Number.isFinite(observedMs) &&
    observedMs <= nowMs + CLAUDE_OVERAGE_FUTURE_SKEW_MS &&
    nowMs - observedMs <= CLAUDE_OVERAGE_ATTESTATION_TTL_MS
  );
};

export function isClaudeOverageMetered(overage: ServerProviderUsageLimits["overage"]): boolean {
  if (!overage) return false;
  if (
    overage.inUse === true ||
    overage.status === "allowed" ||
    overage.status === "allowed_warning"
  )
    return true;
  return overage.enabled === true && !isZeroLimitPolicy(overage);
}

const hasFreshMeteredStreamedOverage = (
  limits: ServerProviderUsageLimits | undefined,
  nowMs: number,
): boolean =>
  isClaudeOverageMetered(limits?.overage) &&
  hasFreshOverageTimestamp(limits?.overageObservedAt, nowMs);

/**
 * Classifies setup-token funding from streamed overage telemetry. Only durable policy-disabled or
 * zero-limit rejections observed within the weekly attestation window can admit `"included"`.
 */
export function classifyClaudeStreamedOverageFunding(
  limits: ServerProviderUsageLimits | undefined,
  nowMs: number,
): ServerProviderFunding {
  const overage = limits?.overage;
  if (!overage) return "unknown";
  if (isClaudeOverageMetered(overage)) return "metered";
  const zeroLimit = isZeroLimitPolicy(overage);
  const policyDisabled =
    overage.status === "rejected" &&
    overage.inUse !== true &&
    overage.enabled !== true &&
    overage.disabledReason !== undefined &&
    POLICY_DISABLED_OVERAGE_REASONS.has(overage.disabledReason);
  if (!policyDisabled && !zeroLimit) return "unknown";
  return hasFreshOverageTimestamp(limits?.overageObservedAt, nowMs) ? "included" : "unknown";
}
