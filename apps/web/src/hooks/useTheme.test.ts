import { describe, expect, it, vi } from "vite-plus/test";

// Loads the module graph before the tests' time limit starts. Each test imports it again after a reset.
import "./useTheme";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  };
});

interface ThemeTestEnvOptions {
  readonly initialStorage?: Readonly<Record<string, string>>;
  readonly systemDark?: boolean;
}

async function createThemeTestEnv(options: ThemeTestEnvOptions = {}) {
  const storage = new Map<string, string>(Object.entries(options.initialStorage ?? {}));
  const rootStyles = new Map<string, string>();
  const bodyStyles = new Map<string, string>();
  const classes = new Set<string>();
  const dataset: Record<string, string | undefined> = {};
  const metaContent = new Map<string, string>();
  const desktopSetTheme = vi.fn(async () => {});
  const localStorageSetItem = vi.fn((key: string, value: string) => {
    storage.set(key, value);
  });

  const makeStyle = (map: Map<string, string>) => ({
    setProperty: (name: string, value: string) => map.set(name, value),
    removeProperty: (name: string) => map.delete(name),
    get backgroundColor() {
      return map.get("background-color") ?? "";
    },
    set backgroundColor(value: string) {
      if (value) map.set("background-color", value);
      else map.delete("background-color");
    },
  });

  const headAppend = vi.fn();
  const rootElement = {
    dataset,
    classList: {
      toggle: (name: string, force?: boolean) => {
        if (force === true) classes.add(name);
        else if (force === false) classes.delete(name);
        else if (classes.has(name)) classes.delete(name);
        else classes.add(name);
      },
      add: (name: string) => classes.add(name),
      remove: (name: string) => classes.delete(name),
      contains: (name: string) => classes.has(name),
    },
    style: makeStyle(rootStyles),
    offsetHeight: 0,
  };
  const bodyElement = {
    style: makeStyle(bodyStyles),
  };

  const win: Record<string, unknown> = {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: localStorageSetItem,
      removeItem: (key: string) => {
        storage.delete(key);
      },
    },
    matchMedia: () => ({
      matches: options.systemDark ?? false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  vi.stubGlobal("window", win);

  vi.stubGlobal("document", {
    documentElement: rootElement,
    body: bodyElement,
    visibilityState: "visible",
    head: { append: headAppend },
    createElement: () => ({
      name: "",
      setAttribute: (name: string, value: string) => {
        if (name === "content") metaContent.set("theme-color", value);
      },
    }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  });

  vi.stubGlobal("getComputedStyle", (target: unknown) => {
    if (target === rootElement) {
      return {
        getPropertyValue: (name: string) =>
          name === "--app-chrome-background"
            ? (rootStyles.get("--app-theme-chrome") ?? "#121212")
            : (rootStyles.get(name) ?? ""),
      };
    }
    return {
      backgroundColor: bodyStyles.get("background-color") ?? "rgb(255, 255, 255)",
    };
  });

  const cancelAnimationFrameSpy = vi.fn();
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    cb();
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", cancelAnimationFrameSpy);

  vi.resetModules();
  const themePaletteModule = await import("../themePalette");
  themePaletteModule.invalidateCustomThemes();
  const useThemeModule = await import("./useTheme");
  win.desktopBridge = { setTheme: desktopSetTheme };

  return {
    useThemeModule,
    themePaletteModule,
    rootElement,
    dataset,
    classes,
    rootStyles,
    bodyStyles,
    storage,
    desktopSetTheme,
    localStorageSetItem,
    cancelAnimationFrameSpy,
    [Symbol.dispose]: () => {
      vi.unstubAllGlobals();
      vi.resetModules();
      themePaletteModule.invalidateCustomThemes();
    },
  };
}

describe("useTheme preview commit and restore", () => {
  it("setTheme exits palette preview and restores real themeId even when committing the already stored theme", async () => {
    using env = await createThemeTestEnv({
      initialStorage: {
        "t3code:theme": "grove",
        "t3code:theme-appearance-mode": "dark",
      },
    });
    const { setTheme, refreshTheme } = env.useThemeModule;
    const { applyThemePalettePreview, getThemePreviewAppearance, getThemePreviewKind } =
      env.themePaletteModule;

    expect(env.dataset.themeId).toBe("grove");
    expect(env.classes.has("dark")).toBe(true);

    applyThemePalettePreview("ember", "light");
    expect(env.dataset.themeId).toBe("ember");
    expect(env.classes.has("dark")).toBe(false);
    expect(getThemePreviewKind()).toBe("palette");
    expect(getThemePreviewAppearance()).toBe("light");

    refreshTheme({ preservePreview: true });
    expect(env.dataset.themeId).toBe("ember");
    expect(getThemePreviewKind()).toBe("palette");
    expect(getThemePreviewAppearance()).toBe("light");

    applyThemePalettePreview("grove", "light");
    expect(env.dataset.themeId).toBe("grove");
    expect(getThemePreviewKind()).toBe("palette");

    expect(setTheme("grove")).toBe(true);
    expect(env.dataset.themeId).toBe("grove");
    expect(env.classes.has("dark")).toBe(true);
    expect(getThemePreviewKind()).toBeNull();
    expect(getThemePreviewAppearance()).toBeNull();
  });

  it("cleans up palette inline background-color when previewing or committing Standard", async () => {
    using env = await createThemeTestEnv({
      initialStorage: {
        "t3code:theme": "grove",
        "t3code:theme-appearance-mode": "light",
      },
    });
    const { previewThemePalette, setTheme } = env.useThemeModule;
    const { getThemePreviewAppearance, getThemePreviewKind } = env.themePaletteModule;

    const groveChrome = env.rootStyles.get("--app-theme-chrome");
    expect(groveChrome).toBeDefined();
    expect(env.rootStyles.get("background-color")).toBe(groveChrome);
    expect(env.bodyStyles.get("background-color")).toBe(groveChrome);

    previewThemePalette("system", "light");
    expect(env.dataset.themeId).toBeUndefined();
    expect(getThemePreviewKind()).toBe("palette");
    expect(env.rootStyles.get("background-color")).toBe("rgb(255, 255, 255)");
    expect(env.bodyStyles.get("background-color")).toBe("rgb(255, 255, 255)");

    expect(setTheme("system")).toBe(true);
    expect(env.dataset.themeId).toBeUndefined();
    expect(getThemePreviewKind()).toBeNull();
    expect(getThemePreviewAppearance()).toBeNull();
  });

  it("setThemeHalf, clearThemeHalves, and setAppearanceMode exit palette preview while preserving editor preview", async () => {
    using env = await createThemeTestEnv({
      initialStorage: {
        "t3code:theme": "grove",
        "t3code:theme-appearance-mode": "dark",
        "t3code:theme-halves:v1": JSON.stringify({ dark: "paper-graphite" }),
      },
    });
    const { previewThemePalette, refreshTheme, setAppearanceMode, setTheme, useTheme } =
      env.useThemeModule;
    const { clearThemeHalves, setThemeHalf } = useTheme();
    const {
      applyThemeColorPreview,
      getStandardThemeColors,
      getThemePreviewAppearance,
      getThemePreviewKind,
      THEME_PREVIEW_ID,
    } = env.themePaletteModule;

    expect(env.dataset.themeId).toBe("paper-graphite");
    env.localStorageSetItem.mockClear();
    env.desktopSetTheme.mockClear();

    previewThemePalette("ember", "dark");
    expect(env.dataset.themeId).toBe("ember");
    expect(getThemePreviewKind()).toBe("palette");
    expect(env.localStorageSetItem).not.toHaveBeenCalled();
    expect(env.desktopSetTheme).not.toHaveBeenCalled();

    expect(setThemeHalf("dark", "paper-graphite")).toBe(true);
    expect(env.dataset.themeId).toBe("paper-graphite");
    expect(getThemePreviewKind()).toBeNull();
    expect(getThemePreviewAppearance()).toBeNull();

    previewThemePalette("ocean", "light");
    expect(env.dataset.themeId).toBe("ocean");
    expect(clearThemeHalves()).toBe(true);
    expect(env.dataset.themeId).toBe("grove");
    expect(getThemePreviewKind()).toBeNull();

    previewThemePalette("ocean", "light");
    expect(setAppearanceMode("light")).toBe(true);
    expect(env.dataset.themeId).toBe("grove");
    expect(env.classes.has("dark")).toBe(false);
    expect(getThemePreviewKind()).toBeNull();

    const draftColors = { ...getStandardThemeColors("dark"), canvas: "#112233" };
    applyThemeColorPreview(draftColors, "dark");
    expect(env.dataset.themeId).toBe(THEME_PREVIEW_ID);
    expect(getThemePreviewKind()).toBe("editor");

    expect(setTheme("ember")).toBe(true);
    expect(setThemeHalf("light", "ocean")).toBe(true);
    expect(clearThemeHalves()).toBe(true);
    expect(setAppearanceMode("dark")).toBe(true);
    expect(env.dataset.themeId).toBe(THEME_PREVIEW_ID);
    expect(getThemePreviewKind()).toBe("editor");
    expect(env.rootStyles.get("--app-theme-canvas")).toBe("#112233");

    refreshTheme({ preservePreview: false });
    expect(env.dataset.themeId).toBe("ember");
    expect(getThemePreviewKind()).toBeNull();
  });

  it("suppresses transitions with a cancellable animation frame and skips duplicate palette previews", async () => {
    using env = await createThemeTestEnv({
      initialStorage: {
        "t3code:theme": "grove",
        "t3code:theme-appearance-mode": "dark",
      },
    });
    const pendingCallbacks = new Map<number, () => void>();
    let nextFrameId = 10;
    const rafSpy = vi.fn((cb: () => void) => {
      const id = nextFrameId++;
      pendingCallbacks.set(id, cb);
      return id;
    });
    const cafSpy = vi.fn((id: number) => {
      pendingCallbacks.delete(id);
    });
    vi.stubGlobal("requestAnimationFrame", rafSpy);
    vi.stubGlobal("cancelAnimationFrame", cafSpy);

    const { previewThemePalette } = env.useThemeModule;

    previewThemePalette("ember", "dark");
    expect(env.classes.has("no-transitions")).toBe(true);
    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(cafSpy).not.toHaveBeenCalled();

    previewThemePalette("ember", "dark");
    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(cafSpy).not.toHaveBeenCalled();

    previewThemePalette("ocean", "dark");
    expect(cafSpy).toHaveBeenCalledWith(10);
    expect(rafSpy).toHaveBeenCalledTimes(2);
    expect(env.classes.has("no-transitions")).toBe(true);

    pendingCallbacks.get(11)?.();
    expect(env.classes.has("no-transitions")).toBe(false);
  });

  it("resolves candidate preview appearance with cleared halves across dark, system, and scheduled modes", async () => {
    const sunnyTheme = {
      id: "sunny-paper",
      label: "Sunny Paper",
      appearance: "light" as const,
      colors: { canvas: "#fefae0" },
    };
    using env = await createThemeTestEnv({
      systemDark: true,
      initialStorage: {
        "t3code:themes:v1": JSON.stringify([sunnyTheme]),
        "t3code:theme": "sunny-paper",
        "t3code:theme-appearance-mode": "dark",
      },
    });
    const { resolveCandidateThemePreviewAppearance, setAppearanceMode, setTheme, useTheme } =
      env.useThemeModule;

    // Stored light-only theme resolves to light, while whole-theme candidates resolve to dark.
    expect(useTheme().resolvedTheme).toBe("light");
    expect(resolveCandidateThemePreviewAppearance("grove")).toBe("dark");
    expect(resolveCandidateThemePreviewAppearance("dark")).toBe("dark");
    expect(resolveCandidateThemePreviewAppearance("sunny-paper")).toBe("light");

    expect(setAppearanceMode("system")).toBe(true);
    expect(useTheme().resolvedTheme).toBe("light");
    expect(resolveCandidateThemePreviewAppearance("grove")).toBe("dark");
    expect(resolveCandidateThemePreviewAppearance("system")).toBe("dark");

    using _hours = vi.spyOn(Date.prototype, "getHours").mockReturnValue(22);
    using _minutes = vi.spyOn(Date.prototype, "getMinutes").mockReturnValue(0);
    expect(setAppearanceMode("scheduled")).toBe(true);
    expect(useTheme().resolvedTheme).toBe("light");
    expect(resolveCandidateThemePreviewAppearance("grove")).toBe("dark");
    expect(resolveCandidateThemePreviewAppearance("system")).toBe("dark");

    // Configured halves on the current setup are ignored for whole-theme candidates.
    expect(setAppearanceMode("dark")).toBe(true);
    expect(useTheme().setThemeHalf("dark", "ember")).toBe(true);
    expect(useTheme().resolvedTheme).toBe("dark");
    expect(resolveCandidateThemePreviewAppearance("sunny-paper")).toBe("light");
    expect(resolveCandidateThemePreviewAppearance("grove")).toBe("dark");

    expect(setTheme("grove")).toBe(true);
    expect(useTheme().resolvedTheme).toBe("dark");
  });

  it("refreshes an active palette preview in place when its definition updates under the same id", async () => {
    const customV1 = {
      id: "midnight-cobalt",
      label: "Midnight Cobalt",
      appearance: "dark" as const,
      colors: { canvas: "#09111f", accent: "#38bdf8" },
    };
    using env = await createThemeTestEnv({
      initialStorage: {
        "t3code:themes:v1": JSON.stringify([customV1]),
        "t3code:theme": "grove",
        "t3code:theme-appearance-mode": "dark",
      },
    });
    const { previewThemePalette, refreshTheme } = env.useThemeModule;
    const { getThemePreviewKind, invalidateCustomThemes, toCanonicalThemeColor } =
      env.themePaletteModule;

    previewThemePalette("midnight-cobalt", "dark");
    expect(getThemePreviewKind()).toBe("palette");
    expect(env.rootStyles.get("--app-theme-canvas")).toBe(toCanonicalThemeColor("#09111f"));

    env.storage.set(
      "t3code:themes:v1",
      JSON.stringify([{ ...customV1, colors: { canvas: "#1b2a4a", accent: "#f472b6" } }]),
    );
    invalidateCustomThemes();
    refreshTheme({ preservePreview: true });

    expect(getThemePreviewKind()).toBe("palette");
    expect(env.dataset.themeId).toBe("midnight-cobalt");
    expect(env.rootStyles.get("--app-theme-canvas")).toBe(toCanonicalThemeColor("#1b2a4a"));
    expect(env.rootStyles.get("--app-theme-accent")).toBe(toCanonicalThemeColor("#f472b6"));
  });
});
