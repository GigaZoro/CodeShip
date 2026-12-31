import type { ApiCreditUsageRow } from "@t3tools/contracts/apiCreditUsage";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import {
  apiCreditBillingAction,
  apiCreditBillingReview,
  apiCreditCheckBlocker,
  formatApiCreditAmount,
  formatApiCreditTotal,
  summarizeApiCredits,
  summarizeProviderApiCredit,
} from "./apiCredits.ts";

const NOW_ISO = "2026-11-30T00:00:00.000Z";
const NOW = Date.parse(NOW_ISO);

const plan = (
  id: string,
  accounts: ReadonlyArray<{
    id: string;
    cycleEnd: string;
    remaining: number | null;
    spend?: number | null;
    exhausted?: boolean;
  }>,
): ApiCreditUsageRow => ({
  planInstanceId: ProviderInstanceId.make(id),
  planName: id,
  suggestedGrantUsd: 100,
  apiAccounts: accounts.map((account) => ({
    instanceId: ProviderInstanceId.make(account.id),
    displayName: account.id,
    credit: {
      linkedPlanInstanceId: ProviderInstanceId.make(id),
      grantUsd: 200,
      cycleStart: "2026-11-01T00:00:00.000Z",
      cycleEnd: account.cycleEnd,
      billingConfirmedUntil: account.cycleEnd,
      checkedAt: "2026-11-19T00:00:00.000Z",
      meteringStartedAt: "2026-11-01T00:00:00.000Z",
      balanceState: account.exhausted ? "exhausted" : "available",
      spendUsd:
        account.spend !== undefined
          ? account.spend
          : account.remaining === null
            ? null
            : 200 - account.remaining,
      estimatedRemainingUsd: account.remaining,
      spendSource: "metered",
      unpricedUsage: account.remaining === null,
    },
  })),
});

it("excludes an unconfirmed key and a charge stop even when the raw amount is available", () => {
  const row = plan("sample", [{ id: "api", cycleEnd: "2026-12-15T00:00:00Z", remaining: 125 }]);
  const account = row.apiAccounts[0]!;
  for (const [state, guard] of [
    ["unattested", { unattested: true, enabled: false }],
    ["charge_stopped", { chargeStopped: true, unattested: true, enabled: false }],
    ["unpriced", { unpricedUsage: true }],
    ["unpriced", { spendUsd: null }],
    ["unpriced", { spendUsd: -1 }],
    ["unpriced", { spendUsd: Number.NaN }],
    ["unpriced", { spendUsd: Number.POSITIVE_INFINITY }],
    ["spent", { stopKind: "grant_reached" }],
    ["spent", { stopKind: "provider_refused" }],
  ] as const) {
    const credit = { ...account.credit, ...guard };
    const summary = summarizeApiCredits([{ ...row, apiAccounts: [{ ...account, credit }] }], NOW);
    expect(summary.accounts[0]?.state).toBe(state);
    expect(summarizeProviderApiCredit(credit, NOW).state).toBe(state);
    if (state === "unpriced" && "spendUsd" in guard) {
      expect(formatApiCreditAmount(summary.accounts[0]!)).toBe("Unknown cost");
    }
    expect(summary.next).toBeNull();
    expect(summary.usableGrantUsd).toBe(0);
  }
});

it("distinguishes a provider snapshot without an estimate from an unsafe credit check", () => {
  const row = plan("sample", [{ id: "api", cycleEnd: "2026-12-26T00:00:00Z", remaining: 125 }]);
  const credit = { ...row.apiAccounts[0]!.credit, estimatedRemainingUsd: null };
  expect(apiCreditCheckBlocker(credit, NOW)).toBeNull();
  expect(apiCreditCheckBlocker({ ...credit, spendUsd: 0 }, NOW)).toBeNull();
  const refused = { ...credit, balanceState: "exhausted", stopKind: "provider_refused" } as const;
  expect(apiCreditCheckBlocker(refused, NOW)).toBeNull();
  expect(apiCreditCheckBlocker({ ...refused, spendUsd: null }, NOW)).not.toBeNull();
  for (const guard of [
    { grantUsd: 0 },
    { spendUsd: null },
    { spendUsd: -1 },
    { spendUsd: Number.POSITIVE_INFINITY },
    { spendUsd: Number.NaN },
    { unpricedUsage: true },
    { stopKind: "missing_usage" },
    { stopKind: "pricing_unavailable" },
    { stopKind: "meter_fault" },
    { stopKind: "charge_reported" },
    { stopKind: "grant_reached" },
    { chargeStopped: true },
    { grantStopped: true },
    { enabled: false },
    { configurationError: "Unavailable" },
    { balanceState: "unknown" },
    { unattested: true },
    { billingConfirmedUntil: NOW_ISO },
    { cycleEnd: NOW_ISO },
  ] as const) {
    expect(apiCreditCheckBlocker({ ...credit, ...guard }, NOW)).not.toBeNull();
  }
});

