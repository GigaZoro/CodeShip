import { msg, t } from "~/i18n";
import { BUILT_IN_THEMES } from "@t3tools/shared/themePalettes";
import {
  MonitorIcon,
  MoonIcon,
  PaletteIcon,
  PauseIcon,
  PlayIcon,
  SlidersHorizontalIcon,
  SunIcon,
  SunMoonIcon,
} from "lucide-react";

import { useCustomThemes } from "../hooks/useCustomThemes";
import { useEnvironmentThemeDefinitions } from "../hooks/useEnvironmentTheme";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { updateClientSettings, useClientSettings } from "../hooks/useSettings";
import {
  previewThemePalette,
  resolveCandidateThemePreviewAppearance,
  useTheme,
} from "../hooks/useTheme";
import { getThemeDefinition, standardThemeForMode } from "../themePalette";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import {
  applyCalmPresetWithToast,
  planCalmPreset,
  selectCalmPresetSettings,
} from "./settings/calmPreset";
import { toggleThemeEditorForTheme, useThemeEditorStore } from "./settings/themeEditorStore";
import {
  STANDARD_THEME_CARDS,
  getThemeCardDefinition,
  ThemePreviewCircle,
} from "./settings/ThemePreviewCircles";
import { stackedThreadToast, toastManager } from "./ui/toast";

export const APPEARANCE_OPTIONS = [
  { mode: "system", label: msg("System"), icon: MonitorIcon },
  { mode: "light", label: msg("Light"), icon: SunIcon },
  { mode: "dark", label: msg("Dark"), icon: MoonIcon },
  { mode: "scheduled", label: msg("Day and night"), icon: SunMoonIcon },
] as const;

export function notifyThemeSaveFailure(): void {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: t("Couldn't save theme selection"),
      description: t("Try again."),
    }),
  );
}

// Reads its own source hooks so the compiler caches the cards on them. Taking the
// sources as arguments would leave it hook-free, and the compiler would cache nothing.
function useThemeCards() {
  const customThemes = useCustomThemes();
  const environmentThemes = useEnvironmentThemeDefinitions();
  const seen = new Set<string>();
  return [
    ...STANDARD_THEME_CARDS.map((card) => ({ ...card, id: null })),
    ...[...BUILT_IN_THEMES, ...customThemes, ...environmentThemes]
      .filter((definition) => {
        if (seen.has(definition.id)) return false;
        seen.add(definition.id);
        return true;
      })
      .map(getThemeCardDefinition),
  ];
}

