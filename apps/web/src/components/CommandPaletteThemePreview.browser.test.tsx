import type { EnvironmentTheme } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { dispatchCommandPalette, useCommandPaletteStore } from "../commandPaletteStore";
import {
  getRenderedAppearance,
  refreshTheme,
  setAppearanceMode,
  setTheme,
} from "../hooks/useTheme";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import {
  applyThemeColorPreview,
  getThemeColorsForMode,
  getThemeDefinition,
  getThemePreviewAppearance,
  getThemePreviewKind,
  invalidateCustomThemes,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
  THEME_PREVIEW_ID,
  THEME_SCHEDULE_STORAGE_KEY,
  CUSTOM_THEMES_STORAGE_KEY,
  toCanonicalThemeColor,
  updateCustomTheme,
} from "../themePalette";
import { CommandPalette } from "./CommandPalette";
import { useThemeEditorStore } from "./settings/themeEditorStore";
import { AnchoredToastProvider, ToastProvider } from "./ui/toast";

const publishedThemes = vi.hoisted(() => ({
  atom: null as unknown as import("effect/reactivity").Atom.Writable<
    ReadonlyArray<EnvironmentTheme>
  >,
}));

vi.mock("../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  publishedThemes.atom = Atom.make<ReadonlyArray<EnvironmentTheme>>([]);
  return {
    ...actual,
    themeServerEnvironmentThemesAtom: publishedThemes.atom,
  };
});

const THEME_STORAGE_KEYS = [
  "t3code:theme",
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
  CUSTOM_THEMES_STORAGE_KEY,
  THEME_SCHEDULE_STORAGE_KEY,
] as const;

type ThemeDomSnapshot = Readonly<{
  themeId: string | undefined;
  isDark: boolean;
  renderedAppearance: "light" | "dark";
  previewAppearance: "light" | "dark" | null;
  previewKind: "editor" | "palette" | null;
  inlineCustomProperties: ReadonlyArray<readonly [string, string]>;
  computedBackground: string;
  rootBackgroundColor: string;
  bodyBackgroundColor: string;
  themeColorMeta: string | null;
}>;

function captureThemeDomSnapshot(): ThemeDomSnapshot {
  const root = document.documentElement;
  const inlineCustomProperties = Array.from(root.style)
    .filter((name) => name.startsWith("--"))
    .toSorted()
    .map((name) => [name, root.style.getPropertyValue(name)] as const);
  return {
    themeId: root.dataset.themeId,
    isDark: root.classList.contains("dark"),
    renderedAppearance: getRenderedAppearance(),
    previewAppearance: getThemePreviewAppearance(),
    previewKind: getThemePreviewKind(),
    inlineCustomProperties,
    computedBackground: getComputedStyle(root).getPropertyValue("--background").trim(),
    rootBackgroundColor: root.style.backgroundColor,
    bodyBackgroundColor: document.body.style.backgroundColor,
    themeColorMeta:
      document
        .querySelector<HTMLMetaElement>('meta[name="theme-color"]')
        ?.getAttribute("content") ?? null,
  };
}

function spyStartViewTransition() {
  const rootDocument = document as Omit<Document, "startViewTransition"> & {
    startViewTransition?: Document["startViewTransition"];
  };
  const original = rootDocument.startViewTransition;
  const spy = vi.fn<Document["startViewTransition"]>((callbackOptions) => {
    const update =
      typeof callbackOptions === "function" ? callbackOptions : callbackOptions?.update;
    void update?.();
    return {
      finished: Promise.resolve(),
      ready: Promise.resolve(),
      updateCallbackDone: Promise.resolve(),
      skipTransition: () => {},
      types: new Set() as unknown as ViewTransitionTypeSet,
    };
  });
  rootDocument.startViewTransition = spy;
  return {
    spy,
    [Symbol.dispose]: () => {
      if (original === undefined) {
        delete rootDocument.startViewTransition;
      } else {
        rootDocument.startViewTransition = original;
      }
    },
  };
}

