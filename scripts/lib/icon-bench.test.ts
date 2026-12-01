import { assert, describe, it } from "@effect/vitest";

import { evaluateGates, evenGridVariant, snapToEven, softPixelStats } from "./icon-bench.ts";

const rgba = (...alphas: number[]) => Uint8Array.from(alphas.flatMap((alpha) => [0, 0, 0, alpha]));

describe("icon bench", () => {
  it("moves odd coordinates away from the grid centre so the mark never shrinks", () => {
    assert.deepStrictEqual(
      [3, 9, 15, 17, 25, 29, 14, 16].map((value) => snapToEven(value)),
      [2, 8, 14, 18, 26, 30, 14, 16],
    );
  });

  it("puts every vertex of the even-grid variant on an even coordinate", () => {
    const variant = evenGridVariant("M14 3v6l-6 6l6 3v4l-12 -6z");

    assert.strictEqual(variant, "M14 2L14 8L8 14L14 18L14 22L2 16Z");
  });

  it("counts partial pixels and the share of ink they carry, ignoring empty pixels", () => {
    const stats = softPixelStats(rgba(0, 0, 255, 255, 255, 85));

    assert.deepStrictEqual(stats, { softPixelPercent: 25, softInkPercent: 10 });
  });

  it("fails a gate whose soft-ink share is above its bound", () => {
    const results = evaluateGates(
      (size) => (size === 16 ? 54 : 20),
      [
        { size: 16, dpr: 1, maxSoftInkPercent: 45 },
        { size: 20, dpr: 1, maxSoftInkPercent: 55 },
      ],
    );

    assert.deepStrictEqual(
      results.map((result) => result.passed),
      [false, true],
    );
  });
});