it("requires positive local billing evidence in both credit summaries", () => {
  const row = plan("stale", [{ id: "api", cycleEnd: "2026-12-26T00:00:00Z", remaining: 120 }]);
  const account = row.apiAccounts[0]!;
  const { billingConfirmedUntil: _old, ...legacy } = account.credit;
  const display = summarizeApiCredits(
    [{ ...row, apiAccounts: [{ ...account, credit: legacy }] }],
    NOW,
  );
  expect(display.next).toBeNull();
  expect(display.usableGrantUsd).toBe(0);
  expect(display.accounts[0]?.state).toBe("unattested");
  expect(summarizeProviderApiCredit(legacy, NOW).state).toBe("unattested");
});

it("orders active credits by the earlier confirmed key or grant expiration", () => {
  const grant = plan("grant", [{ id: "api", cycleEnd: "2026-12-26T00:00:00Z", remaining: 125 }]);
  const account = grant.apiAccounts[0]!;
  const billingConfirmedUntil = "2026-12-15T15:30:00Z";
  const summary = summarizeApiCredits(
    [
      plan("other", [{ id: "later", cycleEnd: "2026-12-23T00:00:00Z", remaining: 50 }]),
      {
        ...grant,
        apiAccounts: [{ ...account, credit: { ...account.credit, billingConfirmedUntil } }],
      },
    ],
    NOW,
  );
  expect(summary.next).toMatchObject({ instanceId: "api", expiresAt: billingConfirmedUntil });
  const now = Date.parse(billingConfirmedUntil);
  const cached = { ...account.credit, billingConfirmedUntil };
  const expired = summarizeApiCredits(
    [{ ...grant, apiAccounts: [{ ...account, credit: cached }] }],
    now,
  );
  expect(expired.next).toBeNull();
  const review = expired.accounts[0]!;
  expect(review.state).toBe("unattested");
  expect(apiCreditBillingReview(review).cycleEnd).toBe(account.credit.cycleEnd);
  expect(review.expiresAt).toBe(account.credit.cycleEnd);
  expect(summarizeProviderApiCredit(cached, now).expiryLabel).toBe(
    summarizeProviderApiCredit(account.credit, now).expiryLabel,
  );
  const form = {
    reviewId: "renew",
    confirmed: true,
    expiresUtc: "2026-12-23 15:30",
    accountName: "",
  };
  expect(apiCreditBillingAction(review, form, now)?.kind).toBe("confirm");
  expect(
    apiCreditBillingAction(
      review,
      { ...form, expiresUtc: "2027-01-01 00:00" },
      Date.parse(account.credit.cycleEnd),
    ),
  ).toBeNull();
});

it("rejects invalid billing confirmations and only lifts the exact displayed charge", () => {
  const row = plan("source", [
    { id: "claude_one", cycleEnd: "2026-12-15T00:00:00Z", remaining: 125 },
  ]);
  const source = summarizeApiCredits([row], NOW).accounts[0]!;
  const chargeStoppedAt = "2026-11-29T08:00:00.000Z";
  const stopped = { ...source, state: "charge_stopped" as const, chargeStoppedAt };
  const form = {
    reviewId: "test-review",
    confirmed: true,
    expiresUtc: "2026-12-10 15:30",
    accountName: "claude_one",
  };
  expect(apiCreditBillingAction(source, form, NOW)).toBeNull();
  expect(apiCreditBillingAction(stopped, { ...form, reviewId: null }, NOW)).toBeNull();
  expect(apiCreditBillingAction(stopped, { ...form, confirmed: false }, NOW)).toBeNull();
  expect(apiCreditBillingAction(stopped, { ...form, accountName: "claude_two" }, NOW)).toBeNull();
  expect(apiCreditBillingAction({ ...source, state: "charge_stopped" }, form, NOW)).toBeNull();
  for (const expiresUtc of [
    "",
    "2026-12-10",
    "2026-11-31 12:15",
    "2026-11-29 00:00",
    "2026-12-15 24:00",
  ]) {
    expect(apiCreditBillingAction(stopped, { ...form, expiresUtc }, NOW)).toBeNull();
  }
  const input = {
    instanceId: source.instanceId,
    reviewId: form.reviewId,
    confirmedNoAutoReload: true,
    confirmedUntil: "2026-12-10T15:30:00.000Z",
  };
  expect(apiCreditBillingAction(stopped, form, NOW)).toEqual({
    kind: "lift",
    input: { ...input, chargeStoppedAt },
  });
  expect(
    apiCreditBillingAction({ ...source, state: "unattested" }, { ...form, accountName: "" }, NOW),
  ).toEqual({ kind: "confirm", input });
});

