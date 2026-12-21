import { t } from "~/i18n";
import { CheckIcon, MoonIcon, SunIcon } from "lucide-react";
import type { CSSProperties } from "react";
import { THEME_PREVIEW_RENDER_SPECS } from "@t3tools/shared/themePreview";
import { cn } from "../../lib/utils";
import {
  getStandardPaintedThemeColors,
  getThemeColorsForMode,
  getThemeModes,
  type ThemeAppearance,
  type ThemeColors,
  type ThemeDefinition,
} from "../../themePalette";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ThemeWireframe } from "./ThemeWireframe";

type ThemeCardPreview = {
  mode: ThemeAppearance;
  colors: ThemeColors;
};
export type ThemeCardDefinition = {
  id: string;
  label: string;
  previews: ReadonlyArray<ThemeCardPreview>;
};
export type ThemeMode = ThemeAppearance | "system";

export const STANDARD_THEME_CARDS: ReadonlyArray<ThemeCardDefinition> = [
  {
    id: "default",
    label: "T3.CodeShip",
    previews: (["light", "dark"] as const).map((mode) => ({
      mode,
      colors: getStandardPaintedThemeColors(mode),
    })),
  },
];

export function previewColorsOf(
  card: ThemeCardDefinition,
  mode: ThemeAppearance,
): ThemeColors | null {
  return card.previews.find((preview) => preview.mode === mode)?.colors ?? null;
}

export function getThemeCardDefinition(theme: ThemeDefinition): ThemeCardDefinition {
  return {
    id: theme.id,
    label: theme.label,
    previews: getThemeModes(theme).map((mode) => ({
      mode,
      colors: getThemeColorsForMode(theme, mode) ?? theme.colors,
    })),
  };
}

function getThemePreviewStyle(colors: ThemeColors, mode: ThemeAppearance): CSSProperties {
  const spec = THEME_PREVIEW_RENDER_SPECS[mode];
  const modeBase = `color-mix(in oklab, ${colors.canvas} ${spec.baseWeight * 100}%, ${spec.baseTarget})`;
  const accentPosition = `${spec.accent.center[0] * 100}% ${spec.accent.center[1] * 100}%`;
  const actionPosition = `${spec.action.center[0] * 100}% ${spec.action.center[1] * 100}%`;
  return {
    backgroundColor: modeBase,
    backgroundImage: [
      `radial-gradient(circle at ${accentPosition} in oklab, ${colors.accent} 0%, color-mix(in oklab, ${colors.accent} ${spec.accent.middleOpacity * 100}%, transparent) ${spec.accent.middleOffset * 100}%, transparent ${spec.accent.endOffset * 100}%)`,
      `radial-gradient(circle at ${actionPosition} in oklab, color-mix(in oklab, ${colors.messageAction} ${spec.action.startOpacity * 100}%, transparent) 0%, transparent ${spec.action.endOffset * 100}%)`,
    ].join(", "),
  };
}

function themePreviewEdgeShadow(mode: ThemeAppearance): string {
  return mode === "dark"
    ? "inset 0 0 0 1px rgb(255 255 255 / 0.14), 0 1px 2px rgb(0 0 0 / 0.18)"
    : "inset 0 0 0 1px rgb(0 0 0 / 0.10), 0 1px 2px rgb(0 0 0 / 0.08)";
}

export function ThemePreviewCircle({
  colors,
  mode,
  className,
}: {
  colors: ThemeColors;
  mode: ThemeAppearance;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative block size-14 shrink-0 overflow-hidden rounded-full border-2 border-background",
        className,
      )}
      style={{ boxShadow: themePreviewEdgeShadow(mode) }}
    >
      <span
        className="absolute inset-0 rounded-full"
        style={{
          ...getThemePreviewStyle(colors, mode),
          filter: `blur(${THEME_PREVIEW_RENDER_SPECS[mode].blurAt56Px}px)`,
          transform: `scale(${THEME_PREVIEW_RENDER_SPECS[mode].scale})`,
        }}
      />
    </span>
  );
}

export function ThemeModePreviews({
  label,
  activeModes,
  onSelectMode,
  previews,
}: {
  label: string;
  activeModes: ReadonlyArray<ThemeMode>;
  onSelectMode: (mode: ThemeMode) => void;
  previews: ThemeCardDefinition["previews"];
}) {
  return (
    <div className="flex items-center justify-center gap-2 px-3 pt-3">
      {previews.map((preview) => {
        const mode = preview.mode;
        const isPicked = activeModes.includes(mode);
        return (
          <SharedTooltipTrigger
            key={mode}
            render={
              <button
                aria-label={
                  mode === "light"
                    ? t("Use {label} light mode", { label })
                    : t("Use {label} dark mode", { label })
                }
                aria-pressed={isPicked}
                className={cn(
                  "min-w-0 flex-1 cursor-pointer space-y-1 rounded-lg border p-1 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-foreground",
                  isPicked ? "border-ring bg-accent/30" : "border-transparent hover:bg-accent/50",
                )}
                onClick={(event) => {
                  event.stopPropagation();
                  onSelectMode(mode);
                }}
                type="button"
              >
                <ThemeWireframe className="max-w-32" panes={[{ colors: preview.colors }]} />
                <span className="flex items-center justify-center gap-1 text-xs">
                  {mode === "light" ? (
                    <SunIcon aria-hidden className="size-3" />
                  ) : (
                    <MoonIcon aria-hidden className="size-3" />
                  )}
                  {mode === "light" ? t("Light") : t("Dark")}
                  {isPicked ? <CheckIcon aria-hidden className="size-3.5" /> : null}
                </span>
              </button>
            }
            label={mode === "light" ? t("Use for light mode only") : t("Use for dark mode only")}
          />
        );
      })}
    </div>
  );
}
