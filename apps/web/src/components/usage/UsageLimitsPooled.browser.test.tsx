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
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { axeViolations } from "../../../test/axe";
import { act, fakeTimers, render } from "../../../test/render";
import { resetCreditChoices } from "@t3tools/shared/usageLimitsCopy";
import { ResetCredits, useResetCredit } from "./UsageLimits";
import { UsageLimitsPooled } from "./UsageLimitsPooled";
import { AccountFailoverNotice } from "./UsageLimitsStatus";

vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));

const { consumeResetCredit } = vi.hoisted(() => ({ consumeResetCredit: vi.fn() }));

vi.mock("../../state/use-atom-command", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../state/use-atom-command")>();
  return {
    ...original,
    useAtomCommand: <A, E, W>(...args: Parameters<typeof original.useAtomCommand<A, E, W>>) =>
      args[0].label === "environment-data:server:consume-reset-credit"
        ? consumeResetCredit
        : original.useAtomCommand(...args),
  };
});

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
/** The readings after Alpha codex's last Weekly reset was spent. */
function weeklyResetSpent(presentations: ReturnType<typeof matrixReadings>) {
  return new Map(
    [...presentations].map(
      ([id, reading]) =>
        [
          id,
          {
            ...reading,
            serverConfig: {
              providers: reading.serverConfig.providers.map((provider) => {
                const credits = provider.usageLimits?.resetCredits;
                if (provider.instanceId !== "codex_Alpha" || !credits?.options) return provider;
                return {
                  ...provider,
                  usageLimits: {
                    ...provider.usageLimits!,
                    resetCredits: {
                      ...credits,
                      options: credits.options.map((option) =>
                        option.label === "Weekly reset" ? { ...option, availableCount: 0 } : option,
                      ),
                    },
                  },
                };
              }),
            },
          },
        ] as const,
    ),
  );
}

function MatrixLimits({ presentations = matrixReadings() } = {}) {
  return (
    <div className="bg-background text-foreground">
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />
    </div>
  );
}

describe("UsageLimitsPooled table", () => {
  it("can show and regroup weekly reports without losing the source of a possible match", async () => {
    await page.viewport(1280, 900);
    const reading = (stream: boolean, index: number, left: number): ServerProvider => {
      const name = `${stream ? "Token" : "Plan"} ${index}`;
      const weekly = {
        ...MATRIX_WINDOWS[1],
        id: "seven_day",
        usedPercent: 100 - left,
        resetsAt: `2026-10-${26 + index}T16:00:00.000Z`,
      };
      return {
        ...managedChatGpt(`claude_${stream}_${index}`, name),
        driver: ProviderDriverKind.make("claudeAgent"),
        auth: stream
          ? { status: "authenticated", profileId: `oauth-token:000000000000000${index}` }
          : { status: "authenticated", email: `plan${index}@example.com` },
        usageLimits: stream
          ? {
              checkedAt,
              streamOnly: true,
              windows: [{ ...weekly, observedAt: "2026-10-25T15:50:00.000Z" }],
            }
          : {
              checkedAt,
              accountKey: `plan-${index}`,
              windows: [
                weekly,
                { ...weekly, id: "seven_day_fable", label: "Weekly · Fable", usedPercent: 4 },
              ],
            },
      };
    };
    const sources = (label: string, providers: ServerProvider[]) => ({
      entry: { target: { label } },
      serverConfig: { providers },
    });
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        sources(
          "Desk",
          [0, 10, 35, 57].map((left, i) => reading(false, i, left)).concat(reading(false, 5, 98)),
        ),
      ],
      [
        EnvironmentId.make("server"),
        sources(
          "Server",
          [0, 10, 35, 58, 32].map((left, i) => reading(true, i, left)),
        ),
      ],
    ]);
    await using screen = await render(
      <div className="bg-background text-foreground">
        <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />
      </div>,
    );
    const expand = screen.getByRole("button", { name: "Show all reports" });
    await expect.element(expand).toBeVisible();
    const rows = screen.getByRole("rowheader");
    expect(rows.elements()).toHaveLength(7);
    expect(screen.container.textContent).toContain("39% left");
    expect(await axeViolations(screen.container)).toEqual([]);
    await expand.click();
    expect(rows.elements()).toHaveLength(11);
    expect(screen.container.textContent).toContain("34% left");
    await screen.getByRole("button", { name: "Group likely duplicates" }).click();
    expect(rows.elements()).toHaveLength(7);
    await screen.getByRole("button", { name: /^Plan 1: 10% left/ }).click();
    await expect.element(page.getByRole("dialog").getByText("Token 1 · Server")).toBeVisible();
  });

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
    await screen.getByText("Account shares", { exact: true }).first().click();
    await expect.element(screen.getByText(/Alpha codex: .*% of pool/).first()).toBeVisible();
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
    const container = document.createElement("div");
    const tableMounts: Element[] = [];
    const recordTables = (records: MutationRecord[]) => {
      for (const { addedNodes } of records) {
        for (const node of addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches("table")) tableMounts.push(node);
          tableMounts.push(...node.querySelectorAll("table"));
        }
      }
    };
    const observer = new MutationObserver(recordTables);
    observer.observe(container, { childList: true, subtree: true });
    using _observer = { [Symbol.dispose]: () => observer.disconnect() };
    await using screen = await render(<MatrixLimits />, { container });
    recordTables(observer.takeRecords());
    expect(tableMounts).toHaveLength(0);
    expect(screen.getByRole("article").elements()).toHaveLength(12);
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
    await screen.getByText("Account shares", { exact: true }).first().click();
    await expect.element(screen.getByText(/Alpha codex: .*% of pool/).first()).toBeVisible();
    expect(await axeViolations(screen.container)).toEqual([]);
  });
});

