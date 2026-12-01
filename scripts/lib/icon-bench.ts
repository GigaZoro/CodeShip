import {
  BRAND_MARK_GRID,
  parseBrandMarkPolygons,
  type BrandMarkPoint,
} from "@t3tools/shared/brandMark";

export const BENCH_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 1024] as const;
export const BENCH_DPRS = [1, 2] as const;

export type BenchSize = (typeof BENCH_SIZES)[number];
export type BenchDpr = (typeof BENCH_DPRS)[number];

export interface SoftGate {
  readonly size: BenchSize;
  readonly dpr: BenchDpr;
  readonly maxSoftInkPercent: number;
}

// At 16px a 32-grid coordinate lands on a pixel edge only when it is even; 20px is the web's most common
// mark size, where even coordinates land on fifths of a pixel and can blur more. A mark should pass both.
export const SOFT_GATES: ReadonlyArray<SoftGate> = [
  { size: 16, dpr: 1, maxSoftInkPercent: 45 },
  { size: 20, dpr: 1, maxSoftInkPercent: 55 },
];

type Polygon = ReadonlyArray<BrandMarkPoint>;

export function polygonsToPathData(polygons: ReadonlyArray<Polygon>): string {
  return polygons
    .map((polygon) => `M${polygon.map(({ x, y }) => `${x} ${y}`).join("L")}Z`)
    .join("");
}

/** Nearest even coordinate; an odd one moves away from the grid centre so the mark never shrinks. */
export function snapToEven(value: number, grid = BRAND_MARK_GRID): number {
  const half = value / 2;
  if (Math.abs(half - Math.trunc(half)) !== 0.5) return Math.round(half) * 2;
  return (value < grid / 2 ? Math.floor(half) : Math.ceil(half)) * 2;
}

export function evenGridVariant(pathData: string, grid = BRAND_MARK_GRID): string {
  return polygonsToPathData(
    parseBrandMarkPolygons(pathData).map((polygon) =>
      polygon.map(({ x, y }) => ({ x: snapToEven(x, grid), y: snapToEven(y, grid) })),
    ),
  );
}

export interface SoftPixelStats {
  /** Pixels with partial coverage, as a share of every pixel with any coverage. */
  readonly softPixelPercent: number;
  /** Coverage that lands on partial pixels, as a share of all coverage: how blurred the mark reads. */
  readonly softInkPercent: number;
}

/** Reads the alpha of every pixel in raw RGBA data. */
export function softPixelStats(rgba: Uint8Array): SoftPixelStats {
  let inked = 0;
  let soft = 0;
  let ink = 0;
  let softInk = 0;
  for (let offset = 3; offset < rgba.length; offset += 4) {
    const alpha = rgba[offset]!;
    if (alpha === 0) continue;
    inked++;
    ink += alpha;
    if (alpha < 255) {
      soft++;
      softInk += alpha;
    }
  }
  return {
    softPixelPercent: inked === 0 ? 0 : (100 * soft) / inked,
    softInkPercent: ink === 0 ? 0 : (100 * softInk) / ink,
  };
}

export interface GateResult extends SoftGate {
  readonly softInkPercent: number;
  readonly passed: boolean;
}

export function evaluateGates(
  softInkPercentAt: (size: BenchSize, dpr: BenchDpr) => number,
  gates: ReadonlyArray<SoftGate> = SOFT_GATES,
): ReadonlyArray<GateResult> {
  return gates.map((gate) => {
    const softInkPercent = softInkPercentAt(gate.size, gate.dpr);
    return { ...gate, softInkPercent, passed: softInkPercent <= gate.maxSoftInkPercent };
  });
}
