import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { preserveReadingPosition } from "./preserveReadingPosition";

describe("preserveReadingPosition", () => {
  it("keeps the reader's line through a resize that lands before the first layout report", async () => {
    const scroller = document.createElement("div");
    scroller.style.cssText =
      "width: 600px; height: 300px; overflow-y: auto; font: 16px/20px serif;";
    // The marker fits one line at both widths, so whichever caret the probe picks shares its top.
    scroller.innerHTML = Array.from({ length: 30 }, (_, index) =>
      index === 15
        ? "<p>Marker line.</p>"
        : `<p>${"Filler words that wrap across several lines. ".repeat(8)}</p>`,
    ).join("");
    document.body.append(scroller);
    onTestFinished(() => scroller.remove());
    const markerText = [...scroller.querySelectorAll("p")][15]!.firstChild!;
    const markerTop = () => {
      const range = document.createRange();
      range.setStart(markerText, 0);
      range.collapse(true);
      return range.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    };

    const stop = preserveReadingPosition(scroller);
    onTestFinished(stop);
    scroller.scrollTop += markerTop() - 24;
    scroller.dispatchEvent(new Event("scroll"));
    const before = markerTop();
    scroller.style.width = "300px";

    await vi.waitFor(() => expect(Math.abs(markerTop() - before)).toBeLessThan(2));
  });

  it("keeps the same line when a split resizes an off-center message lane", async () => {
    const scroller = document.createElement("div");
    scroller.style.cssText =
      "width:600px;height:240px;overflow-y:auto;overflow-anchor:none;font:16px/20px serif;";
    const lane = document.createElement("div");
    lane.dataset.timelineRoot = "true";
    lane.style.width = "40%";
    lane.append("text that wraps in the narrow lane ".repeat(45));
    const marker = document.createElement("p");
    marker.textContent = "Marker";
    lane.append(marker, "more text ".repeat(100));
    const outside = document.createElement("div");
    outside.style.cssText =
      "position:absolute;inset-inline-start:45%;top:0;height:3000px;width:50%";
    outside.textContent = "outside ".repeat(1200);
    scroller.style.position = "relative";
    scroller.append(lane, outside);
    document.body.append(scroller);
    onTestFinished(() => scroller.remove());
    onTestFinished(preserveReadingPosition(scroller, () => true, "[data-timeline-root]"));
    const top = () => marker.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    scroller.scrollTop += top() - 20;
    scroller.dispatchEvent(new Event("scroll"));
    const before = top();
    scroller.style.width = "460px";
    await vi.waitFor(() => expect(Math.abs(top() - before)).toBeLessThanOrEqual(2));
  });
});
