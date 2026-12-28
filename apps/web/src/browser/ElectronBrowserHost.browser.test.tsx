import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ThreadId,
  type ClientSettings,
  type DesktopPreviewBridge,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  getClientSettings: vi.fn<() => Promise<ClientSettings | null>>(),
  setClientSettings: vi.fn<(settings: ClientSettings) => Promise<void>>(),
  createTab: vi.fn<DesktopPreviewBridge["createTab"]>(),
  closeTab: vi.fn<DesktopPreviewBridge["closeTab"]>(),
  registerWebview: vi.fn<DesktopPreviewBridge["registerWebview"]>(),
  setShown: vi.fn<DesktopPreviewBridge["setShown"]>(),
  getPreviewConfig: vi.fn<DesktopPreviewBridge["getPreviewConfig"]>(),
}));

vi.mock(import("~/env"), async (original) => ({ ...(await original()), isElectron: true }));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));

vi.mock(import("~/localApi"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    ensureLocalApi: () => ({ ...actual.ensureLocalApi(), persistence: mocks as never }),
  };
});

// This window's own server, whose tabs it renders itself.
vi.mock(import("~/state/primaryEnvironment"), async (original) => ({
  ...(await original()),
  primaryEnvironmentIdAtom: Atom.make(EnvironmentId.make("host-webview-order")) as never,
}));

// The Electron desktop bridge; a browser has none.
vi.mock(import("~/components/preview/previewBridge"), async (original) => ({
  ...(await original()),
  previewBridge: {
    createTab: mocks.createTab,
    closeTab: mocks.closeTab,
    registerWebview: mocks.registerWebview,
    setShown: mocks.setShown,
    getPreviewConfig: mocks.getPreviewConfig,
    onStateChange: () => () => {},
  } as never,
}));

vi.mock(import("~/components/preview/usePreviewBridge"), async (original) => ({
  ...(await original()),
  usePreviewBridge: () => undefined,
}));

import {
  __resetClientSettingsPersistenceForTests,
  ensureClientSettingsHydrated,
} from "~/hooks/useSettings";
import { reconcilePreviewServerSessions, resetPreviewStateForTests } from "~/previewStateStore";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { ElectronBrowserHost } from "./ElectronBrowserHost";

const threadRef = scopeThreadRef(
  EnvironmentId.make("host-webview-order"),
  ThreadId.make("thread-webview-order"),
);

const snapshot = (tabId: string, updatedAt: string): PreviewSessionSnapshot => ({
  threadId: threadRef.threadId,
  tabId,
  navStatus: { _tag: "Success", url: `https://example.com/${tabId}`, title: tabId },
  canGoBack: false,
  canGoForward: false,
  updatedAt,
});

function setup(): Disposable {
  __resetClientSettingsPersistenceForTests();
  mocks.getClientSettings.mockReset().mockResolvedValue(DEFAULT_CLIENT_SETTINGS);
  mocks.setClientSettings.mockReset().mockResolvedValue(undefined);
  mocks.createTab.mockReset().mockResolvedValue(undefined);
  mocks.closeTab.mockReset().mockResolvedValue(undefined);
  mocks.registerWebview.mockReset().mockResolvedValue(undefined);
  mocks.setShown.mockReset().mockResolvedValue(undefined);
  mocks.getPreviewConfig.mockReset().mockResolvedValue({
    partition: "persist:t3-preview-default",
    webPreferences: "contextIsolation=yes",
    preloadUrl: null,
  });
  return {
    [Symbol.dispose]() {
      resetPreviewStateForTests();
      __resetClientSettingsPersistenceForTests();
    },
  };
}

