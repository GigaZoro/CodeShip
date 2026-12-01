import {
  DIFF_EMPHASIS_MIX,
  DIFF_SURFACE_MIX,
  HUNK_SURFACE_MIX,
  type ThemeAppearance,
  type ThemeDiffToolRole,
  type ThemeDiffToolRoles,
} from "@t3tools/shared/themePalettes";
import {
  mixThemeColors,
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
  background: ThemeDiffToolRole | ThemeColorRole | "diffAddedEmphasis" | "diffRemovedEmphasis";
  /** The surface the row tint is mixed from: the code surface, or the canvas the main diff panel paints on. */
  base: "codeBackground" | "canvas";
  ratio: number;
  minimum: number;
}>;

/**
 * Diff and tool roles on the surfaces they are painted on. Row tints mix from the code surface in
 * the file viewer and from the canvas in the main diff panel, so each is checked on both.
 */
export function diffToolContrastFailures(
  colors: ThemeColors,
  roles: ThemeDiffToolRoles | undefined,
  appearance: ThemeAppearance,
): ReadonlyArray<DiffToolContrastFailure> {
  const resolved = resolveDiffToolRoles(colors, roles, appearance);
  const surfaceMix = DIFF_SURFACE_MIX[appearance];
  const failures: DiffToolContrastFailure[] = [];
  const check = (
    foreground: DiffToolContrastFailure["foreground"],
    foregroundColor: string,
    background: DiffToolContrastFailure["background"],
    backgroundColor: string,
    base: DiffToolContrastFailure["base"],
    minimum: number,
  ) => {
    const ratio = themeColorContrast(foregroundColor, backgroundColor);
    const seen = failures.some(
      (failure) =>
        failure.foreground === foreground &&
        failure.background === background &&
        failure.ratio === ratio,
    );
    if (ratio < minimum && !seen) failures.push({ foreground, background, base, ratio, minimum });
  };

  for (const base of ["codeBackground", "canvas"] as const) {
    const under = colors[base];
    for (const [role, surface] of [
      ["diffAdded", "diffAddedSurface"],
      ["diffRemoved", "diffRemovedSurface"],
    ] as const) {
      const roleColor = resolved[role].color;
      const surfaceColor = resolved[surface].explicit
        ? resolved[surface].color
        : mixThemeColors(under, roleColor, surfaceMix);
      const emphasis = mixThemeColors(under, roleColor, DIFF_EMPHASIS_MIX);
      check("codeForeground", colors.codeForeground, surface, surfaceColor, base, TEXT_CONTRAST);
      check(role, roleColor, surface, surfaceColor, base, UI_CONTRAST);
      check(
        "codeForeground",
        colors.codeForeground,
        `${role}Emphasis`,
        emphasis,
        base,
        TEXT_CONTRAST,
      );
      check(role, roleColor, base, under, base, TEXT_CONTRAST);
    }
    const hunkSurface = resolved.diffHunkSurface.explicit
      ? resolved.diffHunkSurface.color
      : mixThemeColors(under, colors.codeForeground, HUNK_SURFACE_MIX);
    check("diffHunk", resolved.diffHunk.color, "diffHunkSurface", hunkSurface, base, TEXT_CONTRAST);
  }
  check(
    "toolRunning",
    resolved.toolRunning.color,
    "canvas",
    colors.canvas,
    "canvas",
    TEXT_CONTRAST,
  );
  check("toolError", resolved.toolError.color, "canvas", colors.canvas, "canvas", TEXT_CONTRAST);
  check("toolSuccess", resolved.toolSuccess.color, "canvas", colors.canvas, "canvas", UI_CONTRAST);
  return failures;
}
