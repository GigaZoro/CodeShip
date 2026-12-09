import { ProviderInstanceId, type ApiCreditUsageRow } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { ApiCreditRows } from "./ApiCredits";

it("distinguishes unlinked plans from spent credits and exposes loading, retry, and empty states", async () => {
  const onRefresh = vi.fn();
  const props = {
    label: "Desk",
    onRefresh,
    loading: false,
    error: false,
    now: Date.parse("2026-11-20T00:00:00.000Z"),
  };
  const rows: ReadonlyArray<ApiCreditUsageRow> = [
    {
      planInstanceId: ProviderInstanceId.make("personal"),
      planName: "Personal plan",
      suggestedGrantUsd: 100,
      apiAccounts: [],
    },
    {
      planInstanceId: ProviderInstanceId.make("work"),
      planName: "Work plan",
      suggestedGrantUsd: 100,
      apiAccounts: [
        {
          instanceId: ProviderInstanceId.make("work_api"),
          displayName: "Work API",
          credit: {
            linkedPlanInstanceId: ProviderInstanceId.make("work"),
            grantUsd: 50,
            cycleStart: "2026-11-01T00:00:00.000Z",
            cycleEnd: "2026-12-01T00:00:00.000Z",
            checkedAt: "2026-11-19T00:00:00.000Z",
            meteringStartedAt: "2026-11-01T00:00:00.000Z",
            balanceState: "exhausted",
            spendUsd: 50,
            estimatedRemainingUsd: 0,
            spendSource: "metered",
            unpricedUsage: false,
          },
        },
      ],
    },
  ];
  await using screen = await render(<ApiCreditRows {...props} rows={null} loading />);
  await expect.element(screen.getByRole("status", { name: "Loading API credits" })).toBeVisible();
  await screen.rerender(<ApiCreditRows {...props} rows={null} error />);
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Could not load API credits. Try refreshing.");
  await screen.getByRole("button", { name: "Refresh credits" }).click();
  expect(onRefresh).toHaveBeenCalledOnce();
  await screen.rerender(<ApiCreditRows {...props} rows={[]} />);
  await expect
    .element(screen.getByText("Add a Claude subscription account", { exact: false }))
    .toBeVisible();
  await screen.rerender(<ApiCreditRows {...props} rows={rows} />);
  await expect.element(screen.getByText("Spent · $50.00 grant", { exact: true })).toBeVisible();
  await screen.getByText("Not linked: Personal plan (up to $100.00)", { exact: true }).click();
  await expect
    .element(screen.getByText("Link an Anthropic Console organization", { exact: false }))
    .toBeVisible();
});

it("renders consolidated accounts without duplicating the plan name and shows paused credits", async () => {
  const rows: ReadonlyArray<ApiCreditUsageRow> = [
    {
      planInstanceId: ProviderInstanceId.make("akucheri"),
      planName: "akucheri",
      suggestedGrantUsd: 200,
      apiAccounts: [
        {
          instanceId: ProviderInstanceId.make("akucheri"),
          displayName: "akucheri",
          credit: {
            linkedPlanInstanceId: ProviderInstanceId.make("akucheri"),
            grantUsd: 200,
            cycleStart: "2026-11-11T00:00:00.000Z",
            cycleEnd: "2026-12-11T00:00:00.000Z",
            checkedAt: "2026-12-08T00:00:00.000Z",
            meteringStartedAt: "2026-11-11T00:00:00.000Z",
            balanceState: "available",
            spendUsd: 0,
            estimatedRemainingUsd: 180,
            spendSource: "metered",
            unpricedUsage: false,
            enabled: false,
          },
        },
      ],
    },
  ];
  await using screen = await render(
    <ApiCreditRows
      label="Desk"
      rows={rows}
      loading={false}
      error={false}
      now={Date.parse("2026-12-08T00:00:00.000Z")}
      onRefresh={() => {}}
    />,
  );
  await expect.element(screen.getByText("akucheri", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Paused · $200.00 grant", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByText("Included API credits are turned off for this account."))
    .toBeVisible();
});

it("shows locked secret API credit errors as Unavailable rather than Expired", async () => {
  const errorMessage = "Unlock 1Password, then refresh to read the API credits key.";
  const rows: ReadonlyArray<ApiCreditUsageRow> = [
    {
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
            cycleStart: "2026-12-08T00:00:00.000Z",
            cycleEnd: "2026-12-08T00:00:00.000Z",
            checkedAt: "2026-12-08T00:00:00.000Z",
            meteringStartedAt: "2026-12-08T00:00:00.000Z",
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
    },
  ];
  await using screen = await render(
    <ApiCreditRows
      label="Desk"
      rows={rows}
      loading={false}
      error={false}
      now={Date.parse("2026-12-08T00:00:00.000Z")}
      onRefresh={() => {}}
    />,
  );
  await expect
    .element(screen.getByText("Unavailable · $200.00 grant", { exact: true }))
    .toBeVisible();
  await expect.element(screen.getByText(errorMessage, { exact: true })).toBeVisible();
  expect(screen.container.textContent).not.toContain("Expired");
});
