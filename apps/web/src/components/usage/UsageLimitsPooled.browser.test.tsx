import {
  EnvironmentId,
  UsageLimitSourceId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useUsageLimitNow } from "../../hooks/useUsageNow";
import { CHATGPT_USAGE_URL, limitAccountWorkspaces } from "@t3tools/shared/usageLimits";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { axeViolations } from "../../../test/axe";
import { act, fakeTimers, render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";
import { AccountFailoverNotice } from "./UsageLimitsStatus";

vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it.each(["off", "ready", "switched", "exhausted"] as const)(
    "links the %s failover state to its owning settings",
    async (kind) => {
      const active = managedChatGpt("chatgpt_work", "ChatGPT Work");
      await using screen = await render(
        <AccountFailoverNotice
          entries={[
            {
              environmentId: EnvironmentId.make("desk"),
              environmentLabel: "Desk",
              driver: ProviderDriverKind.make("codex"),
              status:
                kind === "off"
                  ? { kind, expiryOrder: false }
                  : { kind, active, limited: [active], until: null },
            },
          ]}
          now={Date.parse(checkedAt)}
          showEnvironment={false}
        />,
      );
      await expect
        .element(
          screen.getByRole("link", {
            name: kind === "off" ? "Turn on in Settings" : "Account order",
          }),
        )
        .toHaveAttribute(
          "href",
          kind === "off"
            ? "/settings/threads?machine=desk#usage-limit-recovery"
            : "/settings/providers?machine=desk#account-failover",
        );
    },
  );
  it("lists managed connections under Codex even when no account reports a bar", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByRole("heading", { name: "Codex" })).toBeVisible();
    await expect
      .element(screen.getByRole("heading", { name: "Limits kept by ChatGPT" }))
      .toBeVisible();
    await expect.element(screen.getByText("ChatGPT Work")).toBeVisible();
    await expect.element(screen.getByText("ChatGPT Personal")).toBeVisible();
  });
});

function accountReadings(...accounts: readonly (readonly [string, string])[]) {
  return new Map([
    [
      EnvironmentId.make("desk"),
      {
        entry: { target: { label: "Desk" } },
        serverConfig: {
          providers: accounts.map(([name, resetsAt]) => ({
            ...managedChatGpt(name.toLowerCase(), name),
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: "primary",
                  kind: "session" as const,
                  label: "5-hour",
                  usedPercent: 20,
                  windowDurationMins: 300,
                  resetsAt,
                },
              ],
            },
          })),
        },
      },
    ],
  ]);
}

it("updates the limit countdown at the minute and reset boundaries", async () => {
  await page.viewport(1280, 800);
  using _timers = fakeTimers();
  vi.setSystemTime(new Date(checkedAt));
  const presentations = accountReadings(["Alpha", "2026-10-25T16:01:30.000Z"]);
  const all = Atom.make(presentations);
  function Limits() {
    return <UsageLimitsPooled presentations={presentations} now={useUsageLimitNow(all)} />;
  }
  await using screen = await render(<Limits />);
  const segment = screen.getByRole("button", { name: /Alpha: 80% left/ });
  await expect.element(segment).toHaveAccessibleName(/1m/);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  await expect.element(segment).toHaveAccessibleName(/↻ <1m/);
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  await expect.element(segment).toHaveAccessibleName(/resets now/);
});

it("uses hidden accounts' deadlines for the filtered Limits countdown", async () => {
  await page.viewport(1280, 800);
  using _timers = fakeTimers();
  vi.setSystemTime(new Date(checkedAt));
  const beta = ["Beta", "2026-10-25T16:02:10.000Z"] as const;
  const full = accountReadings(["Alpha", "2026-10-25T16:00:30.000Z"], beta);
  const filtered = accountReadings(beta);
  const all = Atom.make(full);

  function Limits() {
    const now = useUsageLimitNow(all);
    return (
      <>
        <UsageLimitsPooled presentations={full} now={now} />
        <UsageLimitsPooled presentations={filtered} now={now} />
      </>
    );
  }

  await using screen = await render(<Limits />);
  const rows = screen.getByRole("button", { name: /Beta: 80% left/ });
  await expect.element(rows.nth(0)).toHaveAccessibleName(/2m/);
  await expect.element(rows.nth(1)).toHaveAccessibleName(/2m/);
  await act(() => vi.advanceTimersByTimeAsync(40_000));
  await expect.element(rows.nth(0)).toHaveAccessibleName(/1m/);
  await expect.element(rows.nth(1)).toHaveAccessibleName(/1m/);
});

