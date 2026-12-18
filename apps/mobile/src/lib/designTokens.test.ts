import * as NodeFS from "node:fs";

import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const platform = vi.hoisted(() => ({ OS: "ios" as "ios" | "android" }));

vi.mock("react-native", () => ({ Platform: platform }));

const globalCss = NodeFS.readFileSync(new URL("../../global.css", import.meta.url), "utf8");

function touchSpacing(css: string): number[] {
  return [...css.matchAll(/--spacing-touch:\s*(\d+)px;/gu)].map((match) => Number(match[1]));
}

async function loadTokens(os: "ios" | "android") {
  platform.OS = os;
  vi.resetModules();
  return import("./designTokens");
}

describe("minimum touch target", () => {
  beforeEach(() => {
    platform.OS = "ios";
  });

  it("global.css gives size-touch the iOS value and the Android value under its android variant", async () => {
    const { MIN_TOUCH_TARGET } = await loadTokens("ios");
    const androidBlock = /@variant android\s*\{[^}]*\}/u.exec(globalCss)?.[0] ?? "";

    expect({
      base: touchSpacing(globalCss.replace(androidBlock, "")),
      android: touchSpacing(androidBlock),
    }).toEqual({
      base: [MIN_TOUCH_TARGET.ios],
      android: [MIN_TOUCH_TARGET.android],
    });
  });

  it("is 44 on iOS", async () => {
    const { MOBILE_MIN_TOUCH_TARGET, minimumTouchSlop } = await loadTokens("ios");

    expect([MOBILE_MIN_TOUCH_TARGET, minimumTouchSlop(24)]).toEqual([44, 10]);
  });

  it("is 48 on Android", async () => {
    const { MOBILE_MIN_TOUCH_TARGET, minimumTouchSlop } = await loadTokens("android");

    expect([MOBILE_MIN_TOUCH_TARGET, minimumTouchSlop(24)]).toEqual([48, 12]);
  });

  it("adds no slop to a control already at the minimum", async () => {
    const { minimumTouchSlop } = await loadTokens("android");

    expect(minimumTouchSlop(56)).toBe(0);
  });
});
