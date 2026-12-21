// @effect-diagnostics nodeBuiltinImport:off -- Reads the installed Claude Agent SDK bundle synchronously.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";

import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyClaudeStreamedOverageFunding,
  classifyClaudeUsageFunding,
  hasConflictingClaudeEnvOverride,
  hasNonEmptyClaudeEnvEntry,
  hasUnsafeClaudeEnvironment,
  hasUnsafeClaudeSettingsTier,
  isClaudeOverageMetered,
} from "./claudeFunding.ts";

const nowIso = "2026-12-13T12:00:00.000Z";
const nowMs = Date.parse(nowIso);
const host = { home: "/home/claude-payer", platform: "linux" } as const;

const limitsWith = (
  overage?: ServerProviderUsageLimits["overage"],
  overageObservedAt: string | null = nowIso,
): ServerProviderUsageLimits => ({
  checkedAt: nowIso,
  windows: [],
  ...(overage ? { overage } : {}),
  ...(overageObservedAt !== null ? { overageObservedAt } : {}),
});

describe("claudeFunding", () => {
  it("classifies live get_usage responses including $0 monthly caps and spend flags", () => {
    expect(classifyClaudeUsageFunding({ rate_limits_available: false, rate_limits: null })).toBe(
      "unknown",
    );
    expect(
      classifyClaudeUsageFunding({
        rate_limits_available: true,
        rate_limits: { extra_usage: { is_enabled: false, monthly_limit: null } },
      }),
    ).toBe("included");
    expect(
      classifyClaudeUsageFunding({
        rate_limits_available: true,
        rate_limits: {
          spend: { enabled: false },
          extra_usage: { is_enabled: true, monthly_limit: 0 },
        },
      }),
    ).toBe("included");
    expect(
      classifyClaudeUsageFunding({
        rate_limits_available: true,
        rate_limits: {
          spend: { enabled: true },
          extra_usage: { is_enabled: false, monthly_limit: 0 },
        },
      }),
    ).toBe("metered");
    expect(
      classifyClaudeUsageFunding({
        rate_limits_available: true,
        rate_limits: { extra_usage: { is_enabled: true, monthly_limit: 5000 } },
      }),
    ).toBe("metered");
    expect(
      classifyClaudeUsageFunding({
        rate_limits_available: true,
        rate_limits: { extra_usage: { is_enabled: true, monthly_limit: null } },
      }),
    ).toBe("metered");
    expect(
      classifyClaudeUsageFunding({
        rate_limits_available: true,
        rate_limits: { spend: { enabled: "yes" }, extra_usage: { is_enabled: false } },
      }),
    ).toBe("unknown");
    expect(
      classifyClaudeUsageFunding(
        {
          rate_limits_available: true,
          rate_limits: { extra_usage: { is_enabled: true, monthly_limit: 0 } },
        },
        limitsWith({ enabled: true, status: "rejected", disabledReason: "out_of_credits" }),
        nowMs,
      ),
    ).toBe("metered");
    expect(
      classifyClaudeUsageFunding(
        {
          rate_limits_available: true,
          rate_limits: { extra_usage: { is_enabled: true, monthly_limit: 0 } },
        },
        limitsWith(
          { enabled: true, status: "rejected", disabledReason: "out_of_credits" },
          DateTime.formatIso(DateTime.makeUnsafe(nowMs - 7 * 24 * 60 * 60 * 1000 - 1)),
        ),
        nowMs,
      ),
    ).toBe("included");
    expect(
      classifyClaudeUsageFunding(
        {
          rate_limits_available: true,
          rate_limits: { extra_usage: { is_enabled: false, monthly_limit: null } },
        },
        limitsWith({ status: "allowed", inUse: false }),
        nowMs,
      ),
    ).toBe("included");
  });

  it("admits only fresh policy-disabled or zero-limit streamed overage telemetry", () => {
    for (const disabledReason of [
      "org_level_disabled",
      "seat_tier_level_disabled",
      "member_level_disabled",
      "org_service_level_disabled",
      "overage_not_provisioned",
    ]) {
      expect(
        classifyClaudeStreamedOverageFunding(
          limitsWith({ status: "rejected", disabledReason, inUse: false }),
          nowMs,
        ),
      ).toBe("included");
    }
    for (const disabledReason of [
      "seat_tier_zero_credit_limit",
      "group_zero_credit_limit",
      "member_zero_credit_limit",
    ]) {
      expect(
        classifyClaudeStreamedOverageFunding(
          limitsWith({ enabled: true, status: "rejected", disabledReason, inUse: false }),
          nowMs,
        ),
      ).toBe("included");
    }
    for (const disabledReason of [
      "out_of_credits",
      "org_level_disabled_until",
      "no_limits_configured",
      "fetch_error",
      "unknown",
      undefined,
    ]) {
      expect(
        classifyClaudeStreamedOverageFunding(
          limitsWith({
            status: "rejected",
            ...(disabledReason ? { disabledReason } : {}),
            inUse: false,
          }),
          nowMs,
        ),
      ).toBe("unknown");
    }
    expect(
      classifyClaudeStreamedOverageFunding(
        limitsWith({ status: "rejected", disabledReason: "org_level_disabled", inUse: true }),
        nowMs,
      ),
    ).toBe("metered");
    expect(
      classifyClaudeStreamedOverageFunding(
        limitsWith({ enabled: true, status: "rejected", disabledReason: "out_of_credits" }),
        nowMs,
      ),
    ).toBe("metered");
    expect(
      classifyClaudeStreamedOverageFunding(
        limitsWith(
          { status: "rejected", disabledReason: "org_level_disabled", inUse: false },
          null,
        ),
        nowMs,
      ),
    ).toBe("unknown");
    expect(
      classifyClaudeStreamedOverageFunding(
        limitsWith(
          { status: "rejected", disabledReason: "org_level_disabled", inUse: false },
          "not-a-date",
        ),
        nowMs,
      ),
    ).toBe("unknown");
    expect(
      classifyClaudeStreamedOverageFunding(
        limitsWith(
          { status: "rejected", disabledReason: "org_level_disabled", inUse: false },
          DateTime.formatIso(DateTime.makeUnsafe(nowMs + 120_001)),
        ),
        nowMs,
      ),
    ).toBe("unknown");
    expect(
      classifyClaudeStreamedOverageFunding(
        limitsWith(
          { status: "rejected", disabledReason: "org_level_disabled", inUse: false },
          DateTime.formatIso(DateTime.makeUnsafe(nowMs - 7 * 24 * 60 * 60 * 1000)),
        ),
        nowMs,
      ),
    ).toBe("included");
    expect(
      classifyClaudeStreamedOverageFunding(
        limitsWith(
          { status: "rejected", disabledReason: "org_level_disabled", inUse: false },
          DateTime.formatIso(DateTime.makeUnsafe(nowMs - 7 * 24 * 60 * 60 * 1000 - 1)),
        ),
        nowMs,
      ),
    ).toBe("unknown");
    expect(isClaudeOverageMetered({ status: "allowed_warning", inUse: false })).toBe(true);
    expect(
      isClaudeOverageMetered({
        enabled: true,
        status: "rejected",
        disabledReason: "member_zero_credit_limit",
        inUse: false,
      }),
    ).toBe(false);
  });

  it("rejects alternate backends, conflicting overrides, and mismatched forceLoginOrgUUID", () => {
    expect(hasUnsafeClaudeEnvironment({ claude_code_use_bedrock: "1" }, { host })).toBe(true);
    expect(hasUnsafeClaudeEnvironment({ CLAUDE_CODE_USE_VERTEX: "true" }, { host })).toBe(true);
    expect(hasUnsafeClaudeEnvironment({ CLAUDE_CODE_USE_FOUNDRY: "yes" }, { host })).toBe(true);
    expect(
      hasUnsafeClaudeEnvironment(
        {
          CLAUDE_CODE_USE_BEDROCK: "0",
          CLAUDE_CODE_USE_VERTEX: "false",
          ANTHROPIC_BASE_URL: "https://api.anthropic.com",
        },
        { host },
      ),
    ).toBe(false);
    expect(hasUnsafeClaudeEnvironment({ anthropic_api_key: "sk-ant-test" }, { host })).toBe(true);
    expect(
      hasUnsafeClaudeEnvironment({ CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3" }, { host }),
    ).toBe(true);
    expect(
      hasConflictingClaudeEnvOverride(
        { CLAUDE_CODE_OAUTH_TOKEN: "tok-a" },
        { claude_code_oauth_token: "tok-b" },
      ),
    ).toBe(true);
    expect(
      hasConflictingClaudeEnvOverride(
        { CLAUDE_CODE_OAUTH_TOKEN: "tok-a" },
        { CLAUDE_CODE_OAUTH_TOKEN: "tok-a" },
      ),
    ).toBe(false);
    expect(hasUnsafeClaudeSettingsTier({ forceLoginOrgUUID: "org-a" }, undefined)).toBe(true);
    expect(hasUnsafeClaudeSettingsTier({ forceLoginOrgUUID: "org-a" }, "org-a")).toBe(false);
    expect(hasUnsafeClaudeSettingsTier({ forceLoginOrgUUID: ["org-a", "org-b"] }, "org-b")).toBe(
      false,
    );
    expect(hasUnsafeClaudeSettingsTier({ forceLoginOrgUUID: ["org-a"] }, "org-b")).toBe(true);
  });

  it.each([
    { name: "a blank-looking token", env: { CLAUDE_CODE_OAUTH_TOKEN: " " }, set: true },
    { name: "a lower-case key", env: { claude_code_oauth_token: "sk-ant-oat01-x" }, set: true },
    { name: "an empty token", env: { CLAUDE_CODE_OAUTH_TOKEN: "" }, set: false },
    { name: "no token", env: {}, set: false },
  ])("treats $name as a set CLAUDE_CODE_OAUTH_TOKEN: $set", ({ env, set }) => {
    expect(hasNonEmptyClaudeEnvEntry(env, "CLAUDE_CODE_OAUTH_TOKEN")).toBe(set);
  });

  it("allows only the exact authorized ANTHROPIC_API_KEY when allowedApiKey is specified", () => {
    const allowed = { host, allowedApiKey: "sk-ant-allowed" } as const;
    expect(hasUnsafeClaudeEnvironment({ ANTHROPIC_API_KEY: "sk-ant-allowed" }, allowed)).toBe(
      false,
    );
    expect(
      hasUnsafeClaudeEnvironment(
        {
          ANTHROPIC_API_KEY: "sk-ant-allowed",
          ANTHROPIC_BASE_URL: "https://api.anthropic.com",
        },
        allowed,
      ),
    ).toBe(false);
    expect(hasUnsafeClaudeEnvironment({ ANTHROPIC_API_KEY: "sk-ant-other" }, allowed)).toBe(true);
    expect(hasUnsafeClaudeEnvironment({ ANTHROPIC_API_KEY: "" }, allowed)).toBe(true);
    expect(
      hasUnsafeClaudeEnvironment(
        { ANTHROPIC_API_KEY: "sk-ant-allowed", anthropic_api_key: "sk-ant-evil" },
        allowed,
      ),
    ).toBe(true);
    expect(
      hasUnsafeClaudeEnvironment(
        { ANTHROPIC_API_KEY: "sk-ant-allowed", anthropic_api_key: "" },
        allowed,
      ),
    ).toBe(true);
    expect(
      hasUnsafeClaudeEnvironment(
        { ANTHROPIC_API_KEY: "sk-ant-allowed" },
        { host, allowedApiKey: "   " },
      ),
    ).toBe(true);
    expect(
      hasUnsafeClaudeEnvironment(
        { ANTHROPIC_API_KEY: "sk-ant-allowed", ANTHROPIC_AUTH_TOKEN: "bearer" },
        allowed,
      ),
    ).toBe(true);
    expect(
      hasUnsafeClaudeEnvironment(
        { ANTHROPIC_API_KEY: "sk-ant-allowed", ANTHROPIC_CUSTOM_HEADERS: "x-api-key: evil" },
        allowed,
      ),
    ).toBe(true);
    expect(
      hasUnsafeClaudeEnvironment(
        { ANTHROPIC_API_KEY: "sk-ant-allowed", CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3" },
        allowed,
      ),
    ).toBe(true);
    expect(
      hasUnsafeClaudeEnvironment(
        { ANTHROPIC_API_KEY: "sk-ant-allowed", CLAUDE_CODE_USE_BEDROCK: "1" },
        allowed,
      ),
    ).toBe(true);
    expect(
      hasUnsafeClaudeEnvironment(
        { ANTHROPIC_API_KEY: "sk-ant-allowed", ANTHROPIC_BASE_URL: "https://proxy.example" },
        allowed,
      ),
    ).toBe(true);
  });

  it.each([
    { key: "CLAUDE_CODE_USE_ANTHROPIC_AWS", value: "1" },
    { key: "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", value: "true" },
    { key: "CLAUDE_CODE_USE_MANTLE", value: "1" },
    { key: "claude_code_use_gateway", value: "1" },
    { key: "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", value: "0" },
    { key: "ANTHROPIC_UNIX_SOCKET", value: "/run/claude-proxy.sock" },
    { key: "ANTHROPIC_PROFILE", value: "work" },
    { key: "ANTHROPIC_IDENTITY_TOKEN", value: "federated-identity" },
    { key: "ANTHROPIC_IDENTITY_TOKEN_FILE", value: "/run/identity-token" },
    { key: "ANTHROPIC_FEDERATION_RULE_ID", value: "rule-1" },
    { key: "CLAUDE_CODE_API_BASE_URL", value: "https://proxy.example" },
    { key: "CLAUDE_CODE_CUSTOM_OAUTH_URL", value: "https://proxy.example" },
    { key: "CLAUDE_CODE_OAUTH_REFRESH_TOKEN", value: "refresh" },
    { key: "CLAUDE_CODE_SESSION_ACCESS_TOKEN", value: "access" },
    { key: "CLAUDE_CODE_HOST_AUTH_ENV_VAR", value: "HOST_TOKEN" },
    { key: "CLAUDE_CODE_HOST_CREDS_FILE", value: "/run/host-creds" },
    { key: "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", value: "3" },
    { key: "CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR", value: "3" },
    { key: "CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR", value: "3" },
    { key: "CCR_AGENT_PROXY_TOKEN_FILE_DESCRIPTOR", value: "3" },
    { key: "CLAUDE_CODE_USE_COWORK_PLUGINS", value: "1" },
  ])("refuses $key beside the allowed API key", ({ key, value }) => {
    expect(
      hasUnsafeClaudeEnvironment(
        { ANTHROPIC_API_KEY: "sk-ant-allowed", [key]: value },
        { host, allowedApiKey: "sk-ant-allowed" },
      ),
    ).toBe(true);
  });

  it.each([
    { store: "/claude-b", configDir: "/claude-a", unsafe: true },
    { store: "", configDir: "/claude-a", unsafe: true },
    { store: "/claude-b", configDir: undefined, unsafe: true },
    { store: "/claude-a", configDir: "/claude-a", unsafe: false },
    { store: "", configDir: undefined, unsafe: false },
  ])(
    "refuses Keychain folder '$store' beside config folder $configDir: $unsafe",
    ({ store, configDir, unsafe }) => {
      expect(
        hasUnsafeClaudeEnvironment(
          {
            CLAUDE_SECURESTORAGE_CONFIG_DIR: store,
            ...(configDir === undefined ? {} : { CLAUDE_CONFIG_DIR: configDir }),
          },
          { host },
        ),
      ).toBe(unsafe);
    },
  );

  it.each([
    {
      name: "a lower-case config folder beside the Keychain folder",
      env: { claude_config_dir: "/claude-b", CLAUDE_SECURESTORAGE_CONFIG_DIR: "/claude-b" },
    },
    {
      name: "a config and Keychain folder with a trailing space",
      env: { CLAUDE_CONFIG_DIR: "/claude-a ", CLAUDE_SECURESTORAGE_CONFIG_DIR: "/claude-a " },
    },
    { name: "an empty config folder", env: { CLAUDE_CONFIG_DIR: "" } },
    { name: "a blank config folder", env: { CLAUDE_CONFIG_DIR: "   " } },
    { name: "a relative config folder", env: { CLAUDE_CONFIG_DIR: "claude-a" } },
    { name: "a literal ~ config folder", env: { CLAUDE_CONFIG_DIR: "~/.claude" } },
    { name: "a decomposed config folder", env: { CLAUDE_CONFIG_DIR: "/cafe\u0301" } },
    { name: "a lower-case Keychain folder", env: { claude_securestorage_config_dir: "" } },
    { name: "another home", env: { HOME: "/alternate-user" } },
    { name: "a lower-case home", env: { home: host.home } },
    { name: "a home that is not text", env: { HOME: 1 } },
  ])("refuses $name, which moves the login or settings Claude reads", ({ env }) => {
    expect(hasUnsafeClaudeEnvironment(env, { host })).toBe(true);
  });

  it.each([
    { name: "the payer home", env: { HOME: host.home } },
    {
      name: "an absolute config folder beside the payer home",
      env: { HOME: host.home, CLAUDE_CONFIG_DIR: "/claude-a" },
    },
    { name: "a composed config folder", env: { CLAUDE_CONFIG_DIR: "/caf\u00e9" } },
    { name: "USERPROFILE outside Windows", env: { USERPROFILE: "C:\\Users\\other" } },
  ])("accepts $name", ({ env }) => {
    expect(hasUnsafeClaudeEnvironment(env, { host })).toBe(false);
  });

  it.each([
    { name: "the payer USERPROFILE", env: { USERPROFILE: "C:\\Users\\payer" }, unsafe: false },
    { name: "another USERPROFILE", env: { USERPROFILE: "C:\\Users\\other" }, unsafe: true },
    { name: "another HOME", env: { HOME: "/c/Users/other" }, unsafe: false },
    {
      name: "a config folder on a drive",
      env: { CLAUDE_CONFIG_DIR: "C:\\claude-a" },
      unsafe: false,
    },
    {
      name: "a config folder with no drive",
      env: { CLAUDE_CONFIG_DIR: "\\claude-a" },
      unsafe: true,
    },
    { name: "a POSIX config folder", env: { CLAUDE_CONFIG_DIR: "/claude-a" }, unsafe: true },
  ])("on Windows treats $name as unsafe: $unsafe", ({ env, unsafe }) => {
    const windows = { home: "C:\\Users\\payer", platform: "win32" } as const;
    expect(hasUnsafeClaudeEnvironment(env, { host: windows })).toBe(unsafe);
  });

  it.each([
    { name: "a decomposed", server: { home: "/home/cafe\u0301", platform: "linux" } },
    { name: "a relative", server: { home: "claude-payer", platform: "linux" } },
    { name: "an empty", server: { home: "", platform: "linux" } },
    { name: "a padded", server: { home: "/home/payer ", platform: "linux" } },
    { name: "a drive-less Windows", server: { home: "\\Users\\payer", platform: "win32" } },
  ] as const)("refuses $name server home when no config folder is set", ({ server }) => {
    expect(hasUnsafeClaudeEnvironment({}, { host: server })).toBe(true);
  });

  it("accepts a decomposed server home beside an absolute config folder", () => {
    const server = { home: "/home/cafe\u0301", platform: "linux" } as const;
    expect(hasUnsafeClaudeEnvironment({ CLAUDE_CONFIG_DIR: "/claude-a" }, { host: server })).toBe(
      false,
    );
  });

  it("refuses every backend, settings-file and credential selector the installed Claude Agent SDK reads", () => {
    const bundle = NodeFS.readFileSync(
      NodeModule.createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"),
      "utf8",
    );
    // Checked in the bundle: each only switches a tool on.
    const toolSwitches = new Set([
      "CLAUDE_CODE_USE_NATIVE_FILE_SEARCH",
      "CLAUDE_CODE_USE_POWERSHELL_TOOL",
    ]);
    const names = new Set(
      [...bundle.matchAll(/\b(?:CLAUDE_CODE_USE_[A-Z0-9_]+|[A-Z0-9_]+_FILE_DESCRIPTOR)\b/g)].map(
        ([name]) => name,
      ),
    );

    // A bundle that no longer names these must fail here, not pass with nothing checked.
    expect(names).toContain("CLAUDE_CODE_USE_GATEWAY");
    expect(names).toContain("CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR");
    expect(
      [...names].filter(
        (name) => !toolSwitches.has(name) && !hasUnsafeClaudeEnvironment({ [name]: "1" }, { host }),
      ),
    ).toEqual([]);
  });
});