function setup(initial?: { theme?: string; appearance?: "light" | "dark" }) {
  for (const key of THEME_STORAGE_KEYS) {
    window.localStorage.removeItem(key);
  }
  appAtomRegistry.set(publishedThemes.atom, []);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  useThemeEditorStore.setState(useThemeEditorStore.getInitialState(), true);
  invalidateCustomThemes();
  if (initial?.theme !== undefined) {
    setTheme(initial.theme);
  } else {
    setTheme("system");
  }
  if (initial?.appearance !== undefined) {
    setAppearanceMode(initial.appearance);
  }
  refreshTheme({ preservePreview: false });

  return {
    [Symbol.dispose]: () => {
      appAtomRegistry.set(publishedThemes.atom, []);
      useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
      useThemeEditorStore.setState(useThemeEditorStore.getInitialState(), true);
      for (const key of THEME_STORAGE_KEYS) {
        window.localStorage.removeItem(key);
      }
      invalidateCustomThemes();
      setTheme("system");
      document.documentElement.style.removeProperty("background-color");
      document.body.style.removeProperty("background-color");
      refreshTheme({ preservePreview: false });
    },
  };
}

function renderPalette() {
  return render(
    <AppAtomRegistryProvider>
      <ToastProvider>
        <AnchoredToastProvider>
          <CommandPalette>{null}</CommandPalette>
        </AnchoredToastProvider>
      </ToastProvider>
    </AppAtomRegistryProvider>,
  );
}

