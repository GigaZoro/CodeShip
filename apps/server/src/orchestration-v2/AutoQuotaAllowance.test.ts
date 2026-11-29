import * as DateTime from "effect/DateTime";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

import {
  evaluateAccountAllowance,
  evaluateUsableAllowances,
  providerEntitlementKey,
  type UsageAllowanceObservation,
} from "./AutoQuotaAllowance.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW_ISO = "2026-11-28T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const isoAfter = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW_MS + ms));

const PROJECT_ID = ProjectId.make("project:auto-quota-allowance");
const CODEX = ProviderDriverKind.make("codex");
const CLAUDE = ProviderDriverKind.make("claudeAgent");
const ANTIGRAVITY = ProviderDriverKind.make("antigravity");
const OPENCODE = ProviderDriverKind.make("opencode");
const LOCAL_INCLUDED = ProviderDriverKind.make("custom-included");

function makeProvider(
  instanceId: string,
  driver: ProviderDriverKind,
  modelSlug: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", funding: "included" },
    checkedAt: isoAfter(-MINUTE),
    models: [
      {
        slug: modelSlug,
        name: modelSlug,
        aliases: [],
        isCustom: false,
        capabilities: null,
        funding: "included",
      },
    ],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function makeSettings(providers: ReadonlyArray<ServerProvider>) {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: Object.fromEntries(
      providers.map((provider) => [
        provider.instanceId,
        { driver: provider.driver, enabled: true },
      ]),
    ),
  };
}

