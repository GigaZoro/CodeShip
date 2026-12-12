import "~/index.css";

import { describe, expect, it, vi } from "vite-plus/test";

import { act, render, stubGlobal } from "../../test/render";

vi.mock(import("~/env"), async (original) => ({ ...(await original()), isElectron: true }));

import { reserveTitlebarControlsSpace } from "../lib/titlebarControlsSpace";
import { WorkspaceTitlebarControls } from "./chat/PanelLayoutControls";
import { AppSidebarLayout } from "./AppSidebarLayout";

async function renderDesktopLayout(fullscreen: boolean, platform: string) {
  await using stack = new AsyncDisposableStack();
  stack.use(vi.spyOn(navigator, "platform", "get").mockReturnValue(platform));
  const listeners = new Set<(fullscreen: boolean) => void>();
  stack.use(
    stubGlobal("desktopBridge", {
      getWindowFullscreenState: () => fullscreen,
      onWindowFullscreenStateChange: (listener: (fullscreen: boolean) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onMenuAction: () => () => {},
      onTrackpadScrollBegin: () => () => {},
      onTrackpadScrollEnd: () => () => {},
      getClientSettings: async () => null,
      getLocalEnvironmentBootstraps: () => [],
    }),
  );
  const screen = stack.use(
    await render(
      <AppSidebarLayout>
        <header className="drag-region fixed inset-x-0 top-0 h-12" data-testid="titlebar">
          <WorkspaceTitlebarControls
            showMaximizeControl={false}
            rightPanelOpen={false}
            animationsActive={false}
            maximized={false}
            onToggleMaximized={() => {}}
          >
            <span className="block size-8" />
          </WorkspaceTitlebarControls>
        </header>
      </AppSidebarLayout>,
    ),
  );
  const environment = stack.move();
  return {
    header: screen.getByTestId("titlebar").element() as HTMLElement,
    appRegion: () =>
      getComputedStyle(screen.getByTestId("titlebar").element()).getPropertyValue(
        "-webkit-app-region",
      ),
    setFullscreen: (next: boolean) =>
      act(() => {
        for (const listener of listeners) listener(next);
      }),
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
  };
}

// regression: #19079
describe("window drag regions on desktop", () => {
  // A fullscreen window cannot move, and Electron sends a stray pointermove after a press
  // inside a drag region, which starts a tab drag and swallows the click.
  it.each(["MacIntel", "Win32", "Linux x86_64"])(
    "are off in native fullscreen and back after leaving it on %s",
    async (platform) => {
      await using layout = await renderDesktopLayout(true, platform);

      expect(layout.appRegion(), "titlebar in native fullscreen").not.toBe("drag");

      await layout.setFullscreen(false);

      expect(layout.appRegion(), "titlebar after leaving native fullscreen").toBe("drag");
    },
  );
});

it("moves the controls and reserved space together when fullscreen hides the native buttons", async () => {
  const root = document.documentElement;
  const previous = root.style.getPropertyValue("--workspace-controls-right");
  const wasOverlay = root.classList.contains("wco");
  root.classList.add("wco");
  root.style.setProperty("--workspace-controls-right", "96px");
  using _restore = {
    [Symbol.dispose]() {
      root.classList.toggle("wco", wasOverlay);
      root.style.setProperty("--workspace-controls-right", previous);
    },
  };
  await using layout = await renderDesktopLayout(false, "Win32");
  const { header } = layout;
  const controls = header.querySelector<HTMLElement>("[data-workspace-titlebar-controls]")!;
  using _space = { [Symbol.dispose]: reserveTitlebarControlsSpace(header) };
  const gap = () => header.getBoundingClientRect().right - controls.getBoundingClientRect().right;
  const reserved = () => parseFloat(getComputedStyle(header).paddingInlineEnd);
  expect(gap()).toBe(97);
  const before = reserved();
  await layout.setFullscreen(true);
  expect(gap()).toBe(13);
  await vi.waitFor(() => expect(reserved()).toBe(before - 84));
  await layout.setFullscreen(false);
  expect(gap()).toBe(97);
  await vi.waitFor(() => expect(reserved()).toBe(before));
});

it("reserves titlebar space on the inline end in a right-to-left workspace", async () => {
  await using layout = await renderDesktopLayout(false, "Linux x86_64");
  const { header } = layout;
  header.dir = "rtl";
  const controls = header.querySelector<HTMLElement>("[data-workspace-titlebar-controls]")!;
  using _space = { [Symbol.dispose]: reserveTitlebarControlsSpace(header) };
  const box = controls.getBoundingClientRect();
  expect(box.left).toBe(13);
  expect(parseFloat(getComputedStyle(header).paddingInlineEnd)).toBe(box.right + 8);
  expect(parseFloat(getComputedStyle(header).paddingInlineStart)).toBe(0);
});
