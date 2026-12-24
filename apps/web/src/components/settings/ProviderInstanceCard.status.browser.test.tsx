import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { ProviderInstanceCard } from "./ProviderInstanceCard";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");

const baseInstance: ProviderInstanceConfig = {
  driver,
  displayName: "akucheri",
  enabled: true,
  config: {},
};

const baseProvider: ServerProvider = {
  instanceId,
  driver,
  displayName: "akucheri",
  enabled: true,
  installed: true,
  version: "2.1.340",
  status: "ready",
  auth: {
    status: "authenticated",
    label: "Claude Ultra Subscription",
    email: "akucheri@example.test",
  },
  checkedAt: "2026-12-09T11:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const baseCredit = {
  linkedPlanInstanceId: instanceId,
  grantUsd: 200,
  cycleStart: "2026-11-26T00:00:00.000Z",
  cycleEnd: "2099-12-26T00:00:00.000Z",
  billingConfirmedUntil: "2099-12-26T00:00:00.000Z",
  checkedAt: "2026-12-09T11:00:00.000Z",
  meteringStartedAt: "2026-11-26T00:00:00.000Z",
  balanceState: "available" as const,
  spendUsd: 20,
  estimatedRemainingUsd: 180,
  spendSource: "metered" as const,
  unpricedUsage: false,
  enabled: true,
};

function makeProps() {
  return {
    instanceId,
    instance: baseInstance,
    driverOption: undefined,
    onUpdate: vi.fn(async () => true),
    hiddenModels: [],
    favoriteModels: [],
    modelOrder: [],
    onHiddenModelsChange: vi.fn(),
    onFavoriteModelsChange: vi.fn(),
    onToggleFavorite: vi.fn(),
    onModelOrderChange: vi.fn(),
  };
}

describe("ProviderInstanceCard account and API credits status", () => {
  it("names the display name field", async () => {
    await using detail = await render(
      <ProviderInstanceCard {...makeProps()} mode="editor" liveProvider={baseProvider} />,
    );
    await expect
      .element(detail.getByRole("textbox", { name: "Display name" }))
      .toHaveValue("akucheri");
  });

  it("keeps an enabled account distinct from its sign-in status and discloses diagnostics on request", async () => {
    const message = "Use the CLI from /example/provider to sign in.";
    const provider: ServerProvider = {
      ...baseProvider,
      status: "error",
      auth: { status: "unauthenticated" },
      message,
    };
    await using list = await render(
      <ProviderInstanceCard {...makeProps()} mode="list" liveProvider={provider} />,
    );
    await expect
      .element(list.getByRole("switch", { name: "Enable provider akucheri" }))
      .toBeChecked();
    await expect.element(list.getByText("Not authenticated", { exact: true })).toBeVisible();
    expect(list.container.textContent).not.toContain(message);

    await using editor = await render(
      <ProviderInstanceCard {...makeProps()} mode="editor" liveProvider={provider} />,
    );
    const diagnostic = editor.getByText(message, { exact: true });
    await expect.element(diagnostic).not.toBeVisible();
    await editor.getByText("Sign-in details").click();
    await expect.element(diagnostic).toBeVisible();
  });

  it("shows unmetered live snapshot API credits as available without a false unpriced-usage warning", async () => {
    const provider: ServerProvider = {
      ...baseProvider,
      payPerUse: {
        ...baseCredit,
        spendUsd: 0,
        estimatedRemainingUsd: null,
        unpricedUsage: false,
      },
    };
    await using listScreen = await render(
      <ProviderInstanceCard {...makeProps()} mode="list" liveProvider={provider} />,
    );
    await expect
      .element(listScreen.getByText("API credits · $200.00 grant", { exact: true }))
      .toBeVisible();

    await using editorScreen = await render(
      <ProviderInstanceCard {...makeProps()} mode="editor" liveProvider={provider} />,
    );
    await expect
      .element(editorScreen.getByText("Available · $200.00 grant", { exact: true }))
      .toBeVisible();
    await expect
      .element(editorScreen.getByText("Some usage could not be priced", { exact: false }))
      .not.toBeInTheDocument();
  });

  it("shows both subscription account status and active API credits balance in list and editor modes", async () => {
    const provider: ServerProvider = { ...baseProvider, payPerUse: baseCredit };
    await using listScreen = await render(
      <ProviderInstanceCard {...makeProps()} mode="list" liveProvider={provider} />,
    );
    await expect
      .element(listScreen.getByText("Authenticated · Claude Ultra Subscription", { exact: true }))
      .toBeVisible();
    await expect
      .element(listScreen.getByText("API credits · $180.00 of $200.00 left", { exact: true }))
      .toBeVisible();

    await using editorScreen = await render(
      <ProviderInstanceCard {...makeProps()} mode="editor" liveProvider={provider} />,
    );
    await expect.element(editorScreen.getByText("API credits", { exact: true })).toBeVisible();
    await expect
      .element(editorScreen.getByText("$180.00 of $200.00 left", { exact: true }))
      .toBeVisible();
  });

  it("shows a live Claude subscription alongside an actionable locked-secret API credits warning", async () => {
    const errorMessage = "Unlock 1Password, then refresh to read the API credits key.";
    const provider: ServerProvider = {
      ...baseProvider,
      payPerUse: {
        ...baseCredit,
        balanceState: "exhausted",
        spendUsd: null,
        estimatedRemainingUsd: null,
        unpricedUsage: true,
        configurationError: errorMessage,
        reason: errorMessage,
      },
    };
    await using listScreen = await render(
      <ProviderInstanceCard {...makeProps()} mode="list" liveProvider={provider} />,
    );
    await expect
      .element(listScreen.getByText("Authenticated · Claude Ultra Subscription", { exact: true }))
      .toBeVisible();
    await expect
      .element(listScreen.getByText(`API credits · ${errorMessage}`, { exact: true }))
      .toBeVisible();

    await using editorScreen = await render(
      <ProviderInstanceCard {...makeProps()} mode="editor" liveProvider={provider} />,
    );
    await expect
      .element(editorScreen.getByText("Unavailable · $200.00 grant", { exact: true }))
      .toBeVisible();
    await expect.element(editorScreen.getByRole("alert")).toHaveTextContent(errorMessage);
  });

  it("shows paused included API credits clearly when turned off", async () => {
    const provider: ServerProvider = {
      ...baseProvider,
      payPerUse: { ...baseCredit, enabled: false },
    };
    await using listScreen = await render(
      <ProviderInstanceCard {...makeProps()} mode="list" liveProvider={provider} />,
    );
    await expect
      .element(listScreen.getByText("Authenticated · Claude Ultra Subscription", { exact: true }))
      .toBeVisible();
    await expect
      .element(listScreen.getByText("API credits · Paused", { exact: true }))
      .toBeVisible();
  });

  it("renders a real unavailable snapshot as Unavailable with its reason instead of Disabled · API credits", async () => {
    const reason =
      "Could not read OPENAI_API_KEY from its secret provider. Unlock it, then refresh.";
    const unavailableProvider: ServerProvider = {
      ...baseProvider,
      enabled: false,
      installed: false,
      version: null,
      status: "disabled",
      auth: { status: "unknown" },
      availability: "unavailable",
      unavailableReason: reason,
      message: reason,
    };
    await using screen = await render(
      <ProviderInstanceCard {...makeProps()} mode="list" liveProvider={unavailableProvider} />,
    );
    await expect
      .element(screen.getByText(`Unavailable · ${reason}`, { exact: true }))
      .toBeVisible();
    expect(screen.container.textContent).not.toContain("Disabled");
  });
});
