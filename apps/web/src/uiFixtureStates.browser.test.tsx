import type * as Context from "effect/Context";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { THEME_STORAGE_KEY, getThemeSnapshot } from "~/hooks/useTheme";
import {
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
} from "~/themePalette";
import type { FakeDriver } from "../test/fakeEnvironment";
import {
  mountUiFixtureState,
  UI_FIXTURE_STATE_NAMES,
  UI_FIXTURE_THEMES,
  type UiFixtureStateName,
  type UiFixtureTheme,
} from "../test/uiFixtureStates";

// The socket is the only fake layer.
vi.mock("../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const cases: Array<readonly [UiFixtureStateName, UiFixtureTheme]> = UI_FIXTURE_STATE_NAMES.flatMap(
  (state) => UI_FIXTURE_THEMES.map((theme) => [state, theme] as const),
);

describe("uiFixtureStates", () => {
  it.each(cases)("mounts %s in %s theme", async (stateName, theme) => {
    await using fixture = await mountUiFixtureState(stateName, { theme });

    expect(fixture.theme).toBe(theme);
    expect(document.documentElement.classList.contains("dark")).toBe(theme === "dark");
    await expect.element(page.getByTestId("composer-editor")).toBeVisible();

    switch (stateName) {
      case "idle": {
        await expect.element(page.getByText("Thread fixture-idle-secondary").first()).toBeVisible();
        expect(document.querySelectorAll("[data-slot=composer-banner]")).toHaveLength(0);
        break;
      }
      case "working": {
        await expect.element(page.getByText("Thread fixture-working-2").first()).toBeVisible();
        await expect.element(page.getByText("Thread fixture-working-3").first()).toBeVisible();
        await expect.element(page.getByText("Working").first()).toBeVisible();
        break;
      }
      case "failure": {
        await expect
          .element(page.getByText("Provider exited unexpectedly (code 1)").first())
          .toBeVisible();
        await expect
          .element(page.getByRole("button", { name: /Thread failed/ }).first())
          .toBeVisible();
        break;
      }
      case "needs-you": {
        await expect
          .element(page.getByText("Which migration path should run first?").first())
          .toBeVisible();
        await expect.element(page.getByText("Needs you").first()).toBeVisible();
        break;
      }
      case "notice-overflow": {
        const more = page.getByTestId("thread-notice-more");
        await expect.element(more).toBeVisible();
        await expect.element(more).toHaveTextContent("+2·Provider status");
        break;
      }
      case "calm": {
        expect(document.documentElement.dataset.statusColors).toBe("calm");
        expect(document.documentElement.dataset.motion).toBe("calm");
        expect(document.documentElement.dataset.interfaceDensity).toBe("compact");
        await expect.element(page.getByText("Thread fixture-working-2").first()).toBeVisible();
        break;
      }
    }
  });

  it("restores real theme storage keys, halves, and root attributes on dispose", async () => {
    const keys = [
      THEME_STORAGE_KEY,
      THEME_APPEARANCE_MODE_STORAGE_KEY,
      THEME_HALVES_STORAGE_KEY,
      THEME_FOLLOW_SYSTEM_STORAGE_KEY,
      "t3code:sidebar:working-expanded",
    ] as const;
    const savedHalves = JSON.stringify({ light: "ocean", dark: "paper-graphite" });
    window.localStorage.setItem(THEME_HALVES_STORAGE_KEY, savedHalves);
    using _cleanupHalves = {
      [Symbol.dispose]: () => window.localStorage.removeItem(THEME_HALVES_STORAGE_KEY),
    };
    const beforeStorage = keys.map((key) => [key, window.localStorage.getItem(key)] as const);
    const beforeDark = document.documentElement.classList.contains("dark");
    const beforeDataset = { ...document.documentElement.dataset };

    {
      await using fixture = await mountUiFixtureState("calm", { theme: "dark" });
      expect(fixture.theme).toBe("dark");
      expect(document.documentElement.classList.contains("dark")).toBe(true);
      expect(document.documentElement.dataset.statusColors).toBe("calm");
    }

    expect(keys.map((key) => [key, window.localStorage.getItem(key)] as const)).toEqual(
      beforeStorage,
    );
    expect(getThemeSnapshot().themeHalves).toEqual({ light: "ocean", dark: "paper-graphite" });
    expect(document.documentElement.classList.contains("dark")).toBe(beforeDark);
    expect({ ...document.documentElement.dataset }).toEqual(beforeDataset);
  });
});
