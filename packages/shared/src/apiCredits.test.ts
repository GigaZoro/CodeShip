import type { ApiCreditUsageRow } from "@t3tools/contracts/apiCreditUsage";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import { formatApiCreditAmount, formatApiCreditTotal, summarizeApiCredits } from "./apiCredits.ts";

const NOW = Date.parse("2026-11-30T00:00:00.000Z");

const plan = (
  id: string,
  accounts: ReadonlyArray<{
    id: string;
    cycleEnd: string;
    remaining: number | null;
    spend?: number | null;
    exhausted?: boolean;
    sharedWith?: string;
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
      ...(account.sharedWith ? { sharedWith: ProviderInstanceId.make(account.sharedWith) } : {}),
    },
  })),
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
          sharedWith: "late_api",
        },
      ]),
      plan("old", [{ id: "old_api", cycleEnd: "2026-11-29T00:00:00.000Z", remaining: 90 }]),
      plan("school", []),
    ],
    NOW,
  );
  expect(summary.accounts.map((account) => [account.instanceId, account.state])).toEqual([
    ["soon_api", "available"],
    ["unpriced_api", "unknown"],
    ["late_api", "available"],
    ["old_api", "expired"],
    ["spent_api", "spent"],
  ]);
  expect(summary.accounts.map((account) => account.remainingPercent)).toEqual([0, null, 75, 0, 0]);
  expect(summary.next?.instanceId).toBe("soon_api");
  expect(formatApiCreditTotal(summary)).toBe("At least $150.00 left of $600.00");
  expect(formatApiCreditAmount(summary.accounts[1]!)).toBe("At least $120.00 spent of $200.00");
  expect(summary.accounts[1]!.note).toBe(
    "Shares usage history with late_api, so remaining credit is unknown.",
  );
  expect(summary.unlinkedPlans.map((row) => row.planInstanceId)).toEqual(["school"]);
});

it("does not claim a lower bound when no usable account could be priced", () => {
  const summary = summarizeApiCredits(
    [plan("a", [{ id: "a_api", cycleEnd: "2026-12-26T00:00:00.000Z", remaining: null }])],
    NOW,
  );
  expect(formatApiCreditTotal(summary)).toBe("$200.00 in grants, remaining unknown");
  expect(summary.accounts[0]!.note).toBe(
    "Some usage could not be priced; remaining credit is unknown.",
  );
});

it("shows a sliver for a tiny balance instead of an empty bar", () => {
  const summary = summarizeApiCredits(
    [plan("a", [{ id: "a_api", cycleEnd: "2026-12-26T00:00:00.000Z", remaining: 0.5 }])],
    NOW,
  );
  expect(summary.accounts[0]!.remainingPercent).toBe(1);
});
