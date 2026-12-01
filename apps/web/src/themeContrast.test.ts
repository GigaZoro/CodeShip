import { BUILT_IN_THEMES } from "@t3tools/shared/themePalettes";
import { describe, expect, it } from "vite-plus/test";

import {
  MACHINE_ACCENT_COLORS,
  MACHINE_ACCENT_DARK_RAIL_COLORS,
} from "@t3tools/client-runtime/connection";
import { IDENTITY_RAIL_HEX_VALUES } from "./projectIconColors";
import {
  fixAllThemeContrast,
  fixThemeContrastPair,
  terminalPaletteContrastFailures,
  THEME_CONTRAST_PAIRS,
  themeContrastFailures,
} from "./themeContrast";
import {
  getStandardThemeColors,
  getThemeColorsForMode,
  getThemeModes,
  themeColorContrast,
} from "./themePalette";

describe("theme contrast", () => {
  it.each([
    ["#000000", "#ffffff", 21],
    ["#ffffff", "#ffffff", 1],
    ["#767676", "#ffffff", 4.54],
    ["#777777", "#ffffff", 4.48],
    ["#949494", "#ffffff", 3.03],
    ["#0000ff", "#ffffff", 8.59],
    ["#ff0000", "#ffffff", 4],
    ["#008000", "#ffffff", 5.14],
  ])("measures %s on %s at the WCAG ratio %d", (first, second, expected) => {
    expect(Math.abs(themeColorContrast(first, second) - expected)).toBeLessThanOrEqual(0.01);
    expect(Math.abs(themeColorContrast(second, first) - expected)).toBeLessThanOrEqual(0.01);
  });

  it("meets every pair's minimum in every built-in theme and appearance", () => {
    const failures = BUILT_IN_THEMES.flatMap((theme) =>
      getThemeModes(theme).flatMap((appearance) => {
        const colors = getThemeColorsForMode(theme, appearance)!;
        const pairs = themeContrastFailures(colors).map(
          ({ foreground, background, ratio, minimum }) =>
            `${theme.id} ${appearance}: ${foreground} on ${background} ${ratio.toFixed(2)} < ${minimum}`,
        );
        const palette = theme.terminalPalette?.[appearance];
        const terminal = palette
          ? terminalPaletteContrastFailures(palette, colors.terminalBackground).map(
              ({ index, ratio }) =>
                `${theme.id} ${appearance}: terminal colour ${index} ${ratio.toFixed(2)} < 3`,
            )
          : [];
        return [...pairs, ...terminal];
      }),
    );
    const standard = (["light", "dark"] as const).flatMap((appearance) =>
      themeContrastFailures(getStandardThemeColors(appearance)).map(
        ({ foreground, background }) => `standard ${appearance}: ${foreground} on ${background}`,
      ),
    );
    expect([...failures, ...standard]).toEqual([]);
  });

  it("keeps every machine rail tone at 3:1 on the sidebar and header in every theme", () => {
    const failures = [
      ...BUILT_IN_THEMES.flatMap((theme) =>
        getThemeModes(theme).map((appearance) => ({
          name: theme.id,
          appearance,
          colors: getThemeColorsForMode(theme, appearance)!,
        })),
      ),
      ...(["light", "dark"] as const).map((appearance) => ({
        name: "standard",
        appearance,
        colors: getStandardThemeColors(appearance),
      })),
    ].flatMap(({ name, appearance, colors }) =>
      MACHINE_ACCENT_COLORS.flatMap((accent) =>
        (["sidebar", "canvas"] as const).flatMap((surface) => {
          const tone = appearance === "light" ? accent : MACHINE_ACCENT_DARK_RAIL_COLORS[accent];
          const ratio = themeColorContrast(tone, colors[surface]);
          return ratio >= 3
            ? []
            : [`${name} ${appearance}: ${accent} on ${surface} ${ratio.toFixed(2)}`];
        }),
      ),
    );
    expect(failures).toEqual([]);
  });

  it("keeps every identity rail hue at 3:1 on the sidebar and header in every theme", () => {
    const failures = [
      ...BUILT_IN_THEMES.flatMap((theme) =>
        getThemeModes(theme).map((appearance) => ({
          name: theme.id,
          appearance,
          colors: getThemeColorsForMode(theme, appearance)!,
        })),
      ),
      ...(["light", "dark"] as const).map((appearance) => ({
        name: "standard",
        appearance,
        colors: getStandardThemeColors(appearance),
      })),
    ].flatMap(({ name, appearance, colors }) =>
      IDENTITY_RAIL_HEX_VALUES.flatMap((tones) =>
        (["sidebar", "canvas"] as const).flatMap((surface) => {
          const hex = tones[appearance];
          const ratio = themeColorContrast(hex, colors[surface]);
          return ratio >= 3
            ? []
            : [`${name} ${appearance}: ${hex} on ${surface} ${ratio.toFixed(2)}`];
        }),
      ),
    );
    expect(failures).toEqual([]);
  });

  it("flags terminal text colours below 3:1 and skips black, bright black and white", () => {
    const palette = Array.from({ length: 16 }, () => "#000000");
    palette[1] = "#111111";
    palette[9] = "#ffffff";
    expect(terminalPaletteContrastFailures(palette, "#000000").map(({ index }) => index)).toEqual([
      1, 2, 3, 4, 5, 6, 10, 11, 12, 13, 14,
    ]);
  });

  it("fixes a shared foreground on every surface it sits on, even when they straddle mid-grey", () => {
    const colors = getThemeColorsForMode(BUILT_IN_THEMES[0]!, "light")!;
    const broken = {
      ...colors,
      canvas: "#6e6e6e",
      surface: "#767676",
      surfaceRaised: "#6e6e6e",
      surfaceOverlay: "#767676",
      text: "#6e6e6e",
    };
    const textPair = THEME_CONTRAST_PAIRS.find(({ foreground }) => foreground === "text")!;
    const fixed = fixThemeContrastPair(broken, textPair);
    expect(themeContrastFailures(fixed).filter(({ foreground }) => foreground === "text")).toEqual(
      [],
    );
  });

  it("brings a failing pair to its minimum in one nudge without touching the surface", () => {
    const colors = getThemeColorsForMode(BUILT_IN_THEMES[0]!, "light")!;
    for (const pair of THEME_CONTRAST_PAIRS) {
      const broken = { ...colors, [pair.foreground]: colors[pair.background] };
      expect(themeContrastFailures(broken).some((f) => f.foreground === pair.foreground)).toBe(
        true,
      );
      const fixed = fixThemeContrastPair(broken, pair);
      expect(
        themeColorContrast(fixed[pair.foreground], fixed[pair.background]),
      ).toBeGreaterThanOrEqual(pair.minimum);
      expect(fixed[pair.background]).toBe(broken[pair.background]);
    }
  });

  it("fixes every failing pair at once when one muted colour breaks several", () => {
    const colors = getThemeColorsForMode(BUILT_IN_THEMES[0]!, "light")!;
    const grey = "#c0c0c0";
    const broken = {
      ...colors,
      textMuted: grey,
      mutedForeground: grey,
      secondaryLabel: grey,
      placeholder: grey,
      iconMuted: grey,
      sidebarMutedForeground: grey,
    };
    expect(themeContrastFailures(broken).length).toBeGreaterThan(1);
    expect(themeContrastFailures(fixAllThemeContrast(broken))).toEqual([]);
  });
});
