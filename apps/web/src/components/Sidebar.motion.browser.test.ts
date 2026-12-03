import { describe, expect, it } from "vite-plus/test";
import { emulateMotionPreference } from "../../test/motionPreference";
import { render } from "../../test/render";
import { createSidebarListMotion } from "./Sidebar.motion";

describe("sidebar list motion", () => {
  it.each(["no-preference", "reduce"] as const)(
    "handles the scroll clamp with system motion preference %s",
    async (preference) => {
      await using _preference = await emulateMotionPreference(preference);
      await using screen = await render(null);
      const viewport = document.createElement("div");
      viewport.dataset.slot = "scroll-area-viewport";
      viewport.style.cssText = "height: 200px; overflow-y: auto; overflow-anchor: none";
      const list = document.createElement("ul");
      list.style.cssText = "position: relative; margin: 0; padding: 0; list-style: none";
      const rows = Array.from({ length: 10 }, () => {
        const row = document.createElement("li");
        row.style.height = "64px";
        list.append(row);
        return row;
      });
      viewport.append(list);
      screen.container.append(viewport);
      const motion = createSidebarListMotion(list);
      using _motion = { [Symbol.dispose]: () => motion.dispose() };
      motion.update(false, "normal");
      viewport.scrollTop = viewport.scrollHeight;
      viewport.dispatchEvent(new Event("scroll"));
      const above = rows[7]!;
      const before = above.getBoundingClientRect().top;

      rows[8]!.remove();
      motion.update(true, "normal");
      const animations = above.getAnimations();
      if (preference === "reduce") {
        expect(animations).toHaveLength(0);
        expect(above.getBoundingClientRect().top).toBe(before + 64);
      } else {
        expect(animations).toHaveLength(1);
        const animation = animations[0]!;
        animation.pause();
        animation.currentTime = 0;
        expect(above.getBoundingClientRect().top).toBe(before);
        animation.finish();
        expect(above.getBoundingClientRect().top).toBe(before + 64);
      }
    },
  );
});
