import type {
  ThemeAppearance,
  ThemeDiffToolRole,
  ThemeDiffToolRoles,
} from "@t3tools/shared/themePalettes";
import {
  readableThemeColorOn,
  resolveDiffToolRoles,
  themeColorContrast,
  type ThemeColorRole,
  type ThemeColors,
} from "./themePalette";

/** WCAG 2.2 AA minimums: 1.4.3 for text, 1.4.11 for input boundaries, focus and icons. */
const TEXT_CONTRAST = 4.5;
const UI_CONTRAST = 3;

export type ThemeContrastPair = Readonly<{
  foreground: ThemeColorRole;
  background: ThemeColorRole;
  minimum: number;
}>;

const text = (foreground: ThemeColorRole, background: ThemeColorRole): ThemeContrastPair => ({
  foreground,
  background,
  minimum: TEXT_CONTRAST,
});
const ui = (foreground: ThemeColorRole, background: ThemeColorRole): ThemeContrastPair => ({
  foreground,
  background,
  minimum: UI_CONTRAST,
});

/** Each foreground role paired with the surface the app paints it on. */
export const THEME_CONTRAST_PAIRS: ReadonlyArray<ThemeContrastPair> = [
  text("text", "canvas"),
  text("text", "surface"),
  text("text", "surfaceRaised"),
  text("text", "surfaceOverlay"),
  text("textMuted", "canvas"),
  text("textMuted", "surface"),
  text("mutedForeground", "canvas"),
  text("mutedForeground", "surface"),
  text("secondaryLabel", "canvas"),
  text("secondaryLabel", "surface"),
  text("toolbarForeground", "toolbar"),
  text("toolbarControlForeground", "toolbarControl"),
  text("accentForeground", "accent"),
  text("secondaryForeground", "secondary"),
  text("mutedForeground", "muted"),
  text("placeholder", "surfaceRaised"),
  text("errorForeground", "errorSurface"),
  text("warningForeground", "warningSurface"),
  text("updateForeground", "updateSurface"),
  text("accentSurfaceForeground", "accentSurface"),
  text("messageForeground", "messageSurface"),
  text("messageActionForeground", "messageAction"),
  text("codeForeground", "codeBackground"),
  text("searchMatchForeground", "searchMatchBackground"),
  text("searchMatchActiveForeground", "searchMatchActiveBackground"),
  text("sidebarForeground", "sidebar"),
  text("sidebarMutedForeground", "sidebar"),
  text("terminalForeground", "terminalBackground"),
  ui("focus", "canvas"),
  ui("focus", "surface"),
  ui("iconMuted", "canvas"),
  ui("terminalCursor", "terminalBackground"),
];

export type ThemeContrastFailure = ThemeContrastPair & Readonly<{ ratio: number }>;

export function themeContrastFailures(colors: ThemeColors): ReadonlyArray<ThemeContrastFailure> {
  return THEME_CONTRAST_PAIRS.flatMap((pair) => {
    const ratio = themeColorContrast(colors[pair.foreground], colors[pair.background]);
    return ratio < pair.minimum ? [{ ...pair, ratio }] : [];
  });
}

/**
 * ANSI colours an app paints as text on the terminal background. Black (0),
 * bright black (8, the dim grey for faint text) and white (7, 15) are
 * background, de-emphasis and reverse-video colours by convention, so some of
 * them are meant to nearly vanish into a dark or light terminal.
 */
const TERMINAL_TEXT_ANSI_INDICES = [1, 2, 3, 4, 5, 6, 9, 10, 11, 12, 13, 14] as const;

export type TerminalContrastFailure = Readonly<{ index: number; ratio: number }>;

export function terminalPaletteContrastFailures(
  palette: ReadonlyArray<string>,
  background: string,
): ReadonlyArray<TerminalContrastFailure> {
  return TERMINAL_TEXT_ANSI_INDICES.flatMap((index) => {
    const color = palette[index];
    if (color === undefined) return [];
    const ratio = themeColorContrast(color, background);
    return ratio < UI_CONTRAST ? [{ index, ratio }] : [];
  });
}

/**
 * Moves only the foreground's lightness, solved against every surface it is
 * paired with, so fixing one pair cannot break another that shares it.
 */
export function fixThemeContrastPair(colors: ThemeColors, pair: ThemeContrastPair): ThemeColors {
  const pairs = THEME_CONTRAST_PAIRS.filter(({ foreground }) => foreground === pair.foreground);
  const minimum = Math.max(...pairs.map(({ minimum }) => minimum));
  return {
    ...colors,
    [pair.foreground]: readableThemeColorOn(
      colors[pair.foreground],
      pairs.map(({ background }) => colors[background]),
      minimum,
    ),
  };
}

export function fixAllThemeContrast(colors: ThemeColors): ThemeColors {
  return themeContrastFailures(colors).reduce(fixThemeContrastPair, colors);
}

export type DiffToolContrastFailure = Readonly<{
  foreground: ThemeDiffToolRole | ThemeColorRole;
  background: ThemeDiffToolRole | ThemeColorRole;
  ratio: number;
  minimum: number;
}>;

/**
 * Diff and tool roles on the surfaces they are painted on: coloured text on the canvas and code
 * surface, code text on the changed-row tints, and each tool glyph on its own surface.
 */
export function diffToolContrastFailures(
  colors: ThemeColors,
  roles: ThemeDiffToolRoles | undefined,
  appearance: ThemeAppearance,
): ReadonlyArray<DiffToolContrastFailure> {
  const resolved = resolveDiffToolRoles(colors, roles, appearance);
  const color = (role: ThemeDiffToolRole | ThemeColorRole) =>
    role in resolved ? resolved[role as ThemeDiffToolRole].color : colors[role as ThemeColorRole];
  const pairs: ReadonlyArray<
    readonly [ThemeDiffToolRole | ThemeColorRole, ThemeDiffToolRole | ThemeColorRole, number]
  > = [
    ["diffAdded", "canvas", TEXT_CONTRAST],
    ["diffAdded", "codeBackground", TEXT_CONTRAST],
    ["diffRemoved", "canvas", TEXT_CONTRAST],
    ["diffRemoved", "codeBackground", TEXT_CONTRAST],
    ["diffHunk", "diffHunkSurface", TEXT_CONTRAST],
    ["codeForeground", "diffAddedSurface", TEXT_CONTRAST],
    ["codeForeground", "diffRemovedSurface", TEXT_CONTRAST],
    ["diffAdded", "diffAddedSurface", UI_CONTRAST],
    ["diffRemoved", "diffRemovedSurface", UI_CONTRAST],
    ["toolRunning", "canvas", UI_CONTRAST],
    ["toolSuccess", "canvas", UI_CONTRAST],
    ["toolError", "canvas", UI_CONTRAST],
    ["toolRunning", "toolRunningSurface", UI_CONTRAST],
    ["toolSuccess", "toolSuccessSurface", UI_CONTRAST],
    ["toolError", "toolErrorSurface", UI_CONTRAST],
  ];
  return pairs.flatMap(([foreground, background, minimum]) => {
    const ratio = themeColorContrast(color(foreground), color(background));
    return ratio < minimum ? [{ foreground, background, ratio, minimum }] : [];
  });
}
