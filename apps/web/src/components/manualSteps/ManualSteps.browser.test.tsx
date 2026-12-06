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

const detected = (machine: string) => ({
  environmentId: EnvironmentId.make(machine.toLowerCase()),
  step: {
    id: `${machine}-codex`,
    kind: "signed-out" as const,
    machine,
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
  },
});

vi.mock("../../state/manualSteps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/manualSteps")>()),
  useManualSteps: () => ({
    state: {
      refreshing: false,
      view: {
        status: "listed",
        count: 2,
        classes: [],
        reviewEnvironmentId: null,
        chatHosts: [],
        groups: [
          { machine: "Desk", steps: [], detected: [detected("Desk")] },
          { machine: "Laptop", steps: [], detected: [detected("Laptop")] },
        ],
      },
    },
    refresh: () => {},
  }),
}));

async function openManualSteps() {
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
  const main = page.getByRole("main").element();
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
  (signIn.element() as HTMLElement).focus();
  const before = app.router.history.length;
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(app.router.state.location.pathname).toBe("/settings/providers"));
  expect(app.router.history.length).toBe(before + 1);
});
