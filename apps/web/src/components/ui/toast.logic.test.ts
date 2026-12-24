import { describe, expect, it } from "vite-plus/test";

import { chooseToastEdge, shouldRenderThreadScopedToast } from "./toast.logic";

const band = { top: 84, bottom: 768, left: 888, right: 1248 };
const box = (top: number, bottom: number, left = 1000, right = 1100) => ({
  top,
  bottom,
  left,
  right,
});

describe("chooseToastEdge", () => {
  it("stays on the preferred edge when no control is under the stack", () => {
    expect(
      chooseToastEdge({ preferred: "top", band, stackHeight: 100, controls: [box(300, 330)] }),
    ).toBe("top");
  });

  it("moves to the other edge when a control is under the stack", () => {
    expect(
      chooseToastEdge({ preferred: "top", band, stackHeight: 100, controls: [box(150, 180)] }),
    ).toBe("bottom");
  });

  it("ignores a control beside the stack", () => {
    expect(
      chooseToastEdge({
        preferred: "top",
        band,
        stackHeight: 100,
        controls: [box(150, 180, 400, 500)],
      }),
    ).toBe("top");
  });

  it("stays on the preferred edge when the other edge would cover a control too", () => {
    expect(
      chooseToastEdge({
        preferred: "top",
        band,
        stackHeight: 100,
        controls: [box(150, 180), box(700, 740)],
      }),
    ).toBe("top");
  });

  it("moves a bottom stack to the top when a control is under it", () => {
    expect(
      chooseToastEdge({ preferred: "bottom", band, stackHeight: 100, controls: [box(700, 740)] }),
    ).toBe("top");
  });
});

describe("shouldRenderThreadScopedToast", () => {
  it("renders background thread notifications that only carry noticeThreadKey on any route", () => {
    expect(
      shouldRenderThreadScopedToast(
        { noticeThreadKey: "env-a:thread-1" } as Parameters<
          typeof shouldRenderThreadScopedToast
        >[0],
        null,
      ),
    ).toBe(true);
  });
});
