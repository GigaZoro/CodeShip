#!/usr/bin/env node

// Renders brand-mark candidates at every size and DPR CodeShip draws them, into one contact sheet,
// and prints how much of each rendition is anti-aliased. Usage: docs/operations/brand-icons.md.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import sharp, { type OverlayOptions } from "sharp";

import {
  BRAND_MARK_CUTS,
  BRAND_MARK_GRID,
  measureBrandMark,
  parseBrandMarkPolygons,
} from "@t3tools/shared/brandMark";

import { BRAND_CHANNEL_COLORS } from "./lib/brand-assets.ts";
import { ICON_CANVAS_SIZE, logoSvg } from "./lib/brand-mark.ts";
import {
  BENCH_DPRS,
  BENCH_SIZES,
  evaluateGates,
  evenGridVariant,
  polygonsToPathData,
  softPixelStats,
  type BenchDpr,
  type BenchSize,
  type SoftPixelStats,
} from "./lib/icon-bench.ts";
import {
  BACKGROUND_COLORS as ANDROID_BACKGROUNDS,
  MARK_FRACTION as ANDROID_MARK_FRACTION,
} from "./export-android-icons.ts";

const DEFAULT_OUTPUT = ".t3/icon-bench/contact-sheet.png";
const MAX_SHOWN = 256;
const PAD = 16;
const LABEL_HEIGHT = 18;
const ROW_LABEL_WIDTH = 210;
const MIN_SLOT = 52;
const SHEET_BACKGROUND = "#f4f4f5";
const INK = "#111827";
// The full-bleed background launchers mask; export-brand-icons flattens the iOS icon onto it too.
const TILE_BACKGROUND = ANDROID_BACKGROUNDS.prod;
const MARK_COLOR = BRAND_CHANNEL_COLORS.production.highlight;
// iOS app icon corner radius as a share of the side.
const IOS_CORNER_RATIO = 0.2237;
const DOCK_TILE = 64;
const DOCK_NEIGHBOURS = ["#ef4444", "#3b82f6", "#a3a3a3", "#f59e0b"];

interface Candidate {
  readonly name: string;
  readonly pathData: string;
}

interface Cell {
  readonly image: Buffer;
  readonly width: number;
  readonly height: number;
  readonly label: string;
}