describe("AutoQuotaAllowance (AB#7419)", () => {
  it("combines overlapping blockers on one account by max end and finds the earliest credible recovery across accounts", () => {
    const account1 = makeProvider("claude_a", CLAUDE, "claude-opus-5-5", {
      auth: { status: "authenticated", funding: "included", email: "a@example.com" },
      usageLimits: {
        checkedAt: isoAfter(-MINUTE),
        windows: [
          {
            id: "five_hour",
            label: "5h",
            kind: "session",
            usedPercent: 100,
            resetsAt: isoAfter(20 * MINUTE),
          },
          {
            id: "seven_day",
            label: "Weekly",
            kind: "weekly",
            usedPercent: 100,
            resetsAt: isoAfter(4 * HOUR),
          },
        ],
      },
    });
    const account2 = makeProvider("claude_b", CLAUDE, "claude-opus-5-5", {
      auth: { status: "authenticated", funding: "included", email: "b@example.com" },
      usageLimits: {
        checkedAt: isoAfter(-MINUTE),
        windows: [
          {
            id: "five_hour",
            label: "5h",
            kind: "session",
            usedPercent: 100,
            resetsAt: isoAfter(40 * MINUTE),
          },
          {
            id: "seven_day",
            label: "Weekly",
            kind: "weekly",
            usedPercent: 30,
            resetsAt: isoAfter(48 * HOUR),
          },
        ],
      },
    });

    const result = evaluateUsableAllowances({
      providers: [account1, account2],
      modelForProvider: () => "claude-opus-5-5",
      settings: makeSettings([account1, account2]),
      projectId: PROJECT_ID,
      recordedLimits: new Map(),
      nowMs: NOW_MS,
    });

    const snap1 = result.accounts.find((a) => a.instanceId === account1.instanceId)!;
    assert.equal(snap1.usableNow, false);
    assert.deepEqual(snap1.recovery, {
      kind: "reported",
      atMs: NOW_MS + 4 * HOUR,
      resetsAt: isoAfter(4 * HOUR),
      timeToResetMs: 4 * HOUR,
      bindingBlockerId: "seven_day",
    });
    // The 20-minute window reset restores no usable work because the 4-hour blocker still holds.
    assert.equal(snap1.blockers.find((b) => b.id === "five_hour")?.restoresUsableWork, false);
    assert.equal(snap1.blockers.find((b) => b.id === "seven_day")?.restoresUsableWork, true);

    const snap2 = result.accounts.find((a) => a.instanceId === account2.instanceId)!;
    assert.deepEqual(snap2.recovery, {
      kind: "reported",
      atMs: NOW_MS + 40 * MINUTE,
      resetsAt: isoAfter(40 * MINUTE),
      timeToResetMs: 40 * MINUTE,
      bindingBlockerId: "five_hour",
    });

    assert.equal(result.overall.usableNow, false);
    assert.equal(result.overall.earliestReported?.instanceId, account2.instanceId);
    assert.equal(result.overall.earliestReported?.timeToResetMs, 40 * MINUTE);
    assert.equal(result.overall.earliestEstimated, null);
    assert.deepEqual(result.overall.unknownRecoveryAccountIds, []);
  });

  it("preserves reported, estimated, and unknown recovery times separately and flags resets that restore no usable work", () => {
    const reportedAccount = makeProvider("codex_reported", CODEX, "gpt-6.2-astra", {
      auth: { status: "authenticated", funding: "included", email: "reported@example.com" },
      usageLimits: {
        checkedAt: isoAfter(-MINUTE),
        windows: [
          {
            id: "five_hour",
            label: "5h",
            kind: "session",
            usedPercent: 100,
            resetsAt: isoAfter(50 * MINUTE),
          },
        ],
      },
    });
    const estimatedAccount = makeProvider("codex_estimated", CODEX, "gpt-6.2-astra", {
      auth: { status: "authenticated", funding: "included", email: "estimated@example.com" },
      usageLimits: {
        checkedAt: isoAfter(-MINUTE),
        windows: [
          {
            id: "five_hour",
            label: "5h",
            kind: "session",
            usedPercent: 20,
            windowDurationMins: 30,
          },
        ],
      },
    });
    const unknownAccount = makeProvider("codex_unknown", CODEX, "gpt-6.2-astra", {
      auth: { status: "authenticated", funding: "included", email: "unknown@example.com" },
      usageLimits: {
        checkedAt: isoAfter(-MINUTE),
        usageAllowed: false,
        windows: [],
      },
    });
    // Account with a 20m reported window PLUS an exhausted weekly window with unknown reset:
    // the 20m reset restores no usable work and must not become earliestReported.
    const noWorkRestoredAccount = makeProvider("claude_no_work", CLAUDE, "claude-opus-5-5", {
      auth: { status: "authenticated", funding: "included", email: "nowork@example.com" },
      usageLimits: {
        checkedAt: isoAfter(-MINUTE),
        windows: [
          {
            id: "5h",
            label: "5h",
            kind: "session",
            usedPercent: 100,
            resetsAt: isoAfter(20 * MINUTE),
          },
          {
            id: "weekly",
            label: "Weekly",
            kind: "weekly",
            usedPercent: 100,
          },
        ],
      },
    });

    const recordedLimits = new Map<
      ProviderInstanceId,
      ReadonlyArray<ProjectionStore.RecordedUsageLimit>
    >([
      [
        estimatedAccount.instanceId,
        [
          {
            refusedAt: isoAfter(-10 * MINUTE),
            resetAt: null,
          },
        ],
      ],
    ]);

    const result = evaluateUsableAllowances({
      providers: [reportedAccount, estimatedAccount, unknownAccount, noWorkRestoredAccount],
      modelForProvider: (p) => p.models[0]?.slug ?? null,
      settings: makeSettings([
        reportedAccount,
        estimatedAccount,
        unknownAccount,
        noWorkRestoredAccount,
      ]),
      projectId: PROJECT_ID,
      recordedLimits,
      nowMs: NOW_MS,
    });

    // Estimated refusal ends in 20m (30m windowDurationMins - 10m elapsed) — kept separate from reported 50m!
    assert.equal(result.overall.earliestReported?.instanceId, reportedAccount.instanceId);
    assert.equal(result.overall.earliestReported?.timeToResetMs, 50 * MINUTE);
    assert.equal(result.overall.earliestEstimated?.instanceId, estimatedAccount.instanceId);
    assert.equal(result.overall.earliestEstimated?.timeToResetMs, 20 * MINUTE);
    assert.equal(result.overall.earliestKnown?.kind, "estimated");
    assert.equal(result.overall.earliestKnown?.timeToResetMs, 20 * MINUTE);
    assert.deepEqual(result.overall.unknownRecoveryAccountIds, [
      unknownAccount.instanceId,
      noWorkRestoredAccount.instanceId,
    ]);
    const noWorkSnap = result.accounts.find(
      (account) => account.instanceId === noWorkRestoredAccount.instanceId,
    );
    assert.equal(
      noWorkSnap?.blockers.find((blocker) => blocker.id === "5h")?.restoresUsableWork,
      false,
    );
  });

  it("never pools fragmented accounts and never adds capacity or executability from duplicate local, remote, and hub sightings", () => {
    const execA = makeProvider("codex_exec_a", CODEX, "gpt-6.2-astra", {
      auth: { status: "authenticated", funding: "included", email: "shared@example.com" },
      usageLimits: {
        accountKey: "acct-shared",
        checkedAt: isoAfter(-2 * MINUTE),
        windows: [
          {
            id: "five_hour",
            label: "5h",
            kind: "session",
            usedPercent: 60,
            resetsAt: isoAfter(2 * HOUR),
          },
        ],
      },
    });
    const execB = makeProvider("codex_exec_b", CODEX, "gpt-6.2-astra", {
      auth: { status: "authenticated", funding: "included", email: "other@example.com" },
      usageLimits: {
        accountKey: "acct-other",
        checkedAt: isoAfter(-2 * MINUTE),
        windows: [
          {
            id: "five_hour",
            label: "5h",
            kind: "session",
            usedPercent: 60,
            resetsAt: isoAfter(2 * HOUR),
          },
        ],
      },
    });

    const observations: ReadonlyArray<UsageAllowanceObservation> = [
      // Duplicate local, remote, and hub sightings of execA's entitlement
      {
        source: "local",
        id: "local-mirror-a",
        driver: CODEX,
        email: "shared@example.com",
        usageLimits: execA.usageLimits,
      },
      {
        source: "remote",
        id: "remote-host-a",
        driver: CODEX,
        email: "shared@example.com",
        usageLimits: execA.usageLimits,
      },
      {
        source: "hub",
        id: "hub-cliproxy-a",
        driver: CODEX,
        email: "shared@example.com",
        usageLimits: execA.usageLimits,
      },
      // Observation-only account with 100% remaining that cannot execute work here
      {
        source: "hub",
        id: "hub-only-acct",
        driver: CLAUDE,
        email: "remote-only@example.com",
        usageLimits: {
          accountKey: "acct-remote-only",
          checkedAt: isoAfter(-MINUTE),
          windows: [
            {
              id: "five_hour",
              label: "5h",
              kind: "session",
              usedPercent: 0,
              resetsAt: isoAfter(5 * MINUTE),
            },
          ],
        },
      },
    ];

    const result = evaluateUsableAllowances({
      providers: [execA, execB],
      observations,
      modelForProvider: () => "gpt-6.2-astra",
      settings: makeSettings([execA, execB]),
      projectId: PROJECT_ID,
      recordedLimits: new Map(),
      nowMs: NOW_MS,
    });

    // Two distinct executable accounts each keep 40% remaining (never summed to 80%).
    assert.equal(result.accounts.length, 2);
    assert.deepEqual(
      result.accounts.map((a) => a.minRemainingPercent),
      [40, 40],
    );

    const sharedEntitlement = result.distinctEntitlements.find(
      (e) => e.entitlementKey === providerEntitlementKey(execA),
    )!;
    assert.equal(sharedEntitlement.sightingCount, 4);
    assert.deepEqual(sharedEntitlement.executableInstanceIds, [execA.instanceId]);
    assert.equal(sharedEntitlement.minRemainingPercent, 40);

    // Observation-only entitlement is tracked as non-executable and never usableNow.
    const remoteOnly = result.distinctEntitlements.find((e) => e.driver === CLAUDE)!;
    assert.deepEqual(remoteOnly.executableInstanceIds, []);
    assert.equal(remoteOnly.usableNow, false);
    assert.equal(result.byDriver.get(CLAUDE), undefined);
  });

  it("enforces actual provider permissions, funding, refusals, and usageAllowed overrides", () => {
    const blockedByProject = makeProvider("codex_proj_blocked", CODEX, "gpt-6.2-astra");
    const blockedByFunding = makeProvider("codex_unverified", CODEX, "gpt-6.2-astra", {
      auth: { status: "authenticated", funding: "unknown" },
      models: [
        {
          slug: "gpt-6.2-astra",
          name: "gpt-6.2-astra",
          aliases: [],
          isCustom: false,
          capabilities: null,
        },
      ],
    });
    const blockedByRefusal = makeProvider("claude_refused", CLAUDE, "claude-opus-5-5", {
      usageLimits: {
        checkedAt: isoAfter(-MINUTE),
        windows: [
          {
            id: "five_hour",
            label: "5h",
            kind: "session",
            usedPercent: 10,
            resetsAt: isoAfter(3 * HOUR),
          },
        ],
      },
    });
    const allowedOverride = makeProvider("codex_override", CODEX, "gpt-6.2-astra", {
      usageLimits: {
        checkedAt: isoAfter(-MINUTE),
        usageAllowed: true,
        windows: [
          {
            id: "five_hour",
            label: "5h",
            kind: "session",
            usedPercent: 100,
            resetsAt: isoAfter(2 * HOUR),
          },
        ],
      },
    });

    const settings = {
      ...makeSettings([blockedByProject, blockedByFunding, blockedByRefusal, allowedOverride]),
      projectSettingsOverrides: {
        [PROJECT_ID]: {
          providerInstances: {
            [blockedByProject.instanceId]: { enabled: false },
          },
        },
      },
    };
    const recordedLimits = new Map<
      ProviderInstanceId,
      ReadonlyArray<ProjectionStore.RecordedUsageLimit>
    >([
      [
        blockedByRefusal.instanceId,
        [
          {
            refusedAt: isoAfter(-5 * MINUTE),
            resetAt: isoAfter(35 * MINUTE),
            modelScope: "opus",
          },
        ],
      ],
    ]);

    const result = evaluateUsableAllowances({
      providers: [blockedByProject, blockedByFunding, blockedByRefusal, allowedOverride],
      modelForProvider: (p) => p.models[0]?.slug ?? null,
      settings,
      projectId: PROJECT_ID,
      recordedLimits,
      nowMs: NOW_MS,
    });

    assert.equal(
      result.accounts.find((a) => a.instanceId === blockedByProject.instanceId)?.eligibility,
      "account_unavailable",
    );
    assert.equal(
      result.accounts.find((a) => a.instanceId === blockedByFunding.instanceId)?.eligibility,
      "funding_unverified",
    );
    const refusedSnap = result.accounts.find((a) => a.instanceId === blockedByRefusal.instanceId)!;
    assert.equal(refusedSnap.eligibility, "usage_limited");
    assert.equal(refusedSnap.recovery.kind, "reported");
    if (refusedSnap.recovery.kind === "reported") {
      assert.equal(refusedSnap.recovery.timeToResetMs, 35 * MINUTE);
    }
    // Same account is NOT blocked for sonnet because the refusal is scoped to opus.
    const sonnetSnap = evaluateAccountAllowance(
      {
        ...blockedByRefusal,
        models: [
          {
            slug: "claude-sonnet-4-6",
            name: "Claude Sonnet 4.6",
            aliases: [],
            isCustom: false,
            capabilities: null,
            funding: "included",
          },
        ],
      },
      {
        settings,
        projectId: PROJECT_ID,
        model: "claude-sonnet-4-6",
        recordedLimits,
        nowMs: NOW_MS,
      },
    );
    assert.equal(sonnetSnap.usableNow, true);

    // usageAllowed: true overrides stale 100% account-wide bar.
    assert.equal(
      result.accounts.find((a) => a.instanceId === allowedOverride.instanceId)?.usableNow,
      true,
    );
  });

  it("handles 4+ providers, an unmetered included route, model-specific windows, and providers with no reset information", () => {
    const codexAccount = makeProvider("codex_1", CODEX, "gpt-6.2-astra", {
      usageLimits: {
        checkedAt: isoAfter(-MINUTE),
        windows: [
          {
            id: "five_hour",
            label: "5h",
            kind: "session",
            usedPercent: 45,
            resetsAt: isoAfter(2 * HOUR),
          },
        ],
      },
    });
    const claudeAccount = makeProvider("claude_1", CLAUDE, "claude-opus-5-5", {
      usageLimits: {
        checkedAt: isoAfter(-MINUTE),
        windows: [
          {
            id: "seven_day_opus",
            label: "Opus Weekly",
            kind: "weekly",
            usedPercent: 100,
            resetsAt: isoAfter(90 * MINUTE),
          },
          {
            id: "seven_day_sonnet",
            label: "Sonnet Weekly",
            kind: "weekly",
            usedPercent: 10,
            resetsAt: isoAfter(10 * HOUR),
          },
        ],
      },
    });
    const antigravityAccount = makeProvider("antigravity_1", ANTIGRAVITY, "gemini-4-neon", {
      usageLimits: {
        source: "antigravity-acp",
        checkedAt: isoAfter(-MINUTE),
        windows: [
          {
            id: "gemini-5h",
            label: "Gemini",
            kind: "session",
            scope: "gemini-default",
            usedPercent: 25,
            resetsAt: isoAfter(3 * HOUR),
          },
          {
            id: "3p-5h",
            label: "3P",
            kind: "session",
            scope: "third-party",
            usedPercent: 100,
            resetsAt: isoAfter(1 * HOUR),
          },
        ],
      },
    });
    // Provider #4: model-specific window with NO reset information (resetsAt omitted)
    const noResetWindow: ServerProviderUsageWindow = {
      id: "model_bucket",
      label: "Model bucket",
      kind: "other",
      scope: "model",
      model: "opencode/qwen-max",
      usedPercent: 35,
    };
    const opencodeNoReset = makeProvider("opencode_1", OPENCODE, "opencode/qwen-max", {
      usageLimits: {
        checkedAt: isoAfter(-MINUTE),
        windows: [noResetWindow],
      },
    });
    // Provider #5: unmetered included route (no rate windows, unsupported limits probe)
    const unmeteredIncluded = makeProvider("local_1", LOCAL_INCLUDED, "local-frontier", {
      usageLimits: {
        checkedAt: isoAfter(-MINUTE),
        windows: [],
        unavailable: { reason: "unsupported" },
      },
    });

    const providers = [
      codexAccount,
      claudeAccount,
      antigravityAccount,
      opencodeNoReset,
      unmeteredIncluded,
    ];
    const result = evaluateUsableAllowances({
      providers,
      modelForProvider: (p) => p.models[0]?.slug ?? null,
      settings: makeSettings(providers),
      projectId: PROJECT_ID,
      recordedLimits: new Map(),
      nowMs: NOW_MS,
    });

    assert.equal(result.byDriver.size, 5);

    // Claude Opus sees only seven_day_opus (blocked for 90m), ignoring seven_day_sonnet.
    const claudeSnap = result.accounts.find((a) => a.instanceId === claudeAccount.instanceId)!;
    assert.deepEqual(
      claudeSnap.windows.map((w) => w.id),
      ["seven_day_opus"],
    );
    assert.equal(claudeSnap.usableNow, false);
    assert.equal(result.byDriver.get(CLAUDE)?.earliestReported?.timeToResetMs, 90 * MINUTE);

    // Antigravity Gemini sees only gemini-5h (75% remaining), ignoring exhausted 3p-5h.
    const agSnap = result.accounts.find((a) => a.instanceId === antigravityAccount.instanceId)!;
    assert.deepEqual(
      agSnap.windows.map((w) => [w.id, w.remainingPercent]),
      [["gemini-5h", 75]],
    );
    assert.equal(agSnap.usableNow, true);

    // OpenCode window without reset info keeps 65% remaining and reset.kind === "unknown".
    const ocSnap = result.accounts.find((a) => a.instanceId === opencodeNoReset.instanceId)!;
    assert.equal(ocSnap.usableNow, true);
    assert.equal(ocSnap.minRemainingPercent, 65);
    assert.deepEqual(ocSnap.windows[0]?.reset, { kind: "unknown" });

    // Unmetered included route is usable now with meterStatus === "unmetered" and no synthetic windows.
    const unmeteredSnap = result.accounts.find(
      (a) => a.instanceId === unmeteredIncluded.instanceId,
    )!;
    assert.equal(unmeteredSnap.usableNow, true);
    assert.equal(unmeteredSnap.meterStatus, "unmetered");
    assert.equal(unmeteredSnap.minRemainingPercent, null);
    assert.deepEqual(unmeteredSnap.windows, []);

    assert.equal(result.usableAccounts.length, 4);
  });
});
