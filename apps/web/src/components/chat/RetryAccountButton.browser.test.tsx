import { ProviderInstanceId, RunId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { toastManager } from "../ui/toast";
import { RetryAccountButton } from "./RetryAccountButton";
import { usageLimitRecoveryBannerItem } from "./UsageLimitRecoveryBanner";

const formatTime = (isoDate: string) => `at ${isoDate}`;

it("titles the toast API credit available only when the server confirmed an API credit check", async () => {
  using toastAdd = vi.spyOn(toastManager, "add").mockReturnValue("retry-toast");

  {
    await using screen = await render(
      <RetryAccountButton
        apiCredit
        accountName="Claude"
        formatTime={formatTime}
        onRetry={async () => ({})}
      />,
    );
    await screen.getByRole("button", { name: "Check API credit: Claude" }).click();
    await expect
      .poll(() => toastAdd.mock.calls.at(-1)?.[0])
      .toMatchObject({ type: "warning", title: "Could not confirm API credit" });
  }

  {
    await using screen = await render(
      <RetryAccountButton
        apiCredit
        accountName="Claude"
        formatTime={formatTime}
        onRetry={async () => ({ apiCreditChecked: true })}
      />,
    );
    await screen.getByRole("button", { name: "Check API credit: Claude" }).click();
    await expect
      .poll(() => toastAdd.mock.calls.at(-1)?.[0])
      .toMatchObject({ type: "success", title: "API credit available" });
  }

  {
    await using screen = await render(
      <RetryAccountButton
        apiCredit
        accountName="Claude"
        formatTime={formatTime}
        onRetry={async () => ({ limitedUntil: "2026-12-12T14:00:00.000Z" })}
      />,
    );
    await screen.getByRole("button", { name: "Check API credit: Claude" }).click();
    await expect
      .poll(() => toastAdd.mock.calls.at(-1)?.[0])
      .toMatchObject({ type: "warning", title: "Account still limited" });
  }
});

it("keeps the API credit action separate from a plan retry and hides it during a charge stop", async () => {
  using toastAdd = vi.spyOn(toastManager, "add").mockReturnValue("credit-toast");
  const onRetryAccount = vi.fn(async () => ({}));
  const onCheckApiCredit = vi.fn(async () => ({ apiCreditChecked: true as const }));
  const credit = {
    linkedPlanInstanceId: ProviderInstanceId.make("claude_test"),
    grantUsd: 10,
    cycleStart: "2026-11-01T00:00:00Z",
    cycleEnd: "2026-12-01T00:00:00Z",
    billingConfirmedUntil: "2026-11-30T00:00:00Z",
    balanceState: "exhausted",
    checkedAt: "2026-11-15T00:00:00Z",
    meteringStartedAt: "2026-11-01T00:00:00Z",
    spendUsd: 1,
    estimatedRemainingUsd: 9,
    spendSource: "metered",
    unpricedUsage: false,
    stopKind: "provider_refused",
  } as const;
  const props = {
    runId: RunId.make("run-claude"),
    errorCode: "api_credit_exhausted",
    resetAt: null,
    stoppedAt: credit.checkedAt,
    settled: false,
    requestPending: false,
    snoozedUntil: null,
    recovery: null,
    timestampFormat: "24-hour",
    onChange: async () => {},
    onRetryAccount,
    onCheckApiCredit,
    credit,
    creditNow: Date.parse(credit.checkedAt),
  } as const;
  const item = usageLimitRecoveryBannerItem(props);
  await using screen = await render(<>{item.actions}</>);
  await screen.getByRole("button", { name: "Check API credit" }).click();
  await expect
    .poll(() => toastAdd.mock.calls.at(-1)?.[0])
    .toMatchObject({ title: "API credit available" });
  expect(onCheckApiCredit).toHaveBeenCalledTimes(1);
  expect(onRetryAccount).not.toHaveBeenCalled();
  const charged = usageLimitRecoveryBannerItem({
    ...props,
    credit: { ...credit, chargeStopped: true },
  });
  expect(charged.actions).toBeNull();
  expect(charged.description).toContain("Usage → API credits");
  for (const blocked of [
    undefined,
    { ...credit, grantStopped: true },
    { ...credit, unpricedUsage: true },
    { ...credit, unattested: true },
    { ...credit, billingConfirmedUntil: credit.checkedAt },
  ] as const) {
    expect(usageLimitRecoveryBannerItem({ ...props, credit: blocked }).actions).toBeNull();
  }
  expect(
    usageLimitRecoveryBannerItem({ ...props, onCheckApiCredit: undefined }).actions,
  ).toBeNull();
});