const escapeXml = (text: string) =>
  text.replace(/[<>&"]/g, (character) => `&#${character.charCodeAt(0)};`);

class IconBenchInputError extends Schema.TaggedError<IconBenchInputError>()("IconBenchInputError", {
  message: Schema.String,
}) {}

class IconBenchGateError extends Schema.TaggedError<IconBenchGateError>()("IconBenchGateError", {
  failed: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `Soft-pixel gates failed: ${this.failed.join(", ")}.`;
  }
}

class IconBenchRenderError extends Schema.TaggedError<IconBenchRenderError>()(
  "IconBenchRenderError",
  { candidate: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not render the "${this.candidate}" candidate.`;
  }
}

function markSvg(pathData: string, pixels: number, fill: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${pixels}" height="${pixels}" viewBox="0 0 ${BRAND_MARK_GRID} ${BRAND_MARK_GRID}"><path d="${pathData}" fill="${fill}"/></svg>`;
}

const tileSvg = (pathData: string) => logoSvg(BRAND_CHANNEL_COLORS.production, pathData);

/** The mark centred by its bounds on a full-bleed square, sized by width as the Android exporter does. */
function fullBleedSvg(pathData: string, markFraction: number): string {
  const bounds = measureBrandMark(pathData).bounds;
  const scale = (ICON_CANVAS_SIZE * markFraction) / bounds.width;
  const tx = (ICON_CANVAS_SIZE - bounds.width * scale) / 2 - bounds.x * scale;
  const ty = (ICON_CANVAS_SIZE - bounds.height * scale) / 2 - bounds.y * scale;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_CANVAS_SIZE}" height="${ICON_CANVAS_SIZE}" viewBox="0 0 ${ICON_CANVAS_SIZE} ${ICON_CANVAS_SIZE}"><rect width="${ICON_CANVAS_SIZE}" height="${ICON_CANVAS_SIZE}" fill="${TILE_BACKGROUND}"/><path d="${pathData}" transform="translate(${tx} ${ty}) scale(${scale})" fill="${MARK_COLOR}"/></svg>`;
}

const rasterize = (svg: string, pixels: number, sourceSize: number) =>
  sharp(Buffer.from(svg), { density: (72 * pixels) / sourceSize }).resize(pixels, pixels);

async function shown(image: Buffer, pixels: number, label: string): Promise<Cell> {
  if (pixels <= MAX_SHOWN) return { image, width: pixels, height: pixels, label };
  const resized = await sharp(image).resize(MAX_SHOWN, MAX_SHOWN).png().toBuffer();
  return {
    image: resized,
    width: MAX_SHOWN,
    height: MAX_SHOWN,
    label: `${label} (shown ${MAX_SHOWN})`,
  };
}

async function masked(image: Buffer, size: number, mask: string): Promise<Buffer> {
  const maskSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">${mask}</svg>`;
  return sharp(image)
    .composite([{ input: Buffer.from(maskSvg), blend: "dest-in" }])
    .png()
    .toBuffer();
}

async function sizeRow(candidate: Candidate, kind: "mark" | "tile", dpr: number): Promise<Cell[]> {
  return Promise.all(
    BENCH_SIZES.map(async (size) => {
      const pixels = size * dpr;
      const rendition =
        kind === "mark"
          ? rasterize(markSvg(candidate.pathData, pixels, INK), pixels, pixels)
          : rasterize(tileSvg(candidate.pathData), pixels, ICON_CANVAS_SIZE);
      return shown(await rendition.png().toBuffer(), pixels, `${size}@${dpr}x`);
    }),
  );
}

async function checksRow(candidate: Candidate): Promise<Cell[]> {
  const size = 128;
  const tile = await rasterize(tileSvg(candidate.pathData), size, ICON_CANVAS_SIZE)
    .png()
    .toBuffer();
  const zoomed = await sharp(
    await rasterize(markSvg(candidate.pathData, 16, INK), 16, 16)
      .png()
      .toBuffer(),
  )
    .resize(size, size, { kernel: "nearest" })
    .png()
    .toBuffer();
  const blurred = await sharp(tile).blur(3).png().toBuffer();
  const greyscale = await sharp(tile).greyscale().png().toBuffer();
  const android = await rasterize(
    fullBleedSvg(candidate.pathData, ANDROID_MARK_FRACTION),
    size,
    ICON_CANVAS_SIZE,
  )
    .png()
    .toBuffer();
  const ios = await rasterize(tileSvg(candidate.pathData), size, ICON_CANVAS_SIZE)
    .flatten({ background: TILE_BACKGROUND })
    .png()
    .toBuffer();
  const half = size / 2;
  const cell = (image: Buffer, label: string): Cell => ({
    image,
    width: size,
    height: size,
    label,
  });
  return [
    cell(zoomed, "16@1x ×8"),
    cell(blurred, "blur"),
    cell(greyscale, "greyscale"),
    cell(
      await masked(android, size, `<circle cx="${half}" cy="${half}" r="${half}"/>`),
      "Android circle",
    ),
    cell(
      await masked(android, size, `<rect width="${size}" height="${size}" rx="${size * 0.3}"/>`),
      "Android squircle",
    ),
    cell(
      await masked(
        ios,
        size,
        `<rect width="${size}" height="${size}" rx="${size * IOS_CORNER_RATIO}"/>`,
      ),
      "iOS",
    ),
    await dockCell(candidate),
  ];
}

async function dockCell(candidate: Candidate): Promise<Cell> {
  const gap = 12;
  const count = DOCK_NEIGHBOURS.length + 1;
  const width = count * DOCK_TILE + (count + 1) * gap;
  const height = DOCK_TILE + gap * 2;
  const middle = Math.floor(count / 2);
  const neighbours = DOCK_NEIGHBOURS.map((color, index) => {
    const slot = index < middle ? index : index + 1;
    return `<rect x="${gap + slot * (DOCK_TILE + gap)}" y="${gap}" width="${DOCK_TILE}" height="${DOCK_TILE}" rx="${DOCK_TILE * IOS_CORNER_RATIO}" fill="${color}"/>`;
  }).join("");
  const bar = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" rx="20" fill="#d4d4d8"/>${neighbours}</svg>`;
  const tile = await rasterize(tileSvg(candidate.pathData), DOCK_TILE, ICON_CANVAS_SIZE)
    .png()
    .toBuffer();
  const image = await sharp(Buffer.from(bar))
    .composite([{ input: tile, left: gap + middle * (DOCK_TILE + gap), top: gap }])
    .png()
    .toBuffer();
  return { image, width, height, label: "Dock row" };
}

const slotWidth = (cell: Cell) => Math.max(cell.width, MIN_SLOT);

async function contactSheet(
  rows: ReadonlyArray<{ label: string; cells: Cell[] }>,
): Promise<Buffer> {
  const rowHeights = rows.map(
    (row) => Math.max(...row.cells.map((cell) => cell.height)) + LABEL_HEIGHT,
  );
  const rowWidths = rows.map(
    (row) =>
      ROW_LABEL_WIDTH + row.cells.reduce((total, cell) => total + slotWidth(cell) + PAD, PAD),
  );
  const width = Math.max(...rowWidths);
  const height = rowHeights.reduce((total, rowHeight) => total + rowHeight + PAD, PAD);
  const composites: OverlayOptions[] = [];
  const labels: string[] = [];
  let top = PAD;
  rows.forEach((row, rowIndex) => {
    labels.push(
      `<text x="${PAD}" y="${top + 14}" font-weight="bold">${escapeXml(row.label)}</text>`,
    );
    let left = ROW_LABEL_WIDTH + PAD;
    for (const cell of row.cells) {
      composites.push({ input: cell.image, left, top });
      labels.push(
        `<text x="${left}" y="${top + cell.height + 13}">${escapeXml(cell.label)}</text>`,
      );
      left += slotWidth(cell) + PAD;
    }
    top += rowHeights[rowIndex]! + PAD;
  });
  const overlay = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="sans-serif" font-size="11" fill="#3f3f46">${labels.join("")}</svg>`;
  composites.push({ input: Buffer.from(overlay), left: 0, top: 0 });
  return sharp({ create: { width, height, channels: 4, background: SHEET_BACKGROUND } })
    .composite(composites)
    .png()
    .toBuffer();
}

async function markStats(pathData: string, pixels: number): Promise<SoftPixelStats> {
  const raw = await rasterize(markSvg(pathData, pixels, "#000"), pixels, pixels)
    .ensureAlpha()
    .raw()
    .toBuffer();
  return softPixelStats(raw);
}

const parseCandidateFlag = (entry: string) => {
  const separator = entry.indexOf("=");
  return separator <= 0
    ? Effect.fail(
        new IconBenchInputError({
          message: `--candidate takes name=<path data>, got "${entry}".`,
        }),
      )
    : Effect.succeed({ name: entry.slice(0, separator), pathData: entry.slice(separator + 1) });
};

const CandidateFile = Schema.Record(Schema.String, Schema.String);

const readCandidates = Effect.fn("iconBench.readCandidates")(function* (flags: {
  candidate: ReadonlyArray<string>;
  candidates: Option.Option<string>;
  noEven: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const listed: Candidate[] = yield* Effect.forEach(flags.candidate, parseCandidateFlag);
  if (Option.isSome(flags.candidates)) {
    const file = yield* fs.readFileString(flags.candidates.value).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(CandidateFile))),
      Effect.mapError(
        (cause) =>
          new IconBenchInputError({
            message: `--candidates must name a JSON file of { "name": "<path data>" }: ${cause.message}`,
          }),
      ),
    );
    for (const [name, pathData] of Object.entries(file)) listed.push({ name, pathData });
  }
  if (listed.length === 0) {
    for (const [name, pathData] of Object.entries(BRAND_MARK_CUTS)) listed.push({ name, pathData });
  }
  const polygons = yield* Effect.forEach(listed, (candidate) =>
    Effect.try({
      try: () => {
        measureBrandMark(candidate.pathData);
        return parseBrandMarkPolygons(candidate.pathData);
      },
      catch: (cause) =>
        new IconBenchInputError({
          message: `Candidate "${candidate.name}": ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    }),
  );
  if (flags.noEven) return listed;
  return listed.flatMap((candidate, index) => {
    const snapped = evenGridVariant(candidate.pathData);
    return snapped === polygonsToPathData(polygons[index]!)
      ? [candidate]
      : [candidate, { name: `${candidate.name} (even grid)`, pathData: snapped }];
  });
});