it("orders accounts the way routing spends them and totals only usable credit", () => {
  const summary = summarizeApiCredits(
    [
      plan("late", [{ id: "late_api", cycleEnd: "2026-12-26T00:00:00.000Z", remaining: 150 }]),
      // Upstream refused it, so the metered estimate no longer counts.
      plan("spent", [
        { id: "spent_api", cycleEnd: "2026-12-01T00:00:00.000Z", remaining: 40, exhausted: true },
      ]),
      // Metering overshot, but routing keeps spending it until Anthropic refuses.
      plan("soon", [{ id: "soon_api", cycleEnd: "2026-12-11T00:00:00.000Z", remaining: 0 }]),
      plan("unpriced", [
        {
          id: "unpriced_api",
          cycleEnd: "2026-12-20T00:00:00.000Z",
          remaining: null,
          spend: 120,
        },
      ]),
      plan("old", [{ id: "old_api", cycleEnd: "2026-11-29T00:00:00.000Z", remaining: 90 }]),
      plan("school", []),
    ],
    NOW,
  );
  expect(summary.accounts.map((account) => [account.instanceId, account.state])).toEqual([
    ["soon_api", "available"],
    ["late_api", "available"],
    ["old_api", "expired"],
    ["spent_api", "spent"],
    ["unpriced_api", "unpriced"],
  ]);
  expect(summary.accounts.map((account) => account.remainingPercent)).toEqual([0, 75, 0, 0, null]);
  expect(summary.next?.instanceId).toBe("soon_api");
  expect(formatApiCreditTotal(summary)).toBe("$150.00 left of $400.00");
  expect(formatApiCreditAmount(summary.accounts[4]!)).toBe("At least $120.00 spent of $200.00");
  expect(summary.unlinkedPlans.map((row) => row.planInstanceId)).toEqual(["school"]);
});

it("does not count legacy unpriced usage as a usable grant", () => {
  const summary = summarizeApiCredits(
    [plan("a", [{ id: "a_api", cycleEnd: "2026-12-26T00:00:00.000Z", remaining: null }])],
    NOW,
  );
  expect(formatApiCreditTotal(summary)).toBe("No API credits available to use");
  expect(summary.accounts[0]!.note).toBe(
    "Spending is unknown. CodeShip will check again when usage and prices are available.",
  );
});

it("shows a sliver for a tiny balance instead of an empty bar", () => {
  const summary = summarizeApiCredits(
    [plan("a", [{ id: "a_api", cycleEnd: "2026-12-26T00:00:00.000Z", remaining: 0.5 }])],
    NOW,
  );
  expect(summary.accounts[0]!.remainingPercent).toBe(1);
});

it("classifies configuration errors as error instead of expired and excludes them from usable totals", () => {
  const errorMessage = "Unlock 1Password, then refresh to read the API credits key.";
  const row: ApiCreditUsageRow = {
    planInstanceId: ProviderInstanceId.make("claudeAgent"),
    planName: "Claude",
    suggestedGrantUsd: 200,
    apiAccounts: [
      {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        displayName: "Claude",
        credit: {
          linkedPlanInstanceId: ProviderInstanceId.make("claudeAgent"),
          grantUsd: 200,
          cycleStart: "2026-11-30T00:00:00.000Z",
          cycleEnd: "2026-11-30T00:00:00.000Z",
          checkedAt: "2026-11-30T00:00:00.000Z",
          meteringStartedAt: "2026-11-30T00:00:00.000Z",
          balanceState: "exhausted",
          spendUsd: null,
          estimatedRemainingUsd: null,
          spendSource: "metered",
          unpricedUsage: true,
          enabled: true,
          configurationError: errorMessage,
        },
      },
    ],
  };
  const summary = summarizeApiCredits([row], NOW);
  expect(summary.usableGrantUsd).toBe(0);
  expect(formatApiCreditTotal(summary)).toBe("No API credits available to use");
  expect(summary.next).toBeNull();
  expect(summary.accounts[0]?.state).toBe("error");
  expect(summary.accounts[0]?.remainingPercent).toBeNull();
  expect(summary.accounts[0]?.note).toBe(errorMessage);
  expect(formatApiCreditAmount(summary.accounts[0]!)).toBe("Unavailable · $200.00 grant");
});