export function useCommandPaletteThemeItems() {
  const {
    theme,
    themeHalves,
    resolvedTheme,
    systemDark,
    appearanceMode,
    refreshTheme,
    setAppearanceMode,
    setTheme,
    setThemeHalf,
  } = useTheme();
  const themeCards = useThemeCards();

  const changeThemeItem: CommandPaletteSubmenuItem = {
    kind: "submenu",
    value: "action:change-theme",
    searchTerms: ["change theme", "appearance", "colors", "palette"],
    title: t("Change theme"),
    icon: <PaletteIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <PaletteIcon className={ADDON_ICON_CLASS} />,
    shortcutCommand: "theme.select",
    groups: [
      {
        value: "themes",
        label: t("Change theme"),
        items: themeCards.map(({ id, label, previews }) => ({
          kind: "action",
          value: id === null ? "theme:standard" : `theme:palette:${id}`,
          title: label,
          description:
            previews.length === 1
              ? previews[0]!.mode === "light"
                ? t("For light mode")
                : t("For dark mode")
              : undefined,
          searchTerms: [label, "theme", "appearance"],
          icon: <PaletteIcon className={ITEM_ICON_CLASS} />,
          titleTrailingContent: (
            <span className="flex shrink-0 items-center gap-2">
              {(themeHalves?.[resolvedTheme] ?? getThemeDefinition(theme)?.id ?? null) === id ? (
                <span className="text-xs text-muted-foreground/70">{t("Current")}</span>
              ) : null}
              <span className="flex items-center gap-1" aria-hidden>
                {previews.map((preview) => (
                  <ThemePreviewCircle
                    key={preview.mode}
                    colors={preview.colors}
                    mode={preview.mode}
                    className="size-3 border-0"
                  />
                ))}
              </span>
            </span>
          ),
          preview: () => {
            if (useThemeEditorStore.getState().session !== null) return false;
            const candidate = id ?? standardThemeForMode(appearanceMode);
            const previewAppearance =
              previews.length === 1
                ? previews[0]!.mode
                : resolveCandidateThemePreviewAppearance(candidate, {
                    appearanceMode,
                    systemDark,
                  });
            previewThemePalette(candidate, previewAppearance);
            return true;
          },
          run: async () => {
            const saved =
              previews.length === 1 && id !== null
                ? setThemeHalf(previews[0]!.mode, id)
                : setTheme(id ?? standardThemeForMode(appearanceMode));
            if (!saved) {
              if (useThemeEditorStore.getState().session === null) {
                refreshTheme({ preservePreview: "editor" });
              }
              notifyThemeSaveFailure();
            }
          },
        })),
      },
    ],
  };

  const changeAppearanceItem: CommandPaletteSubmenuItem = {
    kind: "submenu",
    value: "action:change-appearance",
    searchTerms: [
      "change appearance",
      "light",
      "dark",
      "system",
      "mode",
      "toggle",
      "schedule",
      "day",
      "night",
    ],
    title: t("Change appearance"),
    icon: <MonitorIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <MonitorIcon className={ADDON_ICON_CLASS} />,
    shortcutCommand: "appearance.cycle",
    groups: [
      {
        value: "appearance",
        label: t("Change appearance"),
        items: APPEARANCE_OPTIONS.map(({ mode, label, icon: Icon }) => ({
          kind: "action",
          value: `appearance:${mode}`,
          title: t(label),
          searchTerms: [t(label), label, "appearance", "mode"],
          icon: <Icon className={ITEM_ICON_CLASS} />,
          titleTrailingContent:
            appearanceMode === mode ? (
              <span className="text-xs text-muted-foreground/70">{t("Current")}</span>
            ) : undefined,
          run: async () => {
            if (!setAppearanceMode(mode)) notifyThemeSaveFailure();
          },
        })),
      },
    ],
  };

  const themeEditorItem: CommandPaletteActionItem = {
    kind: "action",
    value: "action:theme-editor",
    searchTerms: ["theme", "appearance", "colors", "palette", "customize"],
    title: t("Toggle theme editor"),
    icon: <PaletteIcon className={ITEM_ICON_CLASS} />,
    shortcutCommand: "themeEditor.toggle",
    run: async () => {
      toggleThemeEditorForTheme({
        theme,
        themeHalves,
        initialAppearance: resolvedTheme,
      });
    },
  };

  const calmSettings = useClientSettings(selectCalmPresetSettings);
  const calmPlan = planCalmPreset(calmSettings);
  const calmPresetItem: CommandPaletteActionItem = {
    kind: "action",
    value: "action:apply-calm-preset",
    searchTerms: [
      "calm",
      "preset",
      "quiet",
      "appearance",
      "compact",
      "density",
      "essentials",
      "thread details",
      "fold",
      "status colors",
      "motion",
    ],
    title: t("Apply Calm preset"),
    description: calmPlan.isActive
      ? t("Already active")
      : t("Compact spacing, Essentials details, fold older turns, calm status colors and motion"),
    icon: <SlidersHorizontalIcon className={ITEM_ICON_CLASS} />,
    titleTrailingContent: calmPlan.isActive ? (
      <span className="text-xs text-muted-foreground/70">{t("Current")}</span>
    ) : undefined,
    run: async () => {
      applyCalmPresetWithToast();
    },
  };

  // Reduced motion in the OS keeps them paused, so the toggle would do nothing.
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const indicatorsPaused = useClientSettings((settings) => settings.pauseContinuousIndicators);
  const continuousIndicatorsItem: CommandPaletteActionItem | null = prefersReducedMotion
    ? null
    : {
        kind: "action",
        value: "action:toggle-continuous-indicators",
        searchTerms: [
          "pause",
          "resume",
          "spinner",
          "pulse",
          "shimmer",
          "animation",
          "motion",
          "loop",
        ],
        title: indicatorsPaused
          ? t("Resume continuous indicators")
          : t("Pause continuous indicators"),
        description: t("Spinners, pulses, and shimmer"),
        icon: indicatorsPaused ? (
          <PlayIcon className={ITEM_ICON_CLASS} />
        ) : (
          <PauseIcon className={ITEM_ICON_CLASS} />
        ),
        run: async () => {
          await updateClientSettings({ pauseContinuousIndicators: !indicatorsPaused });
        },
      };

  return {
    changeThemeItem,
    changeAppearanceItem,
    calmPresetItem,
    continuousIndicatorsItem,
    themeEditorItem,
    refreshTheme,
  };
}
