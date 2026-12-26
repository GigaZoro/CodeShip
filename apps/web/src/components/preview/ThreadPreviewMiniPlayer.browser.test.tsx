import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type DeviceServiceState,
  type EnvironmentId,
  type PreviewSessionSnapshot,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import {
  browserMiniPlayerSource,
  type PreviewMiniPlayerSource,
  selectThreadPreviewMiniPlayer,
  usePreviewMiniPlayerStore,
} from "../../previewMiniPlayerStore";
import { applyPreviewServerSnapshot, resetPreviewStateForTests } from "../../previewStateStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { deviceEnvironment } from "../../state/device";
import { ChatCanvas } from "../chat/ChatCanvas";
import { createChatCanvasStore } from "../chat/canvasStore";
import { deviceStreamScreenAtom } from "../device/deviceStreamSession";
import { ThreadPreviewMiniPlayer, useThreadPreviewCanvasSource } from "./ThreadPreviewMiniPlayer";

vi.mock(import("../device/DeviceStreamView"), () => ({
  DeviceStreamView: (({ viewId }: { viewId: string }) => (
    <div data-testid="stream" data-view-id={viewId} />
  )) as never,
}));

const PAGE_SIZES: Record<string, { readonly width: number; readonly height: number }> = {
  "tab-wide": { width: 1_000, height: 500 },
  "tab-tall": { width: 500, height: 1_000 },
};
vi.mock(import("~/browser/ServerBrowserSurface"), async (original) => ({
  ...(await original()),
  ServerBrowserSurface: (({
    tabId,
    onViewport,
  }: {
    tabId: string;
    onViewport: (viewport: object) => void;
  }) => (
    <button type="button" data-testid={tabId} onClick={() => onViewport(PAGE_SIZES[tabId]!)} />
  )) as never,
}));

const threadRef = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-1"));
const defaultThreadRef = threadRef;
const otherThreadRef = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-2"));
const phone: PreviewMiniPlayerSource = {
  kind: "device",
  hostId: "local",
  deviceId: "phone",
  platform: "ios",
  name: "Phone",
};

function Harness({
  threadRef = defaultThreadRef,
  embedded = false,
}: {
  readonly threadRef?: ScopedThreadRef;
  readonly embedded?: boolean;
}) {
  const [store] = useState(createChatCanvasStore);
  const miniPlayer = usePreviewMiniPlayerStore((state) =>
    selectThreadPreviewMiniPlayer(state.byThreadKey, threadRef),
  );
  const preview = useThreadPreviewCanvasSource(threadRef, miniPlayer, embedded);
  return (
    <ChatCanvas
      store={store}
      rightPanelOpen={false}
      detailsCardInlineOpen={false}
      threadRef={threadRef}
      preview={preview}
      composerOverlayElement={null}
    >
      {miniPlayer ? (
        <ThreadPreviewMiniPlayer
          threadRef={threadRef}
          miniPlayer={miniPlayer}
          embedded={embedded}
          canOpenInPanel={!embedded}
        />
      ) : null}
    </ChatCanvas>
  );
}

/** Floats a source over each of the two threads. */
function floating(first: PreviewMiniPlayerSource, second: PreviewMiniPlayerSource): Disposable {
  const { open, removeThread } = usePreviewMiniPlayerStore.getState();
  open(threadRef, first);
  open(otherThreadRef, second);
  return {
    [Symbol.dispose]: () => {
      removeThread(threadRef);
      removeThread(otherThreadRef);
    },
  };
}

/** The main chat, and the other thread's chat embedded beside it. */
async function renderBothChats() {
  const container = document.createElement("div");
  container.style.cssText = "display:flex;position:fixed;inset:0;width:1200px;height:800px";
  const half = { position: "relative", display: "flex", flex: 1, minWidth: 0 } as const;
  return render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <div data-testid="main-chat" style={half}>
        <Harness />
      </div>
      <div data-testid="embedded-chat" style={half}>
        <Harness threadRef={otherThreadRef} embedded />
      </div>
    </RegistryContext.Provider>,
    { container },
  );
}