async function renderHost() {
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <AppAtomRegistryProvider>
        <ElectronBrowserHost />
      </AppAtomRegistryProvider>,
    ),
  );
  // Unmounting releases each tab on a close timer; run it now so it never fires in a later test.
  stack.defer(async () => {
    using _timers = fakeTimers();
    await screen.unmount();
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(() => ensureClientSettingsHydrated());
  const environment = stack.move();
  return { container: screen.container, [Symbol.asyncDispose]: () => environment.disposeAsync() };
}

describe("ElectronBrowserHost", () => {
  it("never moves a tab's webview when the server reorders tabs by last update", async () => {
    using _state = setup();
    reconcilePreviewServerSessions(threadRef, {
      sessions: [
        snapshot("tab_7", "2026-01-01T00:00:01.000Z"),
        snapshot("tab_8", "2026-01-01T00:00:02.000Z"),
      ],
      serverEpoch: "server-a",
      revision: 1,
    });
    await using screen = await renderHost();

    const host = screen.container.querySelector("[data-electron-browser-host]")!;
    const webviews = () => [...host.querySelectorAll("webview")];
    const before = webviews();
    expect(before.map((node) => node.getAttribute("data-preview-server-tab")).toSorted()).toEqual([
      "tab_7",
      "tab_8",
    ]);

    // Electron destroys a webview's guest when its element leaves the DOM, so a reorder that
    // detaches and re-inserts the element blanks the tab.
    const detached: Node[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) detached.push(...record.removedNodes);
    });
    observer.observe(host, { childList: true, subtree: true });

    await act(async () => {
      reconcilePreviewServerSessions(threadRef, {
        sessions: [
          snapshot("tab_8", "2026-01-01T00:00:02.000Z"),
          snapshot("tab_7", "2026-01-01T00:00:03.000Z"),
        ],
        serverEpoch: "server-a",
        revision: 2,
      });
    });
    observer.takeRecords().forEach((record) => detached.push(...record.removedNodes));
    observer.disconnect();

    expect(detached).toEqual([]);
    const after = webviews();
    expect(after).toHaveLength(2);
    expect(after.every((node, index) => node.isSameNode(before[index]!))).toBe(true);
  });

  it("tells the desktop app which tabs an agent opened", async () => {
    using _state = setup();
    reconcilePreviewServerSessions(threadRef, {
      sessions: [
        { ...snapshot("tab_person", "2026-01-01T00:00:01.000Z"), runtime: "server" },
        {
          ...snapshot("tab_agent", "2026-01-01T00:00:02.000Z"),
          runtime: "server",
          automationOwner: "agent-1",
        },
        {
          ...snapshot("tab_link", "2026-01-01T00:00:03.000Z"),
          runtime: "server",
          agentOpened: true,
        },
        // The person followed a link in the agent's page, whose owner the new tab takes.
        {
          ...snapshot("tab_followed", "2026-01-01T00:00:04.000Z"),
          runtime: "server",
          automationOwner: "agent-1",
          agentOpened: false,
        },
      ],
      serverEpoch: "server-a",
      revision: 1,
    });
    await using _screen = await renderHost();

    await vi.waitFor(() => expect(mocks.createTab).toHaveBeenCalledTimes(4));
    expect(mocks.createTab).toHaveBeenCalledWith(
      expect.stringContaining("tab_agent"),
      expect.objectContaining({
        serverTab: { threadId: threadRef.threadId, tabId: "tab_agent" },
        agentOpened: true,
      }),
    );
    expect(mocks.createTab).toHaveBeenCalledWith(
      expect.stringContaining("tab_link"),
      expect.objectContaining({ agentOpened: true }),
    );
    for (const tabId of ["tab_person", "tab_followed"]) {
      const [, person] = mocks.createTab.mock.calls.find(([id]) => id.includes(tabId))!;
      expect(person?.serverTab).toEqual({ threadId: threadRef.threadId, tabId });
      expect(person?.agentOpened).toBeUndefined();
    }
  });

  it.each([
    ["keeps", "registers on its second try", []],
    ["replaces", "crashed before its second try", ["render-process-gone"]],
  ])("%s a webview that %s", async (outcome, _guest, before) => {
    using _state = setup();
    using _error = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.registerWebview.mockRejectedValueOnce(new Error("The tab is gone."));
    reconcilePreviewServerSessions(threadRef, {
      sessions: [snapshot("tab_1", "2026-01-01T00:00:01.000Z")],
      serverEpoch: "server-a",
      revision: 1,
    });
    await using screen = await renderHost();
    const webview = () => screen.container.querySelector("webview")!;
    const guest = Object.assign(webview(), { getWebContentsId: () => 5 });
    // The retry waits on a timer, which must not run out before the guest registers.
    using _timers = fakeTimers();
    const fire = (type: string) =>
      act(async () => {
        guest.dispatchEvent(new Event(type));
        await vi.advanceTimersByTimeAsync(0);
      });

    await fire("did-attach");
    for (const type of before) await fire(type);
    await fire("dom-ready");
    expect(mocks.registerWebview).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(60_000));

    expect(webview().isSameNode(guest)).toBe(outcome === "keeps");
  });

  it("tries a tab again on time when the computer's clock was set back", async () => {
    using _state = setup();
    using _error = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.createTab.mockRejectedValue(new Error("The desktop is not ready."));
    reconcilePreviewServerSessions(threadRef, {
      sessions: [snapshot("tab_1", "2026-01-01T00:00:01.000Z")],
      serverEpoch: "server-a",
      revision: 1,
    });
    using _timers = fakeTimers();
    await using screen = await renderHost();
    const webview = () => screen.container.querySelector("webview")!;
    const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    /** Whether the tab's webview gave way to a new one, which tries again. */
    const triesAgainAfter = async (ms: number) => {
      const before = webview();
      await later(ms);
      return !webview().isSameNode(before);
    };

    expect(await triesAgainAfter(250)).toBe(true);
    expect(await triesAgainAfter(500)).toBe(true);
    vi.setSystemTime(Date.now() - 3_600_000);
    expect(await triesAgainAfter(1_000)).toBe(true);
    // The next try waits until 30 seconds after the first.
    expect(await triesAgainAfter(28_000)).toBe(false);
    expect(await triesAgainAfter(500)).toBe(true);
  });

  it.each(["registered", "created"])(
    "replaces a tab's webview when it was not %s",
    async (step) => {
      using _state = setup();
      using error = vi.spyOn(console, "error").mockImplementation(() => {});
      const failing = step === "created" ? mocks.createTab : mocks.registerWebview;
      failing.mockRejectedValueOnce(new Error("The tab is gone."));
      reconcilePreviewServerSessions(threadRef, {
        sessions: [snapshot("tab_1", "2026-01-01T00:00:01.000Z")],
        serverEpoch: "server-a",
        revision: 1,
      });
      await using screen = await renderHost();
      const webview = () => screen.container.querySelector("webview")!;
      // Electron gives its webview element a guest; this browser's has none.
      const attachGuest = (id: number) =>
        act(async () => {
          const element = Object.assign(webview(), { getWebContentsId: () => id });
          element.dispatchEvent(new Event("did-attach"));
          await vi.waitFor(() =>
            expect(mocks.registerWebview).toHaveBeenLastCalledWith(expect.any(String), id),
          );
        });

      // The desktop never loads the page of a guest it could not register.
      const blank = webview();
      if (step === "registered") await attachGuest(5);
      await vi.waitFor(() => expect(webview().isSameNode(blank)).toBe(false));
      expect(error).toHaveBeenCalledWith(
        "Failed to register the browser tab's webview",
        expect.any(Error),
      );

      const replacement = webview();
      await attachGuest(6);
      await vi.waitFor(() => expect(mocks.setShown).toHaveBeenCalled());
      expect(webview().isSameNode(replacement)).toBe(true);
      expect(failing).toHaveBeenCalledTimes(2);
    },
  );
});
