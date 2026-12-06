import { expect, it } from "vite-plus/test";

import { emulateMediaFeatures } from "../../test/emulatedMedia";

const matches = (query: string) => window.matchMedia(query).matches;
const forcedColors = () => matches("(forced-colors: active)");
const reducedMotion = () => matches("(prefers-reduced-motion: reduce)");
const dark = () => matches("(prefers-color-scheme: dark)");

// The harness baseline (test/mediaBaseline.ts), whatever the host machine prefers.
const expectBaseline = () => {
  expect(forcedColors()).toBe(false);
  expect(reducedMotion()).toBe(false);
  expect(dark()).toBe(false);
};

it("keeps every other feature at the harness baseline while one is emulated", async () => {
  expectBaseline();
  {
    await using _scope = await emulateMediaFeatures([{ name: "forced-colors", value: "active" }]);
    expect(forcedColors()).toBe(true);
    expect(reducedMotion()).toBe(false);
    expect(dark()).toBe(false);
  }
  expectBaseline();
});

it("keeps the outer feature active after an inner scope ends", async () => {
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
    expect(reducedMotion()).toBe(false);
  }
  expectBaseline();
});