it("closes a work workspace detail when only the personal workspace starts reporting", async () => {
  await page.viewport(1280, 800);
  const now = Date.parse(checkedAt);
  const reading = (workspaceId: string, usedPercent: number) => {
    const input = accountReadings([workspaceId, "2026-10-25T17:00:00.000Z"]);
    const desk = input.get(EnvironmentId.make("desk"))!;
    const provider = desk.serverConfig.providers[0]!;
    return new Map([
      [
        EnvironmentId.make("desk"),
        {
          ...desk,
          serverConfig: {
            providers: [
              {
                ...provider,
                auth: { ...provider.auth, email: "a@example.com", workspaceId },
                usageLimits: {
                  ...provider.usageLimits,
                  windows: [{ ...provider.usageLimits.windows[0]!, usedPercent }],
                },
              },
            ],
          },
        },
      ],
    ]);
  };
  await using screen = await render(
    <UsageLimitsPooled presentations={reading("work", 20)} now={now} />,
  );
  await screen.getByRole("button", { name: /work: 80% left/ }).click();
  const detail = page.getByRole("dialog");
  await expect.element(detail.getByText("work", { exact: true })).toBeVisible();
  await screen.rerender(<UsageLimitsPooled presentations={reading("personal", 25)} now={now} />);
  await expect.element(detail).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: /personal: 75% left/ })).toBeVisible();
});