it("summarizes provider API credits clearly across active, paused, locked-secret, spent, and expired states", () => {
  const base = {
    linkedPlanInstanceId: ProviderInstanceId.make("claudeAgent"),
    grantUsd: 200,
    cycleStart: "2026-11-26T00:00:00.000Z",
    cycleEnd: "2026-12-26T00:00:00.000Z",
    billingConfirmedUntil: "2026-12-26T00:00:00.000Z",
    checkedAt: "2026-11-30T00:00:00.000Z",
    meteringStartedAt: "2026-11-26T00:00:00.000Z",
    balanceState: "available" as const,
    spendUsd: 20,
    estimatedRemainingUsd: 180,
    spendSource: "metered" as const,
    unpricedUsage: false,
    enabled: true,
  };

  expect(summarizeProviderApiCredit(base, NOW)).toMatchObject({
    state: "available",
    tone: "neutral",
    listLabel: "API credits · $180.00 of $200.00 left",
    headline: "$180.00 of $200.00 left",
    detail: null,
  });

  // Live ApiCreditBalance.snapshot payloads on ServerProvider are unmetered until Usage meters them.
  expect(
    summarizeProviderApiCredit(
      { ...base, spendUsd: 0, estimatedRemainingUsd: null, unpricedUsage: false },
      NOW,
    ),
  ).toMatchObject({
    state: "available",
    tone: "neutral",
    listLabel: "API credits · $200.00 grant",
    headline: "Available · $200.00 grant",
    detail: null,
  });

  expect(
    summarizeProviderApiCredit(
      { ...base, spendUsd: 0, estimatedRemainingUsd: null, unpricedUsage: true },
      NOW,
    ),
  ).toMatchObject({
    state: "unpriced",
    tone: "warning",
    listLabel: "API credits · Unknown cost",
    headline: "Unknown cost",
    detail: "Spending is unknown. CodeShip will check again when usage and prices are available.",
  });

  expect(
    summarizeProviderApiCredit(
      { ...base, spendUsd: 45, estimatedRemainingUsd: null, unpricedUsage: true },
      NOW,
    ),
  ).toMatchObject({
    state: "unpriced",
    tone: "warning",
    headline: "At least $45.00 spent of $200.00",
  });

  expect(
    summarizeProviderApiCredit(
      {
        ...base,
        enabled: false,
        configurationError: "Configure an API credits key for this Claude account.",
        reason: "Configure an API credits key for this Claude account.",
      },
      NOW,
    ),
  ).toMatchObject({
    state: "disabled",
    tone: "neutral",
    listLabel: "API credits · Paused",
    headline: "Paused · $200.00 grant",
    detail: "Included API credits are turned off for this account.",
  });

  expect(
    summarizeProviderApiCredit(
      {
        ...base,
        enabled: false,
        reason: "Anthropic reported a payment or charge for this account's API credits.",
      },
      NOW,
    ),
  ).toMatchObject({
    state: "disabled",
    detail: "Anthropic reported a payment or charge for this account's API credits.",
  });

  expect(
    summarizeProviderApiCredit(
      {
        ...base,
        balanceState: "exhausted",
        configurationError: "Unlock 1Password, then refresh to read the API credits key.",
      },
      NOW,
    ),
  ).toMatchObject({
    state: "error",
    tone: "warning",
    listLabel: "API credits · Unlock 1Password, then refresh to read the API credits key.",
    headline: "Unavailable · $200.00 grant",
    detail: "Unlock 1Password, then refresh to read the API credits key.",
  });

  expect(summarizeProviderApiCredit({ ...base, balanceState: "exhausted" }, NOW)).toMatchObject({
    state: "spent",
    tone: "error",
    listLabel: "API credits · Spent",
    headline: "Spent · $200.00 grant",
  });

  expect(
    summarizeProviderApiCredit({ ...base, cycleEnd: "2026-11-29T00:00:00.000Z" }, NOW),
  ).toMatchObject({
    state: "expired",
    tone: "error",
    listLabel: "API credits · Expired",
    headline: "Expired · $200.00 grant",
    expiryLabel: null,
  });
});
