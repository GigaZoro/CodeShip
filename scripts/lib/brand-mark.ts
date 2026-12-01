import { BRAND_MARK_CUTS, BRAND_MARK_GRID, measureBrandMark } from "@t3tools/shared/brandMark";

import { BRAND_ASSET_PATHS, BRAND_CHANNEL_COLORS, type BrandColors } from "./brand-assets.ts";

const BRAND_MARK_PATH = BRAND_MARK_CUTS.standard;
export const ICON_CANVAS_SIZE = 128;
const ICON_MARK_SCALE = 2.7;

const svgNumber = (value: number) => String(Number(value.toFixed(3)));

// Centres a mark's bounding box on the icon canvas.
const iconMarkOffset = (path: string) => {
  const bounds = measureBrandMark(path).bounds;
  return {
    bounds,
    x: ICON_CANVAS_SIZE / 2 - (bounds.x + bounds.width / 2) * ICON_MARK_SCALE,
    y: ICON_CANVAS_SIZE / 2 - (bounds.y + bounds.height / 2) * ICON_MARK_SCALE,
  };
};

const shippedOffset = iconMarkOffset(BRAND_MARK_PATH);

export const ICON_MARK_BOUNDS = {
  x: shippedOffset.bounds.x * ICON_MARK_SCALE + shippedOffset.x,
  y: shippedOffset.bounds.y * ICON_MARK_SCALE + shippedOffset.y,
  width: shippedOffset.bounds.width * ICON_MARK_SCALE,
  height: shippedOffset.bounds.height * ICON_MARK_SCALE,
};

export const iconMarkPath = (fill: string, path: string = BRAND_MARK_PATH) => {
  const offset = iconMarkOffset(path);
  return `<path d="${path}" transform="translate(${svgNumber(offset.x)} ${svgNumber(offset.y)}) scale(${svgNumber(ICON_MARK_SCALE)})" fill="${fill}"/>`;
};

const widgetMarkSvg =
  () => `<svg width="${BRAND_MARK_GRID}" height="${BRAND_MARK_GRID}" viewBox="0 0 ${BRAND_MARK_GRID} ${BRAND_MARK_GRID}" fill="none" xmlns="http://www.w3.org/2000/svg">
  <path d="${BRAND_MARK_PATH}" fill="black"/>
</svg>
`;

export const logoSvg = (
  colors: BrandColors,
  path: string = BRAND_MARK_PATH,
) => `<svg width="${ICON_CANVAS_SIZE}" height="${ICON_CANVAS_SIZE}" viewBox="0 0 ${ICON_CANVAS_SIZE} ${ICON_CANVAS_SIZE}" fill="none" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="surface" x1="16" y1="0" x2="112" y2="128" gradientUnits="userSpaceOnUse">
      <stop stop-color="#17283b"/>
      <stop offset="1" stop-color="#090e19"/>
    </linearGradient>
    <linearGradient id="mark" x1="3" y1="4" x2="29" y2="28" gradientUnits="userSpaceOnUse">
      <stop stop-color="${colors.highlight}"/>
      <stop offset="1" stop-color="${colors.base}"/>
    </linearGradient>
    <radialGradient id="glow" cx="64" cy="64" r="44" gradientUnits="userSpaceOnUse">
      <stop stop-color="${colors.highlight}" stop-opacity="0.28"/>
      <stop offset="1" stop-color="${colors.highlight}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect x="1" y="1" width="126" height="126" rx="29" fill="url(#surface)" stroke="#304255" stroke-width="2"/>
  <circle cx="64" cy="64" r="44" fill="url(#glow)"/>
  ${iconMarkPath("url(#mark)", path)}
</svg>
`;

const nativeMarkSvg = (colors: BrandColors) =>
  `<svg width="${ICON_CANVAS_SIZE}" height="${ICON_CANVAS_SIZE}" viewBox="0 0 ${ICON_CANVAS_SIZE} ${ICON_CANVAS_SIZE}" fill="none" xmlns="http://www.w3.org/2000/svg">${iconMarkPath(colors.highlight)}</svg>\n`;

/** The SVG files generated from the mark, by repository-relative path. */
export const brandMarkSvgOutputs = (): ReadonlyMap<string, string> =>
  new Map([
    ["apps/mobile/assets/widget/T3Mark.svg", widgetMarkSvg()],
    [BRAND_ASSET_PATHS.productionLogoSvg, logoSvg(BRAND_CHANNEL_COLORS.production)],
    [
      `${BRAND_ASSET_PATHS.developmentIconComposerProject}/Assets/text.svg`,
      nativeMarkSvg(BRAND_CHANNEL_COLORS.development),
    ],
    [
      `${BRAND_ASSET_PATHS.nightlyIconComposerProject}/Assets/text.svg`,
      nativeMarkSvg(BRAND_CHANNEL_COLORS.nightly),
    ],
    [
      `${BRAND_ASSET_PATHS.productionIconComposerProject}/Assets/text.svg`,
      nativeMarkSvg(BRAND_CHANNEL_COLORS.production),
    ],
  ]);
