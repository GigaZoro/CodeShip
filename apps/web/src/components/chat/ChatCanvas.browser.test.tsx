import "~/index.css";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { linkedThreadSurface } from "../../linkedThreadSurface";
import { ChatCanvas } from "./ChatCanvas";
import { createChatCanvasStore } from "./canvasStore";
import { LinkedThreadPane } from "./LinkedThreadPane";

it("sizes the timeline, composer, linked pane and layout probe from the pane in RTL", async () => {
  const { innerWidth, innerHeight } = window;
  await page.viewport(1440, 800);
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
  const store = createChatCanvasStore();
  const panelRef = { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("host") };
  const surface = linkedThreadSurface({
    viaEnvironmentId: panelRef.environmentId,
    environmentId: EnvironmentId.make("remote"),
    threadId: ThreadId.make("linked"),
    label: "Remote",
    title: null,
  });
  await using screen = await render(
    <div dir="rtl" style={{ width: 360 }}>
      <div className="flex h-48">
        <ChatCanvas
          store={store}
          threadRef={null}
          preview={null}
          composerOverlayElement={null}
          detailsCardInlineOpen={false}
        >
          <div className="messages-timeline-scroll" />
          <div className="chat-composer-lane" />
        </ChatCanvas>
      </div>
      <LinkedThreadPane panelRef={panelRef} surface={surface} visible={false} />
    </div>,
  );
  const lanes = screen.container.querySelectorAll(".messages-timeline-scroll, .chat-composer-lane");
  expect(lanes.length).toBeGreaterThan(2);
  const gutter = Number.parseFloat(getComputedStyle(lanes[0]!).paddingInlineStart);
  expect(gutter).toBeGreaterThanOrEqual(12);
  expect(gutter).toBeLessThan(24);
  for (const lane of lanes) {
    expect(Number.parseFloat(getComputedStyle(lane).paddingInlineStart)).toBeCloseTo(gutter);
  }
  expect(store.getState().measurements.padding).toBeCloseTo(gutter);
});
