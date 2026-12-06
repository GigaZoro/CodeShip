import { expect, it } from "vite-plus/test";

import { emulateMediaFeatures } from "../../test/emulatedMedia";

const forcedColors = () => window.matchMedia("(forced-colors: active)").matches;
const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

it("returns forced-colors to the host value after the scope ends", async () => {
  const before = forcedColors();
  {
    await using _scope = await emulateMediaFeatures([{ name: "forced-colors", value: "active" }]);
    expect(forcedColors()).toBe(true);
  }
  expect(forcedColors()).toBe(before);
});

it("keeps the outer feature active after an inner scope ends", async () => {
  const motionBefore = reducedMotion();
  const colorsBefore = forcedColors();
  {
    await using _outer = await emulateMediaFeatures([{ name: "forced-colors", value: "active" }]);
    {
      await using _inner = await emulateMediaFeatures([
        { name: "prefers-reduced-motion", value: "reduce" },
      ]);
      expect(forcedColors()).toBe(true);
      expect(reducedMotion()).toBe(true);
    }
    expect(forcedColors()).toBe(true);
    expect(reducedMotion()).toBe(motionBefore);
  }
  expect(forcedColors()).toBe(colorsBefore);
});