describe("CommandPalette live theme preview", () => {
  it("previews highlighted themes with real themeIds without storage writes or view transitions, and restores on Escape", async () => {
    using _cleanup = setup({ theme: "grove", appearance: "dark" });
    const sunnyTheme = {
      id: "sunny-paper",
      label: "Sunny Paper",
      appearance: "light" as const,
      colors: {
        ...getThemeDefinition("t3-chat")!.colors,
        canvas: "#fefae0",
      },
    };
    window.localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, JSON.stringify([sunnyTheme]));
    invalidateCustomThemes();
    await using _screen = await renderPalette();

    const initialSnapshot = captureThemeDomSnapshot();
    expect(initialSnapshot.themeId).toBe("grove");
    expect(initialSnapshot.isDark).toBe(true);
    expect(initialSnapshot.previewAppearance).toBeNull();
    expect(initialSnapshot.previewKind).toBeNull();

    using setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    using viewTransition = spyStartViewTransition();

    dispatchCommandPalette({ _tag: "OpenChangeTheme" });
    await expect.element(page.getByText("T3.CodeShip")).toBeVisible();
    expect(captureThemeDomSnapshot()).toEqual(initialSnapshot);

    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(() => document.documentElement.dataset.themeId).toBeUndefined();
    expect(getThemePreviewKind()).toBe("palette");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    const standardBg = getComputedStyle(document.documentElement)
      .getPropertyValue("--background")
      .trim();
    expect(standardBg).not.toBe("");
    expect(standardBg).not.toBe(initialSnapshot.computedBackground);

    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(() => document.documentElement.dataset.themeId).toBe("t3-chat");
    expect(getThemePreviewKind()).toBe("palette");
    expect(document.documentElement.style.getPropertyValue("--app-theme-canvas")).not.toBe("");

    const input = page.getByPlaceholder("Search...");
    await userEvent.fill(input, "Paper & Graphite");
    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(() => document.documentElement.dataset.themeId).toBe("paper-graphite");
    expect(document.documentElement.style.getPropertyValue("--terminal-ansi-1")).toBe("#d55044");
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    await userEvent.fill(input, "Sunny Paper");
    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(() => document.documentElement.dataset.themeId).toBe("sunny-paper");
    expect(document.documentElement.style.getPropertyValue("--app-theme-canvas")).toBe(
      getThemeDefinition("sunny-paper")!.colors.canvas,
    );
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.style.getPropertyValue("--terminal-ansi-1")).toBe("");
    expect(getThemePreviewAppearance()).toBe("light");
    expect(getThemePreviewKind()).toBe("palette");

    const writtenThemeKeys = setItemSpy.mock.calls
      .map(([key]) => key)
      .filter((key) => THEME_STORAGE_KEYS.includes(key as (typeof THEME_STORAGE_KEYS)[number]));
    expect(writtenThemeKeys).toEqual([]);
    expect(viewTransition.spy).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.documentElement.dataset.themeId).toBe("grove");
    expect(captureThemeDomSnapshot()).toEqual(initialSnapshot);
  });

  it("restores Standard completely (including chrome backgroundColor and theme-color meta) after previewing a palette theme", async () => {
    using _cleanup = setup({ theme: "dark", appearance: "dark" });
    await using _screen = await renderPalette();

    const initialSnapshot = captureThemeDomSnapshot();
    expect(initialSnapshot.themeId).toBeUndefined();
    expect(initialSnapshot.isDark).toBe(true);
    expect(initialSnapshot.rootBackgroundColor).not.toBe("");
    expect(initialSnapshot.themeColorMeta).toBe(initialSnapshot.rootBackgroundColor);

    dispatchCommandPalette({ _tag: "OpenChangeTheme" });
    const submenuInput = page.getByPlaceholder("Search...");
    await expect.element(submenuInput).toBeVisible();
    await userEvent.fill(submenuInput, "Ember");
    await userEvent.keyboard("{ArrowDown}");

    await expect.poll(() => document.documentElement.dataset.themeId).toBe("ember");
    expect(getThemePreviewKind()).toBe("palette");
    expect(document.documentElement.style.backgroundColor).not.toBe(
      initialSnapshot.rootBackgroundColor,
    );

    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.documentElement.dataset.themeId).toBeUndefined();
    expect(captureThemeDomSnapshot()).toEqual(initialSnapshot);
  });

  it("previews on mouse hover and restores on backdrop dismissal, Backspace, and highlight clear", async () => {
    using _cleanup = setup({ theme: "grove", appearance: "dark" });
    await using _screen = await renderPalette();

    const initialSnapshot = captureThemeDomSnapshot();
    const emberDarkCanvas = getThemeColorsForMode(getThemeDefinition("ember")!, "dark")!.canvas;

    openCommandPalette({});
    const rootInput = page.getByPlaceholder("Search commands, projects, and threads...");
    await expect.element(rootInput).toHaveFocus();
    await userEvent.click(page.getByText("Change theme"));
    await expect.element(page.getByText("T3.CodeShip")).toBeVisible();

    const submenuInput = page.getByPlaceholder("Search...");
    await userEvent.fill(submenuInput, "Ember");
    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(() => document.documentElement.dataset.themeId).toBe("ember");

    await userEvent.clear(submenuInput);
    await expect.element(page.getByText("T3.CodeShip")).toBeVisible();
    await userEvent.keyboard("{Backspace}");

    await expect
      .element(page.getByPlaceholder("Search commands, projects, and threads..."))
      .toBeVisible();
    await expect.poll(() => document.documentElement.dataset.themeId).toBe("grove");
    expect(captureThemeDomSnapshot()).toEqual(initialSnapshot);

    await userEvent.fill(rootInput, "ember");
    await expect.element(page.getByText("Change theme: Ember")).toBeVisible();
    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(() => document.documentElement.dataset.themeId).toBe("ember");

    await userEvent.clear(rootInput);
    await expect.poll(() => document.documentElement.dataset.themeId).toBe("grove");
    expect(captureThemeDomSnapshot()).toEqual(initialSnapshot);

    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByTestId("command-palette")).not.toBeInTheDocument();

    dispatchCommandPalette({ _tag: "OpenChangeTheme" });
    await expect.element(page.getByText("Ember")).toBeVisible();
    await userEvent.hover(page.getByText("Ember"));
    await expect.poll(() => document.documentElement.dataset.themeId).toBe("ember");
    expect(document.documentElement.style.getPropertyValue("--app-theme-canvas")).toBe(
      emberDarkCanvas,
    );

    const backdrop = document.querySelector<HTMLElement>('[data-slot="command-dialog-backdrop"]');
    expect(backdrop).not.toBeNull();
    await userEvent.click(page.elementLocator(backdrop!), { position: { x: 4, y: 4 } });
    await expect.element(page.getByTestId("command-palette")).not.toBeInTheDocument();
    await expect.poll(() => document.documentElement.dataset.themeId).toBe("grove");
    expect(captureThemeDomSnapshot()).toEqual(initialSnapshot);
  });

  it("commits Standard and re-selected starting themes cleanly, and restores stored theme on save failure", async () => {
    using _cleanup = setup({ theme: "grove", appearance: "dark" });
    await using _screen = await renderPalette();

    using viewTransition = spyStartViewTransition();
    const groveDarkCanvas = getThemeColorsForMode(getThemeDefinition("grove")!, "dark")!.canvas;

    dispatchCommandPalette({ _tag: "OpenChangeTheme" });
    await expect.element(page.getByText("T3.CodeShip")).toBeVisible();
    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(() => document.documentElement.dataset.themeId).toBeUndefined();
    expect(getThemePreviewKind()).toBe("palette");

    await userEvent.keyboard("{Enter}");
    await expect.poll(() => getThemePreviewKind()).toBeNull();
    expect(document.documentElement.dataset.themeId).toBeUndefined();
    expect(getThemePreviewAppearance()).toBeNull();
    expect(window.localStorage.getItem("t3code:theme")).toBe("dark");
    expect(viewTransition.spy).not.toHaveBeenCalled();

    setTheme("grove");
    refreshTheme({ preservePreview: false });
    const groveSnapshot = captureThemeDomSnapshot();
    expect(groveSnapshot.themeId).toBe("grove");

    dispatchCommandPalette({ _tag: "OpenChangeTheme" });
    await expect.element(page.getByText("T3 Chat")).toBeVisible();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    await expect.poll(() => document.documentElement.dataset.themeId).toBe("t3-chat");

    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(() => document.documentElement.dataset.themeId).toBe("grove");
    expect(document.documentElement.style.getPropertyValue("--app-theme-canvas")).toBe(
      groveDarkCanvas,
    );
    expect(getThemePreviewKind()).toBe("palette");
    await userEvent.keyboard("{Enter}");

    await expect.poll(() => getThemePreviewKind()).toBeNull();
    expect(document.documentElement.dataset.themeId).toBe("grove");
    expect(getThemePreviewAppearance()).toBeNull();

    dispatchCommandPalette({ _tag: "OpenChangeTheme" });
    const submenuInput = page.getByPlaceholder("Search...");
    await expect.element(submenuInput).toBeVisible();
    await userEvent.fill(submenuInput, "Ember");
    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(() => document.documentElement.dataset.themeId).toBe("ember");

    {
      using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      using _failWrite = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("QuotaExceededError");
      });
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByText("Couldn't save theme selection")).toBeVisible();
    }

    await expect.poll(() => document.documentElement.dataset.themeId).toBe("grove");
    expect(captureThemeDomSnapshot()).toEqual(groveSnapshot);
  });

  it("preserves an active theme editor draft preview while browsing and committing (both success and failure)", async () => {
    using _cleanup = setup({ theme: "grove", appearance: "dark" });
    await using _screen = await renderPalette();

    const emberColors = getThemeDefinition("ember")!.colors;
    const draftColors = {
      ...emberColors,
      canvas: "#123456",
    };
    useThemeEditorStore.getState().openThemeEditor({
      editingThemeId: null,
      seedThemeId: "ember",
      seedName: null,
      initialAppearance: "light",
    });
    applyThemeColorPreview(draftColors, "light");

    dispatchCommandPalette({ _tag: "OpenChangeTheme" });
    await expect.element(page.getByText("T3.CodeShip")).toBeVisible();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    expect(document.documentElement.dataset.themeId).toBe(THEME_PREVIEW_ID);
    expect(getThemePreviewKind()).toBe("editor");
    expect(document.documentElement.style.getPropertyValue("--app-theme-canvas")).toBe("#123456");
    expect(getThemePreviewAppearance()).toBe("light");

    await userEvent.keyboard("{Enter}");
    await expect.poll(() => window.localStorage.getItem("t3code:theme")).toBe("t3-chat");
    expect(document.documentElement.dataset.themeId).toBe(THEME_PREVIEW_ID);
    expect(getThemePreviewKind()).toBe("editor");
    expect(document.documentElement.style.getPropertyValue("--app-theme-canvas")).toBe("#123456");
    expect(getThemePreviewAppearance()).toBe("light");

    dispatchCommandPalette({ _tag: "OpenChangeTheme" });
    const submenuInput = page.getByPlaceholder("Search...");
    await expect.element(submenuInput).toBeVisible();
    await userEvent.fill(submenuInput, "Ocean");
    await userEvent.keyboard("{ArrowDown}");
    {
      using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      using _failWrite = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("QuotaExceededError");
      });
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByText("Couldn't save theme selection")).toBeVisible();
    }

    expect(document.documentElement.dataset.themeId).toBe(THEME_PREVIEW_ID);
    expect(getThemePreviewKind()).toBe("editor");
    expect(document.documentElement.style.getPropertyValue("--app-theme-canvas")).toBe("#123456");
    expect(getThemePreviewAppearance()).toBe("light");
  });

  it("previews two-mode and Standard themes in dark when starting from a light-only base theme with dark appearanceMode", async () => {
    using _cleanup = setup();
    const sunnyTheme = {
      id: "sunny-paper",
      label: "Sunny Paper",
      appearance: "light" as const,
      colors: {
        ...getThemeDefinition("t3-chat")!.colors,
        canvas: "#fefae0",
      },
    };
    window.localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, JSON.stringify([sunnyTheme]));
    invalidateCustomThemes();
    setTheme("sunny-paper");
    setAppearanceMode("dark");
    refreshTheme({ preservePreview: false });

    await using _screen = await renderPalette();

    const groveDarkCanvas = getThemeColorsForMode(getThemeDefinition("grove")!, "dark")!.canvas;
    expect(document.documentElement.dataset.themeId).toBe("sunny-paper");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(getRenderedAppearance()).toBe("light");

    dispatchCommandPalette({ _tag: "OpenChangeTheme" });
    await expect.element(page.getByText("T3.CodeShip")).toBeVisible();
    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(() => document.documentElement.dataset.themeId).toBeUndefined();
    expect(getThemePreviewKind()).toBe("palette");
    expect(getThemePreviewAppearance()).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    const standardPreviewSnapshot = captureThemeDomSnapshot();

    await userEvent.keyboard("{Enter}");
    await expect.poll(() => getThemePreviewKind()).toBeNull();
    const standardCommittedSnapshot = captureThemeDomSnapshot();
    expect(standardCommittedSnapshot.isDark).toBe(true);
    expect(standardCommittedSnapshot.renderedAppearance).toBe("dark");
    expect(standardCommittedSnapshot.computedBackground).toBe(
      standardPreviewSnapshot.computedBackground,
    );
    expect(standardCommittedSnapshot.inlineCustomProperties).toEqual(
      standardPreviewSnapshot.inlineCustomProperties,
    );

    setTheme("sunny-paper");
    setAppearanceMode("dark");
    refreshTheme({ preservePreview: false });
    expect(document.documentElement.classList.contains("dark")).toBe(false);

    dispatchCommandPalette({ _tag: "OpenChangeTheme" });
    const submenuInput = page.getByPlaceholder("Search...");
    await expect.element(submenuInput).toBeVisible();
    await userEvent.fill(submenuInput, "Grove");
    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(() => document.documentElement.dataset.themeId).toBe("grove");
    expect(getThemePreviewKind()).toBe("palette");
    expect(getThemePreviewAppearance()).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.style.getPropertyValue("--app-theme-canvas")).toBe(
      groveDarkCanvas,
    );
    const grovePreviewSnapshot = captureThemeDomSnapshot();

    await userEvent.keyboard("{Enter}");
    await expect.poll(() => getThemePreviewKind()).toBeNull();
    const groveCommittedSnapshot = captureThemeDomSnapshot();
    expect(groveCommittedSnapshot.isDark).toBe(true);
    expect(groveCommittedSnapshot.renderedAppearance).toBe("dark");
    expect(groveCommittedSnapshot.inlineCustomProperties).toEqual(
      grovePreviewSnapshot.inlineCustomProperties,
    );
  });

  it("refreshes DOM colors immediately when a highlighted environment or custom theme updates under the same id", async () => {
    using _cleanup = setup({ theme: "grove", appearance: "dark" });
    const customV1 = {
      id: "sunny-paper",
      label: "Sunny Paper",
      appearance: "light" as const,
      colors: {
        ...getThemeDefinition("t3-chat")!.colors,
        canvas: "#fefae0",
      },
    };
    window.localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, JSON.stringify([customV1]));
    invalidateCustomThemes();
    appAtomRegistry.set(publishedThemes.atom, [
      {
        id: "nightfall",
        name: "Nightfall",
        appearance: "dark",
        colors: { canvas: "#1a1b26", accent: "#7aa2f7" },
      },
    ]);

    await using _screen = await renderPalette();

    dispatchCommandPalette({ _tag: "OpenChangeTheme" });
    const submenuInput = page.getByPlaceholder("Search...");
    await expect.element(submenuInput).toBeVisible();
    await userEvent.fill(submenuInput, "Nightfall");
    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(() => document.documentElement.dataset.themeId).toBe("nightfall");
    expect(document.documentElement.style.getPropertyValue("--app-theme-canvas")).toBe(
      toCanonicalThemeColor("#1a1b26"),
    );

    await act(() => {
      appAtomRegistry.set(publishedThemes.atom, [
        {
          id: "nightfall",
          name: "Nightfall",
          appearance: "dark",
          colors: { canvas: "#2b1d3d", accent: "#f7768e" },
        },
      ]);
    });

    await expect
      .poll(() => document.documentElement.style.getPropertyValue("--app-theme-canvas"))
      .toBe(toCanonicalThemeColor("#2b1d3d"));
    expect(document.documentElement.style.getPropertyValue("--app-theme-accent")).toBe(
      toCanonicalThemeColor("#f7768e"),
    );
    expect(getThemePreviewKind()).toBe("palette");

    await userEvent.fill(submenuInput, "Sunny Paper");
    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(() => document.documentElement.dataset.themeId).toBe("sunny-paper");
    expect(document.documentElement.style.getPropertyValue("--app-theme-canvas")).toBe(
      toCanonicalThemeColor("#fefae0"),
    );

    await act(() => {
      updateCustomTheme({
        ...getThemeDefinition("sunny-paper")!,
        colors: {
          ...getThemeDefinition("sunny-paper")!.colors,
          canvas: "#e0f2fe",
        },
      });
    });

    await expect
      .poll(() => document.documentElement.style.getPropertyValue("--app-theme-canvas"))
      .toBe(toCanonicalThemeColor("#e0f2fe"));
    expect(getThemePreviewKind()).toBe("palette");
  });
});