it("holds its frame through a source change and stops when the gesture is interrupted", async () => {
  using _state = vi
    .spyOn(deviceEnvironment, "state")
    .mockReturnValue(Atom.make<AsyncResult.AsyncResult<DeviceServiceState>>(AsyncResult.initial()));
  using _store = {
    [Symbol.dispose]: () => usePreviewMiniPlayerStore.getState().removeThread(threadRef),
  };
  usePreviewMiniPlayerStore.getState().open(threadRef, phone);
  const container = document.createElement("div");
  container.style.cssText = "display:flex;position:fixed;inset:0;width:1200px;height:800px";
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <Harness />
    </RegistryContext.Provider>,
    { container },
  );
  const player = screen.container.querySelector<HTMLElement>("[data-preview-mini-player]")!;
  const handle = (direction: string) =>
    player.querySelector<HTMLElement>(`[data-preview-mini-player-resize="${direction}"]`)!;
  const rect = () => {
    const { left, top, right, bottom } = player.getBoundingClientRect();
    return { left, top, right, bottom };
  };
  const point = (target: HTMLElement, type: string, x: number, y: number, buttons: number) =>
    act(() =>
      target.dispatchEvent(
        new PointerEvent(type, {
          pointerId: 1,
          pointerType: "mouse",
          isPrimary: true,
          button: type === "pointermove" ? -1 : 0,
          buttons,
          clientX: x,
          clientY: y,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
  const viewId = screen.getByTestId("stream").element().getAttribute("data-view-id")!;
  const portrait = rect();

  // Held without moving while the device rotates: the frame waits for the release.
  await point(handle("northwest"), "pointerdown", portrait.left, portrait.top, 1);
  await act(() =>
    appAtomRegistry.set(deviceStreamScreenAtom(viewId), {
      width: 1_000,
      height: 2_000,
      orientation: "landscape_left",
    }),
  );
  expect(rect()).toEqual(portrait);

  // The release never arrived, so the next buttonless move ends the gesture where it was held.
  await point(handle("northwest"), "pointermove", portrait.left - 200, portrait.top - 200, 0);
  const landscape = rect();
  expect({ right: landscape.right, bottom: landscape.bottom }).toEqual({
    right: portrait.right,
    bottom: portrait.bottom,
  });
  expect(landscape.right - landscape.left).toBe(2 * (landscape.bottom - landscape.top));
  await point(handle("northwest"), "pointermove", portrait.left - 300, portrait.top - 300, 1);
  expect(rect()).toEqual(landscape);

  await point(handle("west"), "pointerdown", landscape.left, landscape.top + 10, 1);
  await act(() => window.dispatchEvent(new Event("blur")));
  await point(handle("west"), "pointermove", landscape.left - 100, landscape.top + 10, 1);
  expect(rect()).toEqual(landscape);
});

it("keeps one stream when switching between threads floating the same device", async () => {
  using _state = vi
    .spyOn(deviceEnvironment, "state")
    .mockReturnValue(Atom.make<AsyncResult.AsyncResult<DeviceServiceState>>(AsyncResult.initial()));
  using _store = floating(phone, phone);
  const harness = (ref: ScopedThreadRef) => (
    <RegistryContext.Provider value={appAtomRegistry}>
      <Harness threadRef={ref} />
    </RegistryContext.Provider>
  );
  const container = document.createElement("div");
  container.style.cssText = "display:flex;position:fixed;inset:0;width:1200px;height:800px";
  await using screen = await render(harness(threadRef), { container });
  const viewId = () => screen.getByTestId("stream").element().getAttribute("data-view-id");
  const first = viewId();

  // The stream session is keyed by view, so a new view id reconnects the device.
  await screen.rerender(harness(otherThreadRef));
  expect(viewId()).toBe(first);
});

it("streams a device to the main chat and to the one embedded beside it", async () => {
  using _state = vi
    .spyOn(deviceEnvironment, "state")
    .mockReturnValue(Atom.make<AsyncResult.AsyncResult<DeviceServiceState>>(AsyncResult.initial()));
  using _store = floating(phone, phone);
  await using screen = await renderBothChats();
  const main = screen.getByTestId("main-chat");
  const embedded = screen.getByTestId("embedded-chat");
  // One stream session draws in one view, so sharing a view leaves the other blank.
  const viewId = (chat: typeof main) =>
    chat.getByTestId("stream").element().getAttribute("data-view-id");
  expect(viewId(embedded)).not.toBe(viewId(main));

  // The embedded chat's own panel is off screen.
  const openInPanel = { name: "Open preview in right panel", includeHidden: true };
  await expect.element(main.getByRole("button", openInPanel)).toBeInTheDocument();
  await expect.element(embedded.getByRole("button", openInPanel)).not.toBeInTheDocument();
});

it("keeps the page size of two chats' players apart", async () => {
  using _sessions = { [Symbol.dispose]: resetPreviewStateForTests };
  const page = (ref: ScopedThreadRef, tabId: string): PreviewSessionSnapshot => ({
    threadId: ref.threadId,
    tabId,
    runtime: "server",
    navStatus: { _tag: "Success", url: `https://example.com/${tabId}`, title: tabId },
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  applyPreviewServerSnapshot(threadRef, page(threadRef, "tab-wide"));
  applyPreviewServerSnapshot(otherThreadRef, page(otherThreadRef, "tab-tall"));
  using _store = floating(browserMiniPlayerSource("tab-wide"), browserMiniPlayerSource("tab-tall"));
  await using screen = await renderBothChats();
  for (const tabId of Object.keys(PAGE_SIZES)) {
    await act(() =>
      screen
        .getByTestId(tabId)
        .element()
        .dispatchEvent(new MouseEvent("click", { bubbles: true })),
    );
  }
  const ratio = (chat: string) => {
    const player = screen.getByTestId(chat).element().querySelector("[data-preview-mini-player]")!;
    const { width, height } = player.getBoundingClientRect();
    return width / height;
  };
  expect(ratio("main-chat")).toBeCloseTo(2, 1);
  expect(ratio("embedded-chat")).toBeCloseTo(0.5, 1);
});
