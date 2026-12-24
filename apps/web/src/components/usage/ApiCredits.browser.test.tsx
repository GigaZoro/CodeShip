import { ProviderInstanceId, type ApiCreditUsageRow } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { ApiCreditRows } from "./ApiCredits";
import { BillingReview } from "./ApiCreditBilling";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

const fixture = {
  instanceId: ProviderInstanceId.make("claude_test"),
  displayName: "Research",
  planName: "Research",
  state: "charge_stopped",
  chargeStoppedAt: "2026-12-01T12:00:00.000Z",
  grantUsd: 200,
  spendUsd: 5,
  remainingUsd: null,
  remainingPercent: null,
  note: null,
  cycleEnd: "2026-12-26T00:00:00.000Z",
  expiresAt: "2026-12-15T15:30:00.000Z",
} as const;
const now = Date.parse("2026-12-11T10:00:00.000Z");
const expected = {
  reviewId: "test-review",
  instanceId: fixture.instanceId,
  confirmedNoAutoReload: true,
  confirmedUntil: "2026-12-15T15:30:00.000Z",
};

it("requires a new expiry, billing confirmation and exact account for a charge stop", async () => {
  const prepare = vi.fn().mockResolvedValue({ reviewId: expected.reviewId });
  const save = vi.fn().mockResolvedValueOnce("Review billing again").mockResolvedValue(null);
  await using screen = await render(
    <BillingReview account={fixture} now={now} onPrepare={prepare} onSave={save} />,
  );
  await screen.getByRole("button", { name: "Review billing for Research" }).click();
  const dialog = page.getByRole("dialog");
  expect(prepare).toHaveBeenCalledExactlyOnceWith({
    instanceId: fixture.instanceId,
    grantUsd: fixture.grantUsd,
    cycleEnd: fixture.cycleEnd,
    chargeStoppedAt: fixture.chargeStoppedAt,
  });
  const lift = dialog.getByRole("button", { name: "Lift charge stop" });
  await expect.element(lift).toBeDisabled();
  await dialog.getByRole("textbox", { name: /Earlier of key/ }).fill("2026-12-15 15:30");
  await dialog.getByRole("checkbox").click();
  const identity = dialog.getByRole("textbox", { name: /Type claude_test/ });
  await identity.fill("wrong");
  await expect.element(lift).toBeDisabled();
  expect(save).not.toHaveBeenCalled();
  await identity.fill("claude_test");
  await lift.click();
  await expect.element(dialog.getByRole("alert")).toHaveTextContent("Review billing again");
  expect(save).toHaveBeenCalledExactlyOnceWith({
    kind: "lift",
    input: { ...expected, chargeStoppedAt: fixture.chargeStoppedAt },
  });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await screen.getByRole("button", { name: "Review billing for Research" }).click();
  await expect.element(lift).toBeDisabled();
  await expect.element(identity).toHaveValue("");
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenCalledOnce();
});

it("saves an ordinary confirmation without lifting a stop or probing the provider", async () => {
  const save = vi.fn().mockResolvedValue(null);
  await using screen = await render(
    <BillingReview
      account={{ ...fixture, state: "unattested" }}
      now={now}
      onPrepare={async () => ({ reviewId: expected.reviewId })}
      onSave={save}
    />,
  );
  await screen.getByRole("button", { name: "Review billing for Research" }).click();
  const dialog = page.getByRole("dialog");
  const submit = dialog.getByRole("button", { name: "Confirm billing" });
  await dialog.getByRole("textbox", { name: /Earlier of key/ }).fill("2026-12-15 15:30");
  await expect.element(submit).toBeDisabled();
  await dialog.getByRole("checkbox").click();
  await submit.click();
  expect(save).toHaveBeenCalledExactlyOnceWith({ kind: "confirm", input: expected });
});

it("keeps billing disabled when the displayed grant has changed", async () => {
  const save = vi.fn();
  const prepare = vi.fn().mockResolvedValue({ error: "Grant changed. Review again." });
  await using screen = await render(
    <BillingReview account={fixture} now={now} onPrepare={prepare} onSave={save} />,
  );
  expect(prepare).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Review billing for Research" }).click();
  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByRole("alert")).toHaveTextContent("Grant changed. Review again.");
  await expect.element(dialog.getByRole("checkbox")).toBeDisabled();
  await expect.element(dialog.getByRole("button", { name: "Lift charge stop" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(save).not.toHaveBeenCalled();
});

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
            billingConfirmedUntil: "2026-12-01T00:00:00.000Z",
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

it("keeps keyboard focus on Refresh credits and ignores presses while credits load", async () => {
  const onRefresh = vi.fn();
  const props = { label: "Desk", rows: [], error: false, now, onRefresh };
  await using screen = await render(<ApiCreditRows {...props} loading={false} />);
  const refresh = screen.getByRole("button", { name: "Refresh credits" });
  (refresh.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  expect(onRefresh).toHaveBeenCalledOnce();

  await screen.rerender(<ApiCreditRows {...props} loading />);
  await userEvent.keyboard("{Enter}");
  expect(onRefresh).toHaveBeenCalledOnce();
  await expect.element(refresh, { timeout: 2_000 }).toHaveFocus();
  await expect.element(refresh, { timeout: 2_000 }).toHaveAttribute("aria-busy", "true");

  await screen.rerender(<ApiCreditRows {...props} loading={false} />);
  await userEvent.keyboard("{Enter}");
  expect(onRefresh).toHaveBeenCalledTimes(2);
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
            billingConfirmedUntil: "2026-12-11T00:00:00.000Z",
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