describe("UsageLimitsPooled layout", () => {
  it.each(["focused control", "confirmation"])(
    "returns keyboard focus to the same credit after resizing with a %s",
    async (startingPoint) => {
      await page.viewport(1280, 800);
      const container = document.createElement("div");
      container.style.width = "1100px";
      await using screen = await render(<MatrixLimits />, { container });
      const firstAction = screen.getByRole("button", { name: "Use: Alpha codex, Weekly reset" });
      const action = screen.getByRole("button", { name: "Use: Alpha codex, Monthly reset" });
      (firstAction.element() as HTMLElement).focus();
      await userEvent.keyboard("{Tab}");
      await expect.element(action).toHaveFocus();
      const wideButton = action.element();

      const dialog = page.getByRole("alertdialog", { name: "Use a reset credit?" });
      if (startingPoint === "confirmation") {
        await userEvent.keyboard("{Enter}");
        await expect.element(dialog).toBeVisible();
        await vi.waitFor(() =>
          expect(dialog.element().contains(document.activeElement)).toBe(true),
        );
      }
      container.style.width = "360px";
      await vi.waitFor(() => expect(wideButton.isConnected).toBe(false));
      expect(container.querySelector("article")).not.toBeNull();

      if (startingPoint === "confirmation") {
        await expect.element(dialog).toBeVisible();
        expect(dialog.element().contains(document.activeElement)).toBe(true);
        await userEvent.keyboard("{Escape}");
        await vi.waitFor(() => expect(dialog.query()?.hasAttribute("data-open")).not.toBe(true));
      }
      const compactAction = screen
        .getByRole("article", { name: "Alpha codex" })
        .getByRole("button", { name: "Use: Alpha codex, Monthly reset" });
      await vi.waitFor(() => {
        expect(document.activeElement?.isConnected).toBe(true);
        expect(document.activeElement).toBe(compactAction.query());
      });
    },
  );

  it.each([360, 1280])(
    "shows one redemption outcome after missing credits refresh at %ipx",
    async (width) => {
      await page.viewport(width, 800);
      const outcome = { _tag: "Success", value: { outcome: "reset" } } as const;
      const pending = Promise.withResolvers<typeof outcome>();
      const started = Promise.withResolvers<void>();
      consumeResetCredit.mockReset().mockImplementation(() => {
        started.resolve();
        return pending.promise;
      });
      const desk = EnvironmentId.make("desk");
      const readings = matrixReadings().get(desk)!;
      const provider = readings.serverConfig.providers[0]!;
      const presentations = new Map([
        [desk, { ...readings, serverConfig: { providers: [provider] } }],
      ]);
      await using screen = await render(<MatrixLimits presentations={presentations} />);
      if (width === 360) await screen.getByText("Reset credits", { exact: true }).click();
      await screen.getByRole("button", { name: "Use: Alpha codex, Weekly reset" }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Use credit" }).click();
      await started.promise;

      const refreshed = {
        ...provider,
        usageLimits: { checkedAt, windows: provider.usageLimits!.windows },
      };
      await screen.rerender(
        <MatrixLimits
          presentations={
            new Map([[desk, { ...readings, serverConfig: { providers: [refreshed] } }]])
          }
        />,
      );
      await act(() => pending.resolve(outcome));

      const status = screen.getByRole("status").filter({ hasText: "Reset applied." });
      expect(status.elements()).toHaveLength(1);
      await expect.element(status).toBeVisible();
      expect(consumeResetCredit).toHaveBeenCalledTimes(1);
    },
  );

  it.each([360, 1280])(
    "keeps a redemption's pending message and one outcome when a failed refresh drops the account at %ipx",
    async (width) => {
      await page.viewport(width, 800);
      const outcome = { _tag: "Success", value: { outcome: "reset" } } as const;
      const pending = Promise.withResolvers<typeof outcome>();
      const started = Promise.withResolvers<void>();
      consumeResetCredit.mockReset().mockImplementation(() => {
        started.resolve();
        return pending.promise;
      });
      const desk = EnvironmentId.make("desk");
      const readings = matrixReadings().get(desk)!;
      const provider = readings.serverConfig.providers[0]!;
      // A second Limits view of another machine shares nothing with the one that redeemed.
      const otherMachine = new Map([
        [
          EnvironmentId.make("other"),
          { entry: { target: { label: "Other" } }, serverConfig: { providers: [] } },
        ],
      ]);
      const withProviders = (providers: ServerProvider[]) => (
        <>
          <section aria-label="Desk limits">
            <MatrixLimits
              presentations={new Map([[desk, { ...readings, serverConfig: { providers } }]])}
            />
          </section>
          <MatrixLimits presentations={otherMachine} />
        </>
      );
      await using screen = await render(withProviders([provider]));
      if (width === 360) await screen.getByText("Reset credits", { exact: true }).click();
      await screen.getByRole("button", { name: "Use: Alpha codex, Weekly reset" }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Use credit" }).click();
      await started.promise;

      // The probe failed: no windows and no credits, so the account has nothing to show.
      const failedProbe: ServerProvider = {
        ...provider,
        usageLimits: {
          checkedAt,
          windows: [],
          unavailable: { reason: "probeFailed", message: "Probe failed." },
        },
      };
      // The fallback's live region is exposed before its first message, so that message is announced.
      const deskLiveRegion = screen
        .getByRole("region", { name: "Desk limits" })
        .getByRole("status")
        .elements()
        .find((element) => element.textContent === "");
      expect(deskLiveRegion).toBeDefined();
      expect(getComputedStyle(deskLiveRegion!).display).not.toBe("none");
      await screen.rerender(withProviders([failedProbe]));
      const pendingStatus = screen
        .getByRole("status")
        .filter({ hasText: "Alpha codex: Using reset credit…" });
      await expect.element(pendingStatus).toBeVisible();
      expect(pendingStatus.elements()).toEqual([deskLiveRegion]);

      await act(() => pending.resolve(outcome));
      const applied = screen.getByRole("status").filter({ hasText: "Reset applied." });
      await expect.element(applied).toBeVisible();
      expect(applied.elements()).toHaveLength(1);
      expect(screen.getByText(/Reset applied\./).elements()).toHaveLength(1);
      expect(screen.getByRole("button", { name: "Dismiss" }).elements()).toHaveLength(1);

      await screen.rerender(withProviders([provider]));
      await expect.element(applied).toBeVisible();
      expect(applied.elements()).toHaveLength(1);
      expect(screen.getByText(/Reset applied\./).elements()).toHaveLength(1);

      // Its row has now shown the outcome, so losing the row again must not announce it twice.
      await screen.rerender(withProviders([failedProbe]));
      await expect.element(screen.getByText(/Reset applied\./)).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Dismiss" }).elements()).toHaveLength(0);
      expect(consumeResetCredit).toHaveBeenCalledTimes(1);
    },
  );

  it("does not announce an outcome its row already showed when a later refresh drops the row", async () => {
    await page.viewport(1280, 800);
    consumeResetCredit
      .mockReset()
      .mockResolvedValue({ _tag: "Success", value: { outcome: "reset" } });
    const desk = EnvironmentId.make("desk");
    const readings = matrixReadings().get(desk)!;
    const provider = readings.serverConfig.providers[0]!;
    const withProviders = (providers: ServerProvider[]) => (
      <MatrixLimits
        presentations={new Map([[desk, { ...readings, serverConfig: { providers } }]])}
      />
    );
    await using screen = await render(withProviders([provider]));
    await screen.getByRole("button", { name: "Use: Alpha codex, Weekly reset" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Use credit" }).click();
    await expect.element(screen.getByText(/Reset applied\./)).toBeVisible();

    await screen.rerender(
      withProviders([
        {
          ...provider,
          usageLimits: {
            checkedAt,
            windows: [],
            unavailable: { reason: "probeFailed", message: "Probe failed." },
          },
        },
      ]),
    );
    await expect.element(screen.getByText(/Reset applied\./)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dismiss" }).elements()).toHaveLength(0);
  });

  it("keeps a second view from spending the credit another view is already spending", async () => {
    await page.viewport(1280, 800);
    const pending = Promise.withResolvers<{ _tag: "Success"; value: { outcome: "reset" } }>();
    consumeResetCredit.mockReset().mockImplementation(() => pending.promise);
    const desk = EnvironmentId.make("desk");
    const readings = matrixReadings().get(desk)!;
    const provider = readings.serverConfig.providers[0]!;
    await using screen = await render(
      <>
        <MatrixLimits
          presentations={
            new Map([[desk, { ...readings, serverConfig: { providers: [provider] } }]])
          }
        />
        <section aria-label="Composer">
          <ResetCredits
            environmentId={desk}
            input={{ instanceId: provider.instanceId }}
            credits={provider.usageLimits!.resetCredits!}
            now={Date.parse(checkedAt)}
          />
        </section>
      </>,
    );
    const composer = screen.getByRole("region", { name: "Composer" });
    const composerActions = composer.getByRole("button").elements();
    expect(composerActions.length).toBeGreaterThan(0);
    await screen.getByRole("button", { name: "Use: Alpha codex, Weekly reset" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Use credit" }).click();

    const busy = (button: Element) => button.getAttribute("aria-disabled") === "true";
    await vi.waitFor(() => expect(composerActions.every(busy)).toBe(true));
    await act(() => pending.resolve({ _tag: "Success", value: { outcome: "reset" } }));
    await vi.waitFor(() => expect(composerActions.some((button) => !busy(button))).toBe(true));
    expect(consumeResetCredit).toHaveBeenCalledTimes(1);
  });

  it("keeps keyboard focus on a redeem action while its credit is spent", async () => {
    await page.viewport(1280, 800);
    const outcome = { _tag: "Success", value: { outcome: "reset" } } as const;
    const pending = Promise.withResolvers<typeof outcome>();
    onTestFinished(() => pending.resolve(outcome));
    consumeResetCredit.mockReset().mockImplementation(() => pending.promise);
    await using screen = await render(<MatrixLimits />);
    const action = screen.getByRole("button", { name: "Use: Alpha codex, Weekly reset" });
    (action.element() as HTMLButtonElement).focus();

    await userEvent.keyboard("{Enter}");
    const useCredit = page.getByRole("alertdialog").getByRole("button", { name: "Use credit" });
    await expect.element(useCredit).toBeVisible();
    (useCredit.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(action).toHaveTextContent("Using…");

    await expect.element(action).toHaveFocus();
    await expect.element(action).toHaveAttribute("aria-busy", "true");
    await act(() => pending.resolve(outcome));
    await expect.element(screen.getByText(/Reset applied\./)).toBeVisible();
  });

  it("keeps keyboard focus on a composer reset while its credit is spent", async () => {
    const outcome = { _tag: "Success", value: { outcome: "reset" } } as const;
    const pending = Promise.withResolvers<typeof outcome>();
    onTestFinished(() => pending.resolve(outcome));
    consumeResetCredit.mockReset().mockImplementation(() => pending.promise);
    const desk = EnvironmentId.make("desk");
    const provider = matrixReadings().get(desk)!.serverConfig.providers[0]!;
    await using screen = await render(
      <ResetCredits
        environmentId={desk}
        input={{ instanceId: provider.instanceId }}
        credits={provider.usageLimits!.resetCredits!}
        now={Date.parse(checkedAt)}
      />,
    );
    const reset = screen.getByRole("button").first();
    (reset.element() as HTMLButtonElement).focus();

    await userEvent.keyboard("{Enter}");
    const useCredit = page.getByRole("alertdialog").getByRole("button", { name: "Use credit" });
    await expect.element(useCredit).toBeVisible();
    (useCredit.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");

    await expect.element(reset).toHaveTextContent("Using…");

    await expect.element(reset).toHaveFocus();
    await expect.element(reset).toHaveAttribute("aria-busy", "true");
    await act(() => pending.resolve(outcome));
    expect(consumeResetCredit).toHaveBeenCalledTimes(1);
  });

  it("moves keyboard focus to the outcome when spending removes the focused redeem action", async () => {
    await page.viewport(1280, 800);
    consumeResetCredit
      .mockReset()
      .mockResolvedValue({ _tag: "Success", value: { outcome: "reset" } });
    const presentations = matrixReadings();
    await using screen = await render(<MatrixLimits presentations={presentations} />);
    const action = screen.getByRole("button", { name: "Use: Alpha codex, Weekly reset" });
    (action.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    const useCredit = page.getByRole("alertdialog").getByRole("button", { name: "Use credit" });
    await expect.element(useCredit).toBeVisible();
    (useCredit.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    const outcome = screen.getByRole("status").filter({ hasText: "Reset applied." });
    await expect.element(outcome).toBeVisible();
    await expect.element(action).toHaveFocus();

    await screen.rerender(<MatrixLimits presentations={weeklyResetSpent(presentations)} />);

    await expect.element(action).not.toBeInTheDocument();
    await expect.element(outcome).toHaveFocus();
  });

  it("moves keyboard focus to the outcome when spending removes the focused composer reset", async () => {
    consumeResetCredit
      .mockReset()
      .mockResolvedValue({ _tag: "Success", value: { outcome: "reset" } });
    const desk = EnvironmentId.make("desk");
    const presentations = matrixReadings();
    const composer = (readings: typeof presentations) => {
      const provider = readings.get(desk)!.serverConfig.providers[0]!;
      return (
        <ResetCredits
          environmentId={desk}
          input={{ instanceId: provider.instanceId }}
          credits={provider.usageLimits!.resetCredits!}
          now={Date.parse(checkedAt)}
        />
      );
    };
    await using screen = await render(composer(presentations));
    const reset = screen.getByRole("button").first().element() as HTMLButtonElement;
    reset.focus();
    await userEvent.keyboard("{Enter}");
    const useCredit = page.getByRole("alertdialog").getByRole("button", { name: "Use credit" });
    await expect.element(useCredit).toBeVisible();
    (useCredit.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    const outcome = screen.getByText(/Reset applied\./);
    await expect.element(outcome).toBeVisible();
    await vi.waitFor(() => expect(document.activeElement).toBe(reset));

    await screen.rerender(composer(weeklyResetSpent(presentations)));

    expect(reset.isConnected).toBe(false);
    await expect.element(outcome).toHaveFocus();
  });

  it("spends a credit once when two views redeem it in the same event", async () => {
    const pending = Promise.withResolvers<{ _tag: "Success"; value: { outcome: "reset" } }>();
    consumeResetCredit.mockReset().mockImplementation(() => pending.promise);
    const desk = EnvironmentId.make("desk");
    const provider = matrixReadings().get(desk)!.serverConfig.providers[0]!;
    const input = { instanceId: provider.instanceId };
    const [choice] = resetCreditChoices(
      provider.usageLimits!.resetCredits!,
      input,
      Date.parse(checkedAt),
    );
    function TwoViews() {
      const first = useResetCredit(desk, input);
      const second = useResetCredit(desk, input);
      return (
        <>
          <button
            type="button"
            onClick={() => {
              first.confirm(choice!);
              second.confirm(choice!);
            }}
          >
            Confirm both
          </button>
          <button
            type="button"
            onClick={() => {
              void first.redeem();
              void second.redeem();
            }}
          >
            Redeem both
          </button>
        </>
      );
    }
    await using screen = await render(<TwoViews />);
    await screen.getByRole("button", { name: "Confirm both" }).click();
    await screen.getByRole("button", { name: "Redeem both" }).click();
    await act(() => pending.resolve({ _tag: "Success", value: { outcome: "reset" } }));
    expect(consumeResetCredit).toHaveBeenCalledTimes(1);
  });

  it("keeps a pending redemption and one outcome across layout changes", async () => {
    await page.viewport(1280, 800);
    const container = document.createElement("div");
    container.style.width = "1100px";
    const outcome = { _tag: "Success", value: { outcome: "reset" } } as const;
    const pending = Promise.withResolvers<typeof outcome>();
    const started = Promise.withResolvers<void>();
    consumeResetCredit.mockReset().mockImplementation(() => {
      started.resolve();
      return pending.promise;
    });
    await using screen = await render(<MatrixLimits />, { container });

    const action = screen.getByRole("button", { name: "Use: Alpha codex, Weekly reset" });
    await action.click();
    const dialog = page.getByRole("alertdialog", { name: "Use a reset credit?" });
    await expect.element(dialog).toBeVisible();
    container.style.width = "360px";
    await vi.waitFor(() => expect(container.querySelector("table")).toBeNull());
    await expect.element(dialog).toBeVisible();
    container.style.width = "1100px";
    await vi.waitFor(() => expect(container.querySelector("table")).not.toBeNull());
    await dialog.getByRole("button", { name: "Use credit" }).click();
    await started.promise;
    await expect.element(action).toHaveAttribute("aria-disabled", "true");

    container.style.width = "360px";
    const account = screen.getByRole("article", { name: "Alpha codex" });
    await expect.element(account).toBeVisible();
    const credits = account.getByText("Reset credits", { exact: true });
    expect(credits.element().closest("details")?.open).toBe(true);
    await expect.element(action).toHaveAttribute("aria-disabled", "true");
    await act(() => pending.resolve(outcome));

    const status = screen.getByRole("status").filter({ hasText: "Reset applied." });
    await expect.element(status).toHaveTextContent("Reset applied. Your windows have cleared.");
    expect(status.elements()).toHaveLength(1);
    container.style.width = "1100px";
    await expect.element(screen.getByRole("table").first()).toBeVisible();
    await expect.element(status).toBeVisible();
    expect(status.elements()).toHaveLength(1);
    expect(consumeResetCredit).toHaveBeenCalledTimes(1);
  });

  it.each([360, 1280])("shows the single account without a pooled row at %ipx", async (width) => {
    await page.viewport(width, 800);
    const presentations = accountReadings(["Alpha", "2026-10-25T18:00:00.000Z"]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );
    await expect.element(screen.getByRole(width === 360 ? "article" : "table")).toBeVisible();
    expect(screen.getByText("All accounts", { exact: true }).elements()).toHaveLength(0);
  });

  function twoShares() {
    const desk = EnvironmentId.make("desk");
    const reading = accountReadings(
      ["Alpha", "2026-10-25T18:00:00.000Z"],
      ["Beta", "2026-10-25T18:00:00.000Z"],
    ).get(desk)!;
    const providers = reading.serverConfig.providers.map((provider, index) => ({
      ...provider,
      displayName: "Work",
      auth: { ...provider.auth, email: index === 0 ? "amy@example.com" : "ann@example.com" },
      usageLimits: {
        ...provider.usageLimits,
        windows: [{ ...provider.usageLimits.windows[0]!, usedPercent: index === 0 ? 20 : 60 }],
      },
    }));
    return new Map([[desk, { ...reading, serverConfig: { providers } }]]);
  }

  it.each([360, 1280])(
    "shows distinguishable account shares by keyboard at %ipx",
    async (width) => {
      await page.viewport(width, 800);
      await using screen = await render(
        <UsageLimitsPooled presentations={twoShares()} now={Date.parse(checkedAt)} />,
      );
      const shares = screen.getByText("Account shares", { exact: true });
      await expect
        .element(screen.getByRole(width === 360 ? "article" : "table").first())
        .toBeVisible();
      expect(shares.elements()).toHaveLength(1);
      await expect.element(shares).toBeVisible();
      (shares.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      await expect.element(screen.getByText(/amy@example.com.*40% of pool/)).toBeVisible();
      await expect.element(screen.getByText(/ann@example.com.*20% of pool/)).toBeVisible();
    },
  );

  it.each([360, 1280])(
    "sizes unequal pooled segments against the full track at %ipx",
    async (width) => {
      await page.viewport(width, 800);
      await using screen = await render(
        <UsageLimitsPooled presentations={twoShares()} now={Date.parse(checkedAt)} />,
      );
      await expect
        .element(screen.getByRole(width === 360 ? "article" : "table").first())
        .toBeVisible();
      const meter = screen.getByRole("meter", { name: "5-hour", exact: true }).first();
      const track = meter.element().querySelector(':scope > [aria-hidden="true"]')!;
      const fullWidth = track.getBoundingClientRect().width;
      expect(fullWidth).toBeGreaterThan(0);
      expect(track.children).toHaveLength(2);
      expect(track.children[0]!.getBoundingClientRect().width / fullWidth).toBeCloseTo(0.4, 2);
      expect(track.children[1]!.getBoundingClientRect().width / fullWidth).toBeCloseTo(0.2, 2);
    },
  );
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
