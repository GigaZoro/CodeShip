import "~/index.css";
import { ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { ChatCanvas } from "./ChatCanvas";
import { createChatCanvasStore } from "./canvasStore";
import { ChatBannerLane } from "./ChatBannerLane";
import { ThreadFindBar, THREAD_FIND_BAR_RESERVED_HEIGHT } from "./ThreadFindBar";
import { createTimelineMinimapPositionStore, TimelineMinimap } from "./TimelineMinimap";
import { ScrollToEndButton } from "./TimelineOverlays";
import { ComposerCommandMenuLayer } from "./ComposerCommandMenuLayer";
import { ComposerBanner } from "./ComposerBanner";

const ignore = () => {};
it.each(["ltr", "rtl"])(
  "keeps Find, an error, navigation and the first message in separate lanes in %s",
  async (dir) => {
    const items = Array.from({ length: 10 }, (_, rowIndex) => ({
      id: String(rowIndex),
      rowIndex,
      role: "user" as const,
      userText: "Prompt",
      assistantText: null,
      starredMessageId: null,
    }));
    await using screen = await render(
      <div dir={dir} className="flex h-96 w-96">
        <ChatCanvas
          store={createChatCanvasStore()}
          threadRef={null}
          composerOverlayElement={null}
          preview={null}
          detailsCardInlineOpen={false}
          detailsCardTopInset={THREAD_FIND_BAR_RESERVED_HEIGHT}
        >
          <ThreadFindBar
            open
            query=""
            matchCount={0}
            status={null}
            onRetry={ignore}
            activeIndex={0}
            navigationId={0}
            settled
            focusRequestId={1}
            onQueryChange={ignore}
            onNext={ignore}
            onPrevious={ignore}
            onClose={ignore}
          />
          <ChatBannerLane
            threadId={ThreadId.make("thread")}
            threadError="Server unavailable"
            threadErrorClass={null}
            threadErrorCode={null}
            threadErrorBannerKey={null}
            setThreadError={ignore}
            setThreadErrorBannerDismissTick={ignore}
          />
          <div className="relative min-h-0 flex-1">
            <div className="messages-timeline-scroll">
              <p data-timeline-root>Message 1</p>
            </div>
            <TimelineMinimap
              threadDetailRef={null}
              hasPersistentGutter={false}
              hitStrip={{ left: 0, width: 8 }}
              position={createTimelineMinimapPositionStore()}
              items={items}
              promptItems={items}
              stripMap={new Map()}
              unseenTopPercent={null}
              onWheel={ignore}
              onSelect={ignore}
            />
            <ScrollToEndButton
              bottom={370}
              attention={null}
              summary={null}
              onScrollToEnd={ignore}
            />
          </div>
        </ChatCanvas>
      </div>,
    );
    const find = screen.getByRole("search").element().getBoundingClientRect();
    const error = screen.getByRole("alert").element().getBoundingClientRect();
    const message = screen.getByText("Message 1").element().getBoundingClientRect();
    const map = screen.getByTestId("timeline-minimap").element().getBoundingClientRect();
    expect(find.bottom).toBeLessThanOrEqual(error.top);
    expect(error.bottom).toBeLessThanOrEqual(Math.min(message.top, map.top));
    if (dir === "rtl") expect(map.left).toBeGreaterThanOrEqual(message.right);
    else expect(map.right).toBeLessThanOrEqual(message.left);
    expect(
      screen.getByRole("button", { name: "Scroll to end" }).element().getBoundingClientRect().top,
    ).toBeGreaterThanOrEqual(error.bottom);
  },
);

it.each(["1.375rem", ""])("passes clicks through the drawer seam with inset %j", async (inset) => {
  const anchor = document.createElement("button");
  anchor.style.cssText = "position:fixed;top:180px;left:50px;width:300px;height:60px;";
  anchor.style.setProperty("--chat-composer-drawer-inset", inset);
  document.body.append(anchor);
  using _anchor = { [Symbol.dispose]: () => anchor.remove() };
  await using _screen = await render(
    <ComposerCommandMenuLayer anchor={anchor}>
      <ComposerBanner.Surface
        data-composer-command-drawer="true"
        className="pb-(--chat-composer-attachment-overlap)"
      >
        <button type="button" className="h-10 w-full">
          Suggestion
        </button>
      </ComposerBanner.Surface>
    </ComposerCommandMenuLayer>,
  );
  await vi.waitFor(() => {
    const layer = document.querySelector<HTMLElement>("[data-composer-drawer-layer]")!;
    expect(layer.getBoundingClientRect().width).toBeCloseTo(inset ? 256 : 300);
    expect(document.elementFromPoint(200, 160)?.textContent).toBe("Suggestion");
    for (const y of [180, 188, 196]) expect(document.elementFromPoint(200, y)).toBe(anchor);
  });
});
