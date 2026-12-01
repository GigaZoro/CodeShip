import { ProjectIconColor } from "@t3tools/contracts";

/**
 * Rail colours per hue: Tailwind 600 in light (700 for lime, green and cyan, which miss 3:1 at
 * 600) and 400 in dark. Gray is neutral slate. Red, rose, orange, amber and yellow are the bands
 * status uses, so a project in one of them draws its icon and rail in the nearest hue outside them.
 */
export const IDENTITY_RAIL_HEX = {
  lime: { light: "#4d7c0f", dark: "#a3e635" },
  green: { light: "#15803d", dark: "#4ade80" },
  emerald: { light: "#048059", dark: "#34d399" },
  teal: { light: "#0b7e74", dark: "#2dd4bf" },
  cyan: { light: "#0e7490", dark: "#22d3ee" },
  sky: { light: "#0275b1", dark: "#38bdf8" },
  blue: { light: "#2563eb", dark: "#62a6fa" },
  indigo: { light: "#4f46e5", dark: "#939cf9" },
  violet: { light: "#7c3aed", dark: "#ad93fa" },
  purple: { light: "#9333ea", dark: "#c389fc" },
  fuchsia: { light: "#ba25cd", dark: "#e879f9" },
  pink: { light: "#d22572", dark: "#f579ba" },
  gray: { light: "#475569", dark: "#95a4b9" },
} as const satisfies Partial<Record<ProjectIconColor, { light: string; dark: string }>>;

export type IdentityRailColor = keyof typeof IDENTITY_RAIL_HEX;

export const STATUS_BAND_RAIL_SUBSTITUTE = {
  red: "pink",
  rose: "pink",
  orange: "lime",
  amber: "lime",
  yellow: "lime",
} as const satisfies Record<Exclude<ProjectIconColor, IdentityRailColor>, IdentityRailColor>;

export function identityRailColorOf(color: ProjectIconColor): IdentityRailColor {
  return color in IDENTITY_RAIL_HEX
    ? (color as IdentityRailColor)
    : STATUS_BAND_RAIL_SUBSTITUTE[color as keyof typeof STATUS_BAND_RAIL_SUBSTITUTE];
}

export function identityRailHex(color: IdentityRailColor): { light: string; dark: string } {
  return IDENTITY_RAIL_HEX[color];
}

export interface ProjectIdentity {
  readonly monogram: string;
  readonly color: IdentityRailColor;
}

function normalizeProjectName(projectName: string): string {
  return projectName.normalize("NFKC").trim();
}

export function projectMonogram(projectName: string): string {
  const words = normalizeProjectName(projectName).match(/[\p{L}\p{N}]+/gu) ?? [];
  const firstWord = words[0];
  if (!firstWord) return "PR";

  const glyphs = Array.from(firstWord);
  const first = glyphs[0] ?? "P";
  const second =
    glyphs.slice(1).find((glyph) => /\p{N}/u.test(glyph)) ??
    (words.length > 1 ? Array.from(words.at(-1) ?? "")[0] : glyphs.at(-1)) ??
    first;
  return Array.from(`${first}${second}`.toUpperCase()).slice(0, 2).join("");
}

/** The hash picks among all 18 colours, so existing projects keep theirs; status hues are then swapped. */
function projectColor(projectName: string): IdentityRailColor {
  const seed = normalizeProjectName(projectName).toLocaleLowerCase("en-US") || "project";
  let index = 0;
  for (const glyph of seed) {
    index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % ProjectIconColor.literals.length;
  }
  return identityRailColorOf(ProjectIconColor.literals[index] ?? "blue");
}

/** One derivation for web and mobile, so a project's icon and rail show the same colour everywhere. */
export function deriveProjectIdentity(projectName: string): ProjectIdentity {
  return {
    monogram: projectMonogram(projectName),
    color: projectColor(projectName),
  };
}
