import { createMemoryHistory } from "@tanstack/react-router";
import { EnvironmentId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The chat layout loads this lazily; its first transform would eat the first test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { axeViolations } from "../../../test/axe";
import { installFakeEnvironment, type FakeDriver } from "../../../test/fakeEnvironment";
import { headingOutlineProblems } from "../../../test/headingOutline";
import { render } from "../../../test/render";

import "~/index.css";

// The socket is the only fake layer.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const detected = (machine: string, provider = "codex") => ({
  environmentId: EnvironmentId.make(machine.toLowerCase()),
  step: {
    id: `${machine}-${provider}`,
    kind: "signed-out" as const,
    machine,
    instanceId: ProviderInstanceId.make(provider),
    driver: ProviderDriverKind.make(provider),
  },
});

// The mocked hook reads this store so a test can drop a sign-in and re-render.
const manualStepsStore = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    detected: [] as Array<unknown>,
    listeners,
    refreshing: false,
    refresh: vi.fn(),
    setRefreshing(next: boolean) {
      this.refreshing = next;
      for (const listener of listeners) listener();
    },
    set(next: Array<unknown>) {
      this.detected = next;
      for (const listener of listeners) listener();
    },
  };
});

vi.mock("../../state/manualSteps", async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");
  return {
    ...(await importOriginal<typeof import("../../state/manualSteps")>()),
    useManualSteps: () => {
      const entries = useSyncExternalStore(
        (listener) => {
          manualStepsStore.listeners.add(listener);
          return () => manualStepsStore.listeners.delete(listener);
        },
        () => manualStepsStore.detected,
      );
      const refreshing = useSyncExternalStore(
        (listener) => {
          manualStepsStore.listeners.add(listener);
          return () => manualStepsStore.listeners.delete(listener);
        },
        () => manualStepsStore.refreshing,
      );
      return {
        state: {
          refreshing,
          view: {
            status: "listed",
            count: entries.length + 1,
            classes: [],
            reviewEnvironmentId: null,
            chatHosts: [],
            readFailures: [
              {
                status: "failed",
                machine: "Laptop",
                environmentId: EnvironmentId.make("laptop"),
                reason: "token-rejected",
              },
            ],
            coverage: { read: 1, total: 2, oldestReadAt: "2025-01-01T00:00:00.000Z" },
            groups: [
              {
                machine: "Desk",
                steps: [],
                detected: entries.filter(
                  (entry) => (entry as ReturnType<typeof detected>).step.machine === "Desk",
                ),
              },
              {
                machine: "Laptop",
                steps: [],
                detected: entries.filter(
                  (entry) => (entry as ReturnType<typeof detected>).step.machine === "Laptop",
                ),
              },
            ],
          },
        },
        refresh: manualStepsStore.refresh,
      };
    },
  };
});

async function openManualSteps() {
  manualStepsStore.set([detected("Desk"), detected("Laptop")]);
  await page.viewport(1280, 800);
  const environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/manual-steps"] }));
  await router.load();
  const screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  return {
    router,
    async [Symbol.asyncDispose]() {
      await screen[Symbol.asyncDispose]();
      environment[Symbol.dispose]();
    },
  };
}

it("keeps a heading outline without skipped levels and no accessibility violations", async () => {
  await using _app = await openManualSteps();
  await expect.element(page.getByRole("heading", { name: "Laptop", level: 2 })).toBeVisible();
  const main = await page.getByRole("main").findElement();
  await expect.element(page.getByText(/1\/2 machines read · stale/)).toBeVisible();
  await expect.element(page.getByText(/ThreadPage refused the token/)).toBeVisible();
  await expect
    .element(page.getByRole("link", { name: "Connect ThreadPage" }))
    .toHaveAttribute("href", "/settings/threads?machine=laptop#threadpage-token");
  expect(headingOutlineProblems(main)).toEqual([]);
  expect(await axeViolations(main)).toEqual([]);
});

it("gives each sign-in one tab stop, the Sign in button, and Enter on it opens the account once", async () => {
  await using app = await openManualSteps();
  const rows = [...document.querySelectorAll("main ul li")].filter((row) =>
    row.textContent?.includes("Sign in"),
  );
  expect(rows).toHaveLength(2);
  const desk = rows[0]!;
  const stops = (row: Element) =>
    [...row.querySelectorAll<HTMLElement>("button, a[href], input, [tabindex]")].filter(
      (element) => element.tabIndex >= 0,
    );
  expect(stops(desk).map((element) => element.tagName)).toEqual(["BUTTON"]);
  expect(desk.querySelector('[role="button"]')).toBeNull();

  const signIn = page.getByRole("button", { name: "Sign in" }).first();
  await expect.element(signIn).toHaveAccessibleDescription(/Codex/);
  (await signIn.findElement()).focus();
  const before = app.router.history.length;
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(app.router.state.location.pathname).toBe("/settings/providers"));
  expect(app.router.history.length).toBe(before + 1);
});

it("keeps focus on Refresh while the steps refresh and ignores a second press", async () => {
  manualStepsStore.refresh.mockClear();
  await using _app = await openManualSteps();
  const refresh = page.getByRole("main").getByRole("button", { name: "Refresh" });
  await userEvent.click(refresh);
  manualStepsStore.setRefreshing(true);
  await expect.element(refresh).toHaveAttribute("aria-disabled", "true");
  await expect.element(refresh).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(manualStepsStore.refresh).toHaveBeenCalledOnce();

  manualStepsStore.setRefreshing(false);
  await expect.element(refresh).toHaveFocus();
  await expect.element(refresh).toHaveAttribute("aria-disabled", "false");
});

it("moves focus between sign-in buttons with the arrow, Home and End keys and recovers it when one goes", async () => {
  await using _app = await openManualSteps();
  manualStepsStore.set([
    detected("Desk", "codex"),
    detected("Desk", "claudeAgent"),
    detected("Desk", "cursor"),
  ]);
  const buttons = () => [
    ...document.querySelectorAll<HTMLElement>('main ul[aria-label^="Sign-ins on Desk"] button'),
  ];
  await vi.waitFor(() => expect(buttons()).toHaveLength(4));
  // The bulk "Sign in to all" button comes first, then one per sign-in.
  const [all, first, second, third] = buttons() as [
    HTMLElement,
    HTMLElement,
    ...Array<HTMLElement>,
  ];
  expect(all.textContent).toContain("3 providers");
  expect(all.textContent).toContain("Desk");
  first.focus();
  await userEvent.keyboard("{ArrowDown}");
  expect(document.activeElement).toBe(second);
  await userEvent.keyboard("{ArrowUp}");
  expect(document.activeElement).toBe(first);
  await userEvent.keyboard("{End}");
  expect(document.activeElement).toBe(third);
  await userEvent.keyboard("{Home}");
  expect(document.activeElement).toBe(all);

  second!.focus();
  manualStepsStore.set([detected("Desk", "codex"), detected("Desk", "cursor")]);
  await vi.waitFor(() => expect(buttons()).toHaveLength(3));
  expect(buttons()[0]?.textContent).toContain("2 providers");
  await vi.waitFor(() => expect(buttons()).toContain(document.activeElement as HTMLElement));
});
