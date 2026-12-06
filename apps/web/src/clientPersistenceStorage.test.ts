import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

function getTestWindow(): Window & typeof globalThis {
  const localStorage = createLocalStorageStub();
  const testWindow = {
    localStorage,
  } as Window & typeof globalThis;
  vi.stubGlobal("window", testWindow);
  vi.stubGlobal("localStorage", localStorage);
  return testWindow;
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("clientPersistenceStorage", () => {
  it("keeps settings from a newer client through a known settings edit", async () => {
    const { localStorage } = getTestWindow();
    const key = "t3code:client-settings:v1";
    const futureSetting = { mode: "new" };
    localStorage.setItem(
      key,
      JSON.stringify({ futureSetting, redesignEnabled: true, wordWrap: false }),
    );
    const { readBrowserClientSettings, writeBrowserClientSettings } =
      await import("./clientPersistenceStorage");

    const loaded = readBrowserClientSettings()!;
    expect(loaded).not.toHaveProperty("futureSetting");
    writeBrowserClientSettings({ ...loaded, wordWrap: true });
    const saved = JSON.parse(localStorage.getItem(key)!);
    expect(saved).toMatchObject({ futureSetting, wordWrap: true });
    expect(saved).not.toHaveProperty("redesignEnabled");
  });

  it("returns migrated preferences when storage is read-only and retries persistence", async () => {
    const testWindow = getTestWindow();
    const original = JSON.stringify({ sidebarGroupBy: "machine", timestampFormat: "12-hour" });
    testWindow.localStorage.setItem("t3code:client-settings:v1", original);
    const write = vi.spyOn(testWindow.localStorage, "setItem").mockImplementationOnce(() => {
      throw new DOMException("Read-only storage", "SecurityError");
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { readBrowserClientSettings } = await import("./clientPersistenceStorage");
    const settings = readBrowserClientSettings();
    expect(settings).toMatchObject({ sidebarGroupByMachine: true, timestampFormat: "12-hour" });
    expect(testWindow.localStorage.getItem("t3code:client-settings:v1")).toBe(original);
    expect(warning).toHaveBeenCalled();
    expect(readBrowserClientSettings()).toEqual(settings);
    expect(write).toHaveBeenCalledTimes(2);
    expect(JSON.parse(testWindow.localStorage.getItem("t3code:client-settings:v1")!)).toEqual(
      settings,
    );
  });
  it("persists sidebar grouping migration once without losing other preferences", async () => {
    const testWindow = getTestWindow();
    testWindow.localStorage.setItem(
      "t3code:client-settings:v1",
      JSON.stringify({
        sidebarGroupBy: "machine",
        legacySidebarEnabled: true,
        sidebarGroupByProject: true,
        timestampFormat: "24-hour",
      }),
    );
    const write = vi.spyOn(testWindow.localStorage, "setItem");
    const { readBrowserClientSettings } = await import("./clientPersistenceStorage");
    const settings = readBrowserClientSettings();
    expect(settings).toMatchObject({
      sidebarGroupByProject: true,
      sidebarGroupByMachine: true,
      timestampFormat: "24-hour",
    });
    expect(settings).not.toHaveProperty("sidebarGroupBy");
    expect(settings).not.toHaveProperty("legacySidebarEnabled");
    expect(JSON.parse(testWindow.localStorage.getItem("t3code:client-settings:v1")!)).toEqual(
      settings,
    );
    expect(readBrowserClientSettings()).toEqual(settings);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.each(["not-json", '{"wordWrap":"invalid"}'])(
    "does not treat invalid saved settings as absent: %s",
    async (value) => {
      const testWindow = getTestWindow();
      testWindow.localStorage.setItem("t3code:client-settings:v1", value);
      const { readBrowserClientSettings } = await import("./clientPersistenceStorage");

      expect(() => readBrowserClientSettings()).toThrow(
        expect.objectContaining({
          _tag: "LocalStorageOperationError",
          operation: "decode",
          storageKey: "t3code:client-settings:v1",
        }),
      );
      expect(testWindow.localStorage.getItem("t3code:client-settings:v1")).toBe(value);
    },
  );

  it("preserves saved settings across a transient read failure", async () => {
    const testWindow = getTestWindow();
    const settings = { ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "12-hour" as const };
    testWindow.localStorage.setItem("t3code:client-settings:v1", JSON.stringify(settings));
    const write = vi.spyOn(testWindow.localStorage, "setItem");
    const failure = new Error("storage unavailable");
    vi.spyOn(testWindow.localStorage, "getItem").mockImplementationOnce(() => {
      throw failure;
    });
    const { readBrowserClientSettings } = await import("./clientPersistenceStorage");

    expect(() => readBrowserClientSettings()).toThrow(
      expect.objectContaining({
        _tag: "LocalStorageOperationError",
        operation: "read",
        storageKey: "t3code:client-settings:v1",
        cause: failure,
      }),
    );
    expect(readBrowserClientSettings()).toEqual(settings);
    expect(write).not.toHaveBeenCalled();
  });
});
