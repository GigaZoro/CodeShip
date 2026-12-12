import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  createChatCanvasStore,
  selectCanvasMeasurements,
  resolveChatCanvasModel,
  type ChatCanvasMeasurements,
} from "./canvasStore";
import type { ChatCanvasPreview } from "./chatCanvasLayout";

const threadRef = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
};
const otherThreadRef = { ...threadRef, threadId: ThreadId.make("thread-2") };
const measurements = (width: number, height = 900, needsYouHeight = 0): ChatCanvasMeasurements => ({
  width,
  height,
  padding: 48,
  maxChatWidth: 768,
  maxHtmlPreviewWidth: 768,
  minChatWidth: 640,
  composerHeight: 180,
  timelineGutter: 0,
  findBar: null,
  needsYouHeight,
});
const preview: ChatCanvasPreview = {
  key: "browser:one",
  width: 320,
  position: null,
  source: { width: 1600, height: 1000 },
};

describe("chat canvas model", () => {
  it("shows the details card inline only where the canvas fits it beside the chat", () => {
    const resolve = (width: number, narrowestWidth = width) =>
      resolveChatCanvasModel({
        measurements: { ...measurements(width), narrowestWidth },
        detailsCardMeasurement: null,
        threadRef,
        preview: null,
        detailsCardInlineOpen: true,
      }).detailsCardMode;
    expect(resolve(1400)).toBe("inline");
    expect(resolve(900)).toBe("popover");
    expect(resolve(1400, 900)).toBe("popover");
  });

  it("moves the card into a popover when a preview below it leaves too little height", () => {
    const resolve = (fullContentHeight: number) =>
      resolveChatCanvasModel({
        measurements: measurements(1100, 300),
        detailsCardMeasurement: { threadRef, width: 280, fullContentHeight },
        threadRef,
        preview: { ...preview, position: { x: 760, y: 150 }, lastInteraction: "drag" },
        detailsCardInlineOpen: true,
      });
    const model = resolve(400);
    expect(model.layout.overlapsDetailsCard).toBe(true);
    expect(model.detailsCardMode).toBe("popover");
  });

  it("keeps the chat and the details card clear of Needs you at the foot of the column", () => {
    const resolve = (needsYouHeight: number) => {
      const model = resolveChatCanvasModel({
        measurements: measurements(1400, 900, needsYouHeight),
        detailsCardMeasurement: null,
        threadRef,
        preview: null,
        detailsCardInlineOpen: true,
      });
      return {
        chatRight: model.layout.chat.left + model.layout.chat.width,
        detailsHeight: model.detailsCardPlacement?.height,
      };
    };
    expect(resolve(0)).toEqual({ chatRight: 1084, detailsHeight: 876 });
    expect(resolve(200)).toEqual({ chatRight: 1076, detailsHeight: 664 });
  });

  it("keeps the Needs you slot while the details column is closed", () => {
    const resolve = (needsYouHeight: number) => {
      const model = resolveChatCanvasModel({
        measurements: measurements(1400, 900, needsYouHeight),
        detailsCardMeasurement: { threadRef, width: 280, fullContentHeight: 400 },
        threadRef,
        preview: null,
        detailsCardInlineOpen: false,
      });
      return {
        slot: model.preferredDetailsCard !== null,
        chatRight: model.layout.chat.left + model.layout.chat.width,
      };
    };
    expect(resolve(0)).toEqual({ slot: true, chatRight: 1084 });
    expect(resolve(200)).toEqual({ slot: true, chatRight: 1076 });
  });

  it("ignores a details card measured for another thread", () => {
    const model = resolveChatCanvasModel({
      measurements: measurements(1100, 300),
      detailsCardMeasurement: { threadRef: otherThreadRef, width: 280, fullContentHeight: 400 },
      threadRef,
      preview: { ...preview, position: { x: 760, y: 150 }, lastInteraction: "drag" },
      detailsCardInlineOpen: true,
    });
    expect(model.layout.overlapsDetailsCard).toBe(false);
    expect(model.detailsCardMode).toBe("inline");
  });

  it("keeps state identity when a measurement repeats", () => {
    const store = createChatCanvasStore();
    store.getState().setMeasurements(measurements(1400), false);
    const before = store.getState();
    store.getState().setMeasurements(measurements(1400), false);
    store.getState().measureDetailsCard({ threadRef, width: 280, fullContentHeight: 300 });
    const measured = store.getState();
    store.getState().measureDetailsCard({ threadRef, width: 280, fullContentHeight: 300 });
    expect(measured.measurements).toBe(before.measurements);
    expect(store.getState()).toBe(measured);
    store.getState().setMeasurements({ ...measurements(1400), narrowestWidth: 900 }, false);
    expect(store.getState().measurements.narrowestWidth).toBe(900);
    expect(store.getState()).not.toBe(measured);
  });

  it("lays out with the width last measured for the right panel's state", () => {
    const store = createChatCanvasStore();
    store.getState().setMeasurements(measurements(1400), false);
    expect(selectCanvasMeasurements(store.getState(), true).width).toBe(1400);
    store.getState().setMeasurements(measurements(860), true);
    store.getState().setMeasurements(measurements(1400), false);
    const closed = store.getState();
    expect(selectCanvasMeasurements(closed, true).width).toBe(860);
    store.getState().setMeasurements(measurements(860), true);
    expect(selectCanvasMeasurements(store.getState(), true)).toBe(
      selectCanvasMeasurements(closed, true),
    );
  });
});

it("shares the overlapping preview's lower inset with timeline follow", () => {
  const model = resolveChatCanvasModel({
    measurements: measurements(700),
    detailsCardMeasurement: null,
    threadRef,
    preview,
    detailsCardInlineOpen: false,
  });
  expect(model.layout.overlapsChat).toBe(true);
  expect(model.previewInset).toBe(Math.ceil(model.container.height - model.layout.frame!.y));
  expect(model.previewInset).toBeGreaterThan(180);
});