const percent = (value: number) => `${value.toFixed(1)}%`.padStart(7);

const benchCandidate = Effect.fn("iconBench.benchCandidate")((candidate: Candidate) =>
  Effect.tryPromise({
    try: async () => {
      const rows: { label: string; cells: Cell[] }[] = [];
      for (const kind of ["mark", "tile"] as const) {
        for (const dpr of BENCH_DPRS) {
          rows.push({
            label: `${candidate.name}: ${kind} ${dpr}x`,
            cells: await sizeRow(candidate, kind, dpr),
          });
        }
      }
      rows.push({
        label: `${candidate.name}: checks`,
        cells: await checksRow(candidate),
      });
      const stats = new Map<string, SoftPixelStats>();
      for (const size of BENCH_SIZES) {
        for (const dpr of BENCH_DPRS) {
          stats.set(`${size}@${dpr}`, await markStats(candidate.pathData, size * dpr));
        }
      }
      return { rows, stats };
    },
    catch: (cause) => new IconBenchRenderError({ candidate: candidate.name, cause }),
  }),
);

export const iconBench = Effect.fn("iconBench")(function* (flags: {
  candidate: ReadonlyArray<string>;
  candidates: Option.Option<string>;
  noEven: boolean;
  out: string;
  strict: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repositoryRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const candidates = yield* readCandidates(flags);
  const rows: { label: string; cells: Cell[] }[] = [];
  const failed: string[] = [];

  for (const candidate of candidates) {
    const bench = yield* benchCandidate(candidate);
    rows.push(...bench.rows);
    const at = (size: BenchSize, dpr: BenchDpr) => bench.stats.get(`${size}@${dpr}`)!;
    const lines = [
      "",
      candidate.name,
      `  ${candidate.pathData}`,
      "   size   soft px 1x  soft ink 1x   soft px 2x  soft ink 2x",
      ...BENCH_SIZES.map((size) => {
        const [one, two] = [at(size, 1), at(size, 2)];
        return `  ${String(size).padStart(5)}  ${percent(one.softPixelPercent)}      ${percent(one.softInkPercent)}      ${percent(two.softPixelPercent)}      ${percent(two.softInkPercent)}`;
      }),
    ];
    for (const gate of evaluateGates((size, dpr) => at(size, dpr).softInkPercent)) {
      if (!gate.passed) failed.push(`${candidate.name} at ${gate.size}px@${gate.dpr}x`);
      lines.push(
        `  ${gate.passed ? "PASS" : "FAIL"} soft ink at ${gate.size}px@${gate.dpr}x ${gate.softInkPercent.toFixed(1)}% (max ${gate.maxSoftInkPercent}%)`,
      );
    }
    yield* Console.log(lines.join("\n"));
  }

  const output = path.resolve(repositoryRoot, flags.out);
  const sheet = yield* Effect.tryPromise({
    try: () => contactSheet(rows),
    catch: (cause) => new IconBenchRenderError({ candidate: "contact sheet", cause }),
  });
  yield* fs.makeDirectory(path.dirname(output), { recursive: true });
  yield* fs.writeFile(output, sheet);
  yield* Console.log(`\nContact sheet: ${output}`);
  if (failed.length > 0 && flags.strict) return yield* new IconBenchGateError({ failed });
});

export const iconBenchCommand = Command.make(
  "icon-bench",
  {
    candidate: Flag.String("candidate").pipe(
      Flag.withDescription("A candidate as name=<path data on the 32-unit grid>. Repeatable."),
      Flag.atLeast(0),
    ),
    candidates: Flag.String("candidates").pipe(
      Flag.withDescription('A JSON file of { "name": "<path data>" } candidates.'),
      Flag.optional,
    ),
    noEven: Flag.Boolean("no-even").pipe(
      Flag.withDescription("Do not add an even-grid variant of each candidate."),
      Flag.withDefault(false),
    ),
    out: Flag.String("out").pipe(
      Flag.withDescription("Where to write the contact sheet, relative to the repository."),
      Flag.withDefault(DEFAULT_OUTPUT),
    ),
    strict: Flag.Boolean("strict").pipe(
      Flag.withDescription("Exit non-zero when a soft-pixel gate fails."),
      Flag.withDefault(false),
    ),
  },
  iconBench,
).pipe(
  Command.withDescription(
    "Render brand-mark candidates into a contact sheet and measure softness.",
  ),
);

if (import.meta.main) {
  Command.run(iconBenchCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