it("keeps the web workspace detail open on the hub reading after a native timeout", async () => {
  await page.viewport(1280, 800);
  const now = Date.parse(checkedAt);
  const base = accountReadings(["NativeWork", "2026-10-25T17:00:00.000Z"]);
  const desk = base.get(EnvironmentId.make("desk"))!;
  const native: ServerProvider = {
    ...desk.serverConfig.providers[0]!,
    auth: { status: "authenticated", email: "a@example.com", workspaceId: "work" },
  };
  const make = (provider: ServerProvider, usedPercent: number) =>
    new Map([
      [
        EnvironmentId.make("desk"),
        {
          ...desk,
          serverConfig: {
            providers: [provider],
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("hub"),
                checkedAt,
                kind: "cliproxy" as const,
                label: "Hub",
                accounts: [
                  {
                    id: "a.json",
                    driver: native.driver,
                    email: "a@example.com",
                    usageLimits: {
                      checkedAt,
                      windows: [{ ...native.usageLimits!.windows[0]!, usedPercent }],
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
  const ready = make(native, 20);
  const workspaces = limitAccountWorkspaces(ready);
  await using screen = await render(
    <UsageLimitsPooled presentations={ready} now={now} workspaces={workspaces} />,
  );
  await screen.getByRole("button", { name: /NativeWork: 80% left/ }).click();
  const detail = page.getByRole("dialog");
  await expect.element(detail.getByText("80%", { exact: true })).toBeVisible();
  const timeout = make(
    {
      ...native,
      auth: { status: "unknown" },
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
    },
    25,
  );
  await screen.rerender(
    <UsageLimitsPooled
      presentations={timeout}
      now={now}
      workspaces={limitAccountWorkspaces(timeout, workspaces)}
    />,
  );
  await expect.element(detail.getByText("75%", { exact: true })).toBeVisible();
});

it("labels freshness from the same observation time as the pool countdown", async () => {
  using _timers = fakeTimers();
  const now = Date.parse(checkedAt);
  vi.setSystemTime(now);
  const presentations = accountReadings(["Desk", "2026-10-25T16:10:00.000Z"]);
  await using screen = await render(<UsageLimitsPooled presentations={presentations} now={now} />);
  await expect.element(screen.getByText("Checked just now")).toBeVisible();
  await screen.rerender(<UsageLimitsPooled presentations={presentations} now={now + 120_000} />);
  expect(screen.container.textContent).toContain("Checked 2m ago");
});

const MATRIX_DRIVERS = ["codex", "claudeAgent", "opencode", "antigravity"];
const MATRIX_NAMES = ["Alpha", "Beta", "Gamma"];
const MATRIX_WINDOWS = [
  { id: "session", kind: "session", label: "5-hour", windowDurationMins: 300 },
  { id: "weekly", kind: "weekly", label: "Weekly", windowDurationMins: 10_080 },
  { id: "monthly", kind: "monthly", label: "Monthly", windowDurationMins: 43_200 },
] as const;
// Distinct and unlike any percentage, date or countdown, so each one can be counted on the page.
const MATRIX_CREDITS = Array.from({ length: 13 }, (_, index) => 101 + index);
// The first account banks two named kinds of reset and the second a single one.
const MATRIX_CREDIT_KINDS = [
  [
    ["Weekly reset", 101],
    ["Monthly reset", 113],
  ],
  [["Weekly 5-hour reset", 102]],
] as const;
/** The first account's total, which its two kinds already state between them. */
const MATRIX_UNSTATED_TOTAL = 101 + 113;

/** Four providers with three accounts each, every account with three windows and reset credits. */
function matrixReadings() {
  const providers = MATRIX_DRIVERS.flatMap((driver, driverIndex) =>
    MATRIX_NAMES.map((name, nameIndex): ServerProvider => {
      const index = driverIndex * MATRIX_NAMES.length + nameIndex;
      return {
        ...managedChatGpt(`${driver}_${name}`, `${name} ${driver}`),
        driver: ProviderDriverKind.make(driver),
        usageLimits: {
          checkedAt,
          windows: MATRIX_WINDOWS.map((window, windowIndex) => ({
            ...window,
            // Every severity appears: plenty left, a warning and a critical level.
            usedPercent: [40, 80, 95][(nameIndex + windowIndex) % 3]!,
            resetsAt: "2026-10-25T18:00:00.000Z",
          })),
          resetCredits: {
            availableCount: index === 0 ? MATRIX_UNSTATED_TOTAL : MATRIX_CREDITS[index]!,
            nextExpiresAt: "2026-10-28T16:00:00.000Z",
            ...(MATRIX_CREDIT_KINDS[index]
              ? {
                  options: MATRIX_CREDIT_KINDS[index].map(([label, availableCount]) => ({
                    creditId: label,
                    label,
                    description: "Refills the window.",
                    availableCount,
                    expiresAt: "2026-10-28T16:00:00.000Z",
                  })),
                }
              : {}),
          },
        },
      };
    }),
  );
  return new Map([
    [
      EnvironmentId.make("desk"),
      { entry: { target: { label: "Desk" } }, serverConfig: { providers } },
    ],
  ]);
}

/** How many text nodes and accessible strings on the page, popups included, state this number. */
function statements(value: number): number {
  const pattern = new RegExp(`(?<!\\d)${value}(?!\\d)`);
  const texts: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) texts.push(walker.currentNode.textContent ?? "");
  for (const element of document.body.querySelectorAll("*")) {
    for (const name of ["aria-label", "aria-description", "aria-valuetext", "title"]) {
      texts.push(element.getAttribute(name) ?? "");
    }
  }
  return texts.filter((text) => pattern.test(text)).length;
}

/** Every banked count is on the page exactly once, and a total its kinds already state never. */
function expectEachCreditStatedOnce() {
  expect(MATRIX_CREDITS.map(statements)).toEqual(MATRIX_CREDITS.map(() => 1));
  expect(statements(MATRIX_UNSTATED_TOTAL)).toBe(0);
}

/** The seeded view on the page's own canvas colour, which contrast is judged against. */
function MatrixLimits() {
  return (
    <div className="bg-background text-foreground">
      <UsageLimitsPooled presentations={matrixReadings()} now={Date.parse(checkedAt)} />
    </div>
  );
}

describe("UsageLimitsPooled table", () => {
  it("shows one table per provider and each account's reset credits only once", async () => {
    await page.viewport(1280, 900);
    await using screen = await render(<MatrixLimits />);
    await expect.element(screen.getByRole("table").nth(3)).toBeVisible();
    expect(screen.getByRole("table").elements()).toHaveLength(MATRIX_DRIVERS.length);
    // Each table: the account, its three windows and its credits.
    expect(screen.getByRole("columnheader").elements()).toHaveLength(MATRIX_DRIVERS.length * 5);
    // Each table: three accounts and all of them pooled.
    expect(screen.getByRole("rowheader").elements()).toHaveLength(MATRIX_DRIVERS.length * 4);
    expectEachCreditStatedOnce();
    // Each named kind says what it refills, even alone, and its button names it.
    await expect.element(screen.getByText(/^Weekly 5-hour reset · 102 left/)).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Use: Alpha codex, Monthly reset" }))
      .toBeVisible();

    // The cell detail must not state the credits a second time.
    await screen.getByRole("button", { name: /^Alpha codex: 60% left/ }).click();
    const detail = page.getByRole("dialog");
    await expect.element(detail.getByText("Even pace")).toBeVisible();
    expectEachCreditStatedOnce();
    // Text still fading in reads as low contrast, or is skipped as invisible.
    await expect.element(detail).toHaveStyle({ opacity: "1" });
    // Table text under the translucent popover would leave the popover's own text unjudged.
    screen.container.style.visibility = "hidden";
    expect(await axeViolations(detail.element())).toEqual([]);
  });

  it.each(["light", "dark"])("has no accessibility violations in the %s theme", async (theme) => {
    await page.viewport(1280, 900);
    document.documentElement.classList.toggle("dark", theme === "dark");
    using _theme = {
      [Symbol.dispose]: () => document.documentElement.classList.remove("dark"),
    };
    await using screen = await render(<MatrixLimits />);
    await expect.element(screen.getByRole("table").nth(3)).toBeVisible();
    expect(await axeViolations(screen.container)).toEqual([]);
  });

  it("folds per-model windows into one column that still details and pools each", async () => {
    await page.viewport(1280, 800);
    const desk = EnvironmentId.make("desk");
    const seeded = accountReadings(
      ["Alpha", "2026-10-25T17:00:00.000Z"],
      ["Beta", "2026-10-25T18:00:00.000Z"],
    ).get(desk)!;
    const model = (family: string, usedPercent: number) => ({
      id: `seven_day_${family}`,
      kind: "weekly" as const,
      label: `Weekly · ${family}`,
      model: family,
      usedPercent,
    });
    const providers = seeded.serverConfig.providers.map((provider): ServerProvider => ({
      ...provider,
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: { checkedAt, windows: [model("Fable", 30), model("Opus", 70)] },
    }));
    const presentations = new Map([[desk, { ...seeded, serverConfig: { providers } }]]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );
    await expect.element(screen.getByRole("columnheader", { name: "Models" })).toBeVisible();
    const pooled = screen.getByRole("row", { name: /^All accounts/ });
    await expect
      .element(pooled.getByRole("meter", { name: "Weekly · Fable" }))
      .toHaveAttribute("aria-valuetext", "70% left");
    await expect
      .element(pooled.getByRole("meter", { name: "Weekly · Opus" }))
      .toHaveAttribute("aria-valuetext", "30% left");
    await screen.getByRole("button", { name: /Alpha: 30% left Weekly · Opus · \+1 model/ }).click();
    await expect.element(page.getByRole("dialog").getByText("Weekly · Fable")).toBeVisible();
  });

  it("fits four providers in 1000px and starts each table with the pooled row", async () => {
    await page.viewport(1280, 800);
    await using screen = await render(<MatrixLimits />);
    const tables = screen.getByRole("table").elements();
    expect(tables).toHaveLength(4);
    expect(screen.container.getBoundingClientRect().height).toBeLessThanOrEqual(1000);
    for (const table of tables) {
      const firstReading = page.elementLocator(table).getByRole("row").nth(1);
      await expect.element(firstReading.getByRole("rowheader")).toHaveTextContent("All accounts");
      expect(firstReading.getByRole("meter").elements()).toHaveLength(3);
    }
  });

  it("keeps all account windows and reset credits reachable at 360px", async () => {
    await page.viewport(360, 800);
    await using screen = await render(<MatrixLimits />);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(360);
    for (const box of screen.container.querySelectorAll("[data-slot='table-container']")) {
      expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth);
    }

    for (const driver of MATRIX_DRIVERS) {
      for (const name of MATRIX_NAMES) {
        const account = screen.getByRole("article", { name: `${name} ${driver}` });
        for (const window of MATRIX_WINDOWS) {
          const reading = account.getByRole("button", { name: new RegExp(`^${window.label} `) });
          (reading.element() as HTMLElement).focus();
          await expect.element(reading).toHaveFocus();
          await userEvent.keyboard("{Enter}");
          await expect
            .element(page.getByRole("dialog", { name: `${name} ${driver}, ${window.label}` }))
            .toBeVisible();
          await userEvent.keyboard("{Escape}");
        }
        const credits = account.getByText("Reset credits", { exact: true });
        (credits.element() as HTMLElement).focus();
        await userEvent.keyboard("{Enter}");
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(360);
        const choices = account.getByRole("button", { name: /^Use( reset)?:/ }).elements();
        expect(choices).toHaveLength(driver === "codex" && name === "Alpha" ? 2 : 1);
        for (const choice of choices) {
          const button = page.elementLocator(choice);
          (choice as HTMLElement).focus();
          await expect.element(button).toHaveFocus();
          await userEvent.keyboard("{Enter}");
          const confirm = page.getByRole("alertdialog", { name: "Use a reset credit?" });
          await expect.element(confirm).toBeVisible();
          await confirm.getByRole("button", { name: "Cancel" }).click();
        }
        await credits.click();
      }
    }
    const session = screen
      .getByRole("article", { name: "Alpha codex" })
      .getByRole("button", { name: /^5-hour / });
    await session.click();
    await expect.element(page.getByRole("dialog", { name: "Alpha codex, 5-hour" })).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(360);
  });

  it.each(["light", "dark"])("has accessible narrow cards in the %s theme", async (theme) => {
    await page.viewport(360, 800);
    document.documentElement.classList.toggle("dark", theme === "dark");
    using _theme = {
      [Symbol.dispose]: () => document.documentElement.classList.remove("dark"),
    };
    await using screen = await render(<MatrixLimits />);
    const account = screen.getByRole("article", { name: "Alpha codex" });
    await account.getByText("Reset credits", { exact: true }).click();
    await expect.element(account.getByText(/^Weekly reset · 101 left/)).toBeVisible();
    expect(await axeViolations(screen.container)).toEqual([]);
  });
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("+30% back in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/\+\d+% back/)).not.toBeInTheDocument();
  });
});
