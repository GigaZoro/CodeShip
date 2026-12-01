import type { ProjectIconColor } from "@t3tools/contracts";
import { msg, type Message } from "~/i18n";

export const PROJECT_ICON_COLORS: ReadonlyArray<{
  readonly value: ProjectIconColor;
  readonly label: Message;
  readonly className: string;
  readonly swatchClassName: string;
}> = [
  {
    value: "gray",
    label: msg("Gray"),
    className: "text-gray-600 dark:text-gray-400",
    swatchClassName: "bg-gray-500",
  },
  {
    value: "red",
    label: msg("Red"),
    className: "text-red-600 dark:text-red-400",
    swatchClassName: "bg-red-500",
  },
  {
    value: "orange",
    label: msg("Orange"),
    className: "text-orange-600 dark:text-orange-400",
    swatchClassName: "bg-orange-500",
  },
  {
    value: "amber",
    label: msg("Amber"),
    className: "text-amber-600 dark:text-amber-400",
    swatchClassName: "bg-amber-500",
  },
  {
    value: "yellow",
    label: msg("Yellow"),
    className: "text-yellow-600 dark:text-yellow-400",
    swatchClassName: "bg-yellow-500",
  },
  {
    value: "lime",
    label: msg("Lime"),
    className: "text-lime-600 dark:text-lime-400",
    swatchClassName: "bg-lime-500",
  },
  {
    value: "green",
    label: msg("Green"),
    className: "text-green-600 dark:text-green-400",
    swatchClassName: "bg-green-500",
  },
  {
    value: "emerald",
    label: msg("Emerald"),
    className: "text-emerald-600 dark:text-emerald-400",
    swatchClassName: "bg-emerald-500",
  },
  {
    value: "teal",
    label: msg("Teal"),
    className: "text-teal-600 dark:text-teal-400",
    swatchClassName: "bg-teal-500",
  },
  {
    value: "cyan",
    label: msg("Cyan"),
    className: "text-cyan-600 dark:text-cyan-400",
    swatchClassName: "bg-cyan-500",
  },
  {
    value: "sky",
    label: msg("Sky"),
    className: "text-sky-600 dark:text-sky-400",
    swatchClassName: "bg-sky-500",
  },
  {
    value: "blue",
    label: msg("Blue"),
    className: "text-blue-600 dark:text-blue-400",
    swatchClassName: "bg-blue-500",
  },
  {
    value: "indigo",
    label: msg("Indigo"),
    className: "text-indigo-600 dark:text-indigo-400",
    swatchClassName: "bg-indigo-500",
  },
  {
    value: "violet",
    label: msg("Violet"),
    className: "text-violet-600 dark:text-violet-400",
    swatchClassName: "bg-violet-500",
  },
  {
    value: "purple",
    label: msg("Purple"),
    className: "text-purple-600 dark:text-purple-400",
    swatchClassName: "bg-purple-500",
  },
  {
    value: "fuchsia",
    label: msg("Fuchsia"),
    className: "text-fuchsia-600 dark:text-fuchsia-400",
    swatchClassName: "bg-fuchsia-500",
  },
  {
    value: "pink",
    label: msg("Pink"),
    className: "text-pink-600 dark:text-pink-400",
    swatchClassName: "bg-pink-500",
  },
  {
    value: "rose",
    label: msg("Rose"),
    className: "text-rose-600 dark:text-rose-400",
    swatchClassName: "bg-rose-500",
  },
];

const PROJECT_ICON_COLOR_CLASSES = Object.fromEntries(
  PROJECT_ICON_COLORS.map(({ value, className }) => [value, className]),
) as Record<ProjectIconColor, string>;

export function projectIconColorClassName(color: ProjectIconColor): string {
  return PROJECT_ICON_COLOR_CLASSES[color];
}

/**
 * Rail colours per hue: Tailwind 600 in light (700 for lime, green and cyan, which miss 3:1 at
 * 600) and 400 in dark. Gray is neutral slate. Red, rose, orange, amber and yellow are the bands
 * status uses, so a project picked in one draws its rail in the nearest hue outside them.
 */
const IDENTITY_RAIL_HEX = {
  lime: { light: "#4d7c0f", dark: "#a3e635" },
  green: { light: "#15803d", dark: "#4ade80" },
  emerald: { light: "#059669", dark: "#34d399" },
  teal: { light: "#0d9488", dark: "#2dd4bf" },
  cyan: { light: "#0e7490", dark: "#22d3ee" },
  sky: { light: "#0284c7", dark: "#38bdf8" },
  blue: { light: "#2563eb", dark: "#60a5fa" },
  indigo: { light: "#4f46e5", dark: "#818cf8" },
  violet: { light: "#7c3aed", dark: "#a78bfa" },
  purple: { light: "#9333ea", dark: "#c084fc" },
  fuchsia: { light: "#c026d3", dark: "#e879f9" },
  pink: { light: "#db2777", dark: "#f472b6" },
  gray: { light: "#475569", dark: "#94a3b8" },
} as const satisfies Partial<Record<ProjectIconColor, { light: string; dark: string }>>;

export type IdentityRailColor = keyof typeof IDENTITY_RAIL_HEX;

const STATUS_BAND_RAIL_SUBSTITUTE = {
  red: "pink",
  rose: "pink",
  orange: "lime",
  amber: "lime",
  yellow: "lime",
} as const satisfies Record<Exclude<ProjectIconColor, IdentityRailColor>, IdentityRailColor>;

/** The hues automatic project colours hash into: every rail hue but the neutral. */
export const IDENTITY_RAIL_COLORS: ReadonlyArray<(typeof PROJECT_ICON_COLORS)[number]> =
  PROJECT_ICON_COLORS.filter(({ value }) => value in IDENTITY_RAIL_HEX && value !== "gray");

export function identityRailColorOf(color: ProjectIconColor): IdentityRailColor {
  return color in IDENTITY_RAIL_HEX
    ? (color as IdentityRailColor)
    : STATUS_BAND_RAIL_SUBSTITUTE[color as keyof typeof STATUS_BAND_RAIL_SUBSTITUTE];
}

export function identityRailHex(color: IdentityRailColor): { light: string; dark: string } {
  return IDENTITY_RAIL_HEX[color];
}

/** Every rail colour, for the contrast checker. */
export const IDENTITY_RAIL_HEX_VALUES: ReadonlyArray<{ light: string; dark: string }> =
  Object.values(IDENTITY_RAIL_HEX);
