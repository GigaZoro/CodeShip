import type { CSSProperties } from "react";
import { useState } from "react";
import {
  DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE,
  DEFAULT_UNIFIED_SETTINGS,
  type ChatWidth,
  type HtmlPreviewWidth,
  type EffortDisplay,
  type InterfaceDensity,
  type MotionLevel,
  type IdentityRail,
  type StatusColors,
  type EnvironmentIdentificationMode,
  MAX_APPEARANCE_CONTRAST,
  MAX_GLASS_OPACITY,
  MIN_APPEARANCE_CONTRAST,
  MIN_GLASS_OPACITY,
  MOTION_LEVEL_PANEL_DURATION_MS,
} from "@t3tools/contracts/settings";
import {
  resolveSidebarStageBackdropVariant,
  type SidebarStageBackdropVariant,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { useCustomThemes } from "../../hooks/useCustomThemes";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { msg, t, type Message } from "~/i18n";
import { useClientSettings, useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { usePrimaryEnvironment } from "../../state/environments";
import { deviceSettingsProfileAvailability } from "@t3tools/client-runtime/state/device-settings-profile";
import { useTheme } from "../../hooks/useTheme";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { setFollowDeviceSettingsProfile } from "./DeviceSettingsProfileCoordinator";
import { ThemeLibrary } from "./ThemeSettings";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import { AdvancedSettings } from "./AdvancedSettings";
import { PanelAnimationsPreview } from "./PanelAnimationsPreview";
import { AccentColorPicker } from "./AccentColorPicker";
import { CalmPresetRow } from "./CalmPresetRow";
import { MachineRailColorRows } from "./MachineRailColorRows";
import { TypographySection } from "./TypographySettings";

const ENVIRONMENT_IDENTIFICATION_LABELS: Record<EnvironmentIdentificationMode, Message> = {
  artwork: msg("Artwork"),
  "nightly-artwork": msg("Nightly artwork"),
  "dev-artwork": msg("Dev artwork"),
  pill: msg("Version pill"),
  none: msg("None"),
};

// The default "artwork" follows the running channel, so it is labeled as that channel's art,
// or as "None" on Latest. The other channel's art is offered as a fixed choice.
function environmentIdentificationOptions(
  stageVariant: SidebarStageBackdropVariant | null,
): ReadonlyArray<readonly [EnvironmentIdentificationMode, string]> {
  if (stageVariant === "dev") {
    return [
      ["artwork", t("Dev artwork")],
      ["nightly-artwork", t("Nightly artwork")],
      ["pill", t("Version pill")],
      ["none", t("None")],
    ];
  }
  if (stageVariant === "nightly") {
    return [
      ["artwork", t("Nightly artwork")],
      ["dev-artwork", t("Dev artwork")],
      ["pill", t("Version pill")],
      ["none", t("None")],
    ];
  }
  return [
    ["artwork", t("None")],
    ["nightly-artwork", t("Nightly artwork")],
    ["dev-artwork", t("Dev artwork")],
  ];
}

const CHAT_WIDTH_LABELS: Record<ChatWidth, Message> = {
  comfortable: msg("Comfortable"),
  wide: msg("Wide"),
  full: msg("Full"),
};

const HTML_PREVIEW_WIDTH_LABELS: Record<HtmlPreviewWidth, Message> = {
  chat: msg("Match chat"),
  wide: CHAT_WIDTH_LABELS.wide,
  full: CHAT_WIDTH_LABELS.full,
};

const INTERFACE_DENSITY_LABELS: Record<InterfaceDensity, Message> = {
  comfortable: msg("Comfortable"),
  compact: msg("Compact spacing"),
};

const STATUS_COLORS_LABELS: Record<StatusColors, Message> = {
  calm: msg("Calm"),
  vivid: msg("Vivid"),
};

const MOTION_LEVEL_LABELS: Record<MotionLevel, Message> = {
  off: msg("Off"),
  calm: msg("Calm"),
  expressive: msg("Expressive"),
};
const isMotionLevel = (value: unknown): value is MotionLevel =>
  typeof value === "string" && Object.hasOwn(MOTION_LEVEL_LABELS, value);

const IDENTITY_RAIL_LABELS: Record<IdentityRail, Message> = {
  off: msg("Off"),
  project: msg("Project"),
  machine: msg("Machine"),
};
const isIdentityRail = (value: unknown): value is IdentityRail =>
  typeof value === "string" && Object.hasOwn(IDENTITY_RAIL_LABELS, value);

const EFFORT_DISPLAY_LABELS: Record<EffortDisplay, Message> = {
  label: msg("Word"),
  bars: msg("Bars"),
};

/** Why this device cannot follow its profile now, or null when it can. */
function deviceSettingsProfileProblem(
  status: ReturnType<typeof deviceSettingsProfileAvailability>["status"],
  machine: string,
): string | null {
  switch (status) {
    case "ready":
      return null;
    case "offline":
      return t("{machine} is not connected. Changes sync when it is back.", { machine });
    case "no-primary":
      return t("Open this from the desktop app or a server's own address to use this.");
    case "unsupported":
      return t("{machine} is on a version that cannot hold these settings. Update it.", {
        machine,
      });
    case "not-following":
      return t("Turn on Follow shared settings for {machine} under Connections first.", {
        machine,
      });
  }
}

function DeviceSettingsProfileRow() {
  const follows = useClientSettings((settings) => settings.followDeviceSettingsProfile);
  const primary = usePrimaryEnvironment();
  const { status } = deviceSettingsProfileAvailability(primary);
  const problem = deviceSettingsProfileProblem(status, primary?.label ?? "");
  const blocked = status === "no-primary" || status === "unsupported" || status === "not-following";
  return (
    <SettingsRow
      {...searchableSetting("device-settings-profile")}
      description={
        problem ??
        t(
          "Sync fonts, sidebar, confirmations, diffs and language with other devices using the shared profile. Turning this off affects only this device.",
        )
      }
      control={
        <Switch
          checked={follows}
          disabled={blocked && !follows}
          // A fresh start each time: turning it on takes the shared profile, and a device that was
          // off must not carry old changes back into it.
          onCheckedChange={(checked) => void setFollowDeviceSettingsProfile(Boolean(checked))}
          aria-label={t("Use the same appearance and layout on all my devices")}
        />
      }
    />
  );
}

export function AppearanceSettingsPanel() {
  const {
    appearanceMode,
    appearanceSchedule,
    refreshTheme,
    resolvedTheme,
    setAppearanceMode,
    setAppearanceSchedule,
    setTheme,
    setThemeHalf,
    theme,
    themeHalves,
  } = useTheme();
  const customThemes = useCustomThemes();
  const [isImportThemeOpen, setIsImportThemeOpen] = useState(false);
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const environmentStageLabel = useEnvironmentStageLabel();
  const environmentStageVariant = resolveSidebarStageBackdropVariant(environmentStageLabel);
  const environmentIdentificationOptionList =
    environmentIdentificationOptions(environmentStageVariant);
  const environmentIdentificationLabel =
    environmentIdentificationOptionList.find(
      ([value]) => value === settings.environmentIdentificationMode,
    )?.[1] ?? t(ENVIRONMENT_IDENTIFICATION_LABELS[settings.environmentIdentificationMode]);
  const effectiveEnvironmentIdentificationMode = useEnvironmentIdentificationMode();
  const themeHidesEnvironmentArtwork =
    effectiveEnvironmentIdentificationMode === "pill" &&
    resolveSidebarStageBackdropVariant(
      environmentStageLabel,
      settings.environmentIdentificationMode,
    ) !== null;
  const environmentIdentificationDescription = themeHidesEnvironmentArtwork
    ? environmentStageVariant
      ? t("Only built-in themes show artwork, so this theme shows the version pill.")
      : t("Only built-in themes show artwork.")
    : environmentStageVariant
      ? t("Choose how Dev and Nightly environments are identified.")
      : t("Show Dev or Nightly artwork in the sidebar header.");
  const glassOpacityRatio =
    (settings.glassOpacity - MIN_GLASS_OPACITY) / (MAX_GLASS_OPACITY - MIN_GLASS_OPACITY);
  const glassOpacitySliderStyle = {
    "--settings-slider-progress": `${glassOpacityRatio * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - glassOpacityRatio}rem`,
  } as CSSProperties;
  const appearanceContrastRatio =
    (settings.appearanceContrast - MIN_APPEARANCE_CONTRAST) /
    (MAX_APPEARANCE_CONTRAST - MIN_APPEARANCE_CONTRAST);
  const appearanceContrastSliderStyle = {
    "--settings-slider-progress": `${appearanceContrastRatio * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - appearanceContrastRatio}rem`,
  } as CSSProperties;
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");

  return (
    <SettingsPageContainer>
      <SettingsSection id="appearance" title={t("Colors & themes")} variant="plain" hideTitle>
        <div id={searchableSetting("theme").id}>
          <ThemeLibrary
            appearanceMode={appearanceMode}
            appearanceSchedule={appearanceSchedule}
            setAppearanceSchedule={setAppearanceSchedule}
            customThemes={customThemes}
            initialAppearance={resolvedTheme}
            refreshTheme={refreshTheme}
            isImportOpen={isImportThemeOpen}
            setAppearanceMode={setAppearanceMode}
            setTheme={setTheme}
            setThemeHalf={setThemeHalf}
            theme={theme}
            themeHalves={themeHalves}
            onImportOpenChange={setIsImportThemeOpen}
          />
        </div>
      </SettingsSection>

      <SettingsSection id="appearance-interface" title={t("Interface")}>
        <DeviceSettingsProfileRow />
        <CalmPresetRow />
        <SettingsRow
          {...searchableSetting("setting-appearance-contrast")}
          description={t("Adjust the contrast of colors and borders across the interface.")}
          resetAction={
            settings.appearanceContrast !== DEFAULT_UNIFIED_SETTINGS.appearanceContrast ? (
              <SettingResetButton
                label={t("contrast")}
                onClick={() =>
                  updateSettings({
                    appearanceContrast: DEFAULT_UNIFIED_SETTINGS.appearanceContrast,
                  })
                }
              />
            ) : null
          }
          control={
            <div className="flex w-full items-center gap-3 sm:w-52">
              <output
                className="min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
                htmlFor="appearance-contrast"
              >
                {settings.appearanceContrast}%
              </output>
              <input
                aria-label={t("Contrast")}
                className="settings-slider min-w-0 flex-1"
                id="appearance-contrast"
                max={MAX_APPEARANCE_CONTRAST}
                min={MIN_APPEARANCE_CONTRAST}
                onChange={(event) => {
                  const appearanceContrast = Number(event.currentTarget.value);
                  if (
                    Number.isInteger(appearanceContrast) &&
                    appearanceContrast >= MIN_APPEARANCE_CONTRAST &&
                    appearanceContrast <= MAX_APPEARANCE_CONTRAST
                  ) {
                    updateSettings({ appearanceContrast });
                  }
                }}
                step={5}
                style={appearanceContrastSliderStyle}
                type="range"
                value={settings.appearanceContrast}
              />
            </div>
          }
        />

        <SettingsRow
          {...searchableSetting("setting-glass-opacity")}
          description={t("Higher values make menus, dialogs, and the composer more solid.")}
          resetAction={
            settings.glassOpacity !== DEFAULT_UNIFIED_SETTINGS.glassOpacity ? (
              <SettingResetButton
                label={t("glass opacity")}
                onClick={() =>
                  updateSettings({ glassOpacity: DEFAULT_UNIFIED_SETTINGS.glassOpacity })
                }
              />
            ) : null
          }
          control={
            <div className="flex w-full items-center gap-3 sm:w-52">
              <output
                className="min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
                htmlFor="glass-opacity"
              >
                {settings.glassOpacity}%
              </output>
              <input
                aria-label={t("Glass opacity")}
                className="settings-slider min-w-0 flex-1"
                id="glass-opacity"
                max={MAX_GLASS_OPACITY}
                min={MIN_GLASS_OPACITY}
                onChange={(event) => {
                  const glassOpacity = Number(event.currentTarget.value);
                  if (
                    Number.isInteger(glassOpacity) &&
                    glassOpacity >= MIN_GLASS_OPACITY &&
                    glassOpacity <= MAX_GLASS_OPACITY
                  ) {
                    updateSettings({ glassOpacity });
                  }
                }}
                step={5}
                style={glassOpacitySliderStyle}
                type="range"
                value={settings.glassOpacity}
              />
            </div>
          }
        />

        <SettingsRow
          {...searchableSetting("chat-width")}
          description={t("Set how wide messages and the composer can grow on large screens.")}
          resetAction={
            settings.chatWidth !== DEFAULT_UNIFIED_SETTINGS.chatWidth ? (
              <SettingResetButton
                label={t("chat width")}
                onClick={() => updateSettings({ chatWidth: DEFAULT_UNIFIED_SETTINGS.chatWidth })}
              />
            ) : null
          }
          control={
            <div className="w-full sm:w-40">
              <Select
                value={settings.chatWidth}
                onValueChange={(value) => {
                  if (value === "comfortable" || value === "wide" || value === "full")
                    updateSettings({ chatWidth: value });
                }}
              >
                <SelectTrigger size="sm" className="w-full min-w-0" aria-label={t("Chat width")}>
                  <SelectValue>{t(CHAT_WIDTH_LABELS[settings.chatWidth])}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="comfortable">{t("Comfortable (default)")}</SelectItem>
                  <SelectItem value="wide">{t("Wide")}</SelectItem>
                  <SelectItem value="full">{t("Full")}</SelectItem>
                </SelectPopup>
              </Select>
            </div>
          }
        />
        <SettingsRow
          {...searchableSetting("html-preview-width")}
          description={t(
            "Let HTML previews in a chat grow wider than its messages, which stay centered.",
          )}
          resetAction={
            settings.htmlPreviewWidth !== DEFAULT_UNIFIED_SETTINGS.htmlPreviewWidth ? (
              <SettingResetButton
                label={t("HTML preview width")}
                onClick={() =>
                  updateSettings({ htmlPreviewWidth: DEFAULT_UNIFIED_SETTINGS.htmlPreviewWidth })
                }
              />
            ) : null
          }
          control={
            <div className="w-full sm:w-40">
              <Select
                value={settings.htmlPreviewWidth}
                onValueChange={(value) => {
                  if (value === "chat" || value === "wide" || value === "full")
                    updateSettings({ htmlPreviewWidth: value });
                }}
              >
                <SelectTrigger
                  size="sm"
                  className="w-full min-w-0"
                  aria-label={t("HTML preview width")}
                >
                  <SelectValue>
                    {t(HTML_PREVIEW_WIDTH_LABELS[settings.htmlPreviewWidth])}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="chat">{t("Match chat (default)")}</SelectItem>
                  <SelectItem value="wide">{t(HTML_PREVIEW_WIDTH_LABELS.wide)}</SelectItem>
                  <SelectItem value="full">{t(HTML_PREVIEW_WIDTH_LABELS.full)}</SelectItem>
                </SelectPopup>
              </Select>
            </div>
          }
        />
        <SettingsRow
          {...searchableSetting("interface-density")}
          description={t("Tighten spacing in the sidebar, the conversation, and settings.")}
          resetAction={
            settings.interfaceDensity !== DEFAULT_UNIFIED_SETTINGS.interfaceDensity ? (
              <SettingResetButton
                label={t("interface density")}
                onClick={() =>
                  updateSettings({ interfaceDensity: DEFAULT_UNIFIED_SETTINGS.interfaceDensity })
                }
              />
            ) : null
          }
          control={
            <div className="w-full sm:w-40">
              <Select
                value={settings.interfaceDensity}
                onValueChange={(value) => {
                  if (value === "comfortable" || value === "compact")
                    updateSettings({ interfaceDensity: value });
                }}
              >
                <SelectTrigger
                  size="sm"
                  className="w-full min-w-0"
                  aria-label={t("Interface density")}
                >
                  <SelectValue>
                    {t(INTERFACE_DENSITY_LABELS[settings.interfaceDensity])}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="comfortable">{t("Comfortable (default)")}</SelectItem>
                  <SelectItem value="compact">{t("Compact spacing")}</SelectItem>
                </SelectPopup>
              </Select>
            </div>
          }
        />
        <SettingsRow
          {...searchableSetting("status-colors")}
          description={t(
            "Calm shows healthy statuses in gray, keeps them still, and quiets borders; only what needs you has color. Vivid gives every status its own color.",
          )}
          resetAction={
            settings.statusColors !== DEFAULT_UNIFIED_SETTINGS.statusColors ? (
              <SettingResetButton
                label={t("status colors")}
                onClick={() =>
                  updateSettings({ statusColors: DEFAULT_UNIFIED_SETTINGS.statusColors })
                }
              />
            ) : null
          }
          control={
            <div className="w-full sm:w-40">
              <Select
                value={settings.statusColors}
                onValueChange={(value) => {
                  if (value === "calm" || value === "vivid")
                    updateSettings({ statusColors: value });
                }}
              >
                <SelectTrigger size="sm" className="w-full min-w-0" aria-label={t("Status colors")}>
                  <SelectValue>{t(STATUS_COLORS_LABELS[settings.statusColors])}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="calm">{t("Calm (default)")}</SelectItem>
                  <SelectItem value="vivid">{t("Vivid")}</SelectItem>
                </SelectPopup>
              </Select>
            </div>
          }
        />
        <SettingsRow
          {...searchableSetting("identity-rail")}
          description={t(
            "A thin colored line on sidebar rows and under the chat header that shows which project or machine a chat belongs to. The label or badge stays alongside it.",
          )}
          resetAction={
            settings.identityRail !== DEFAULT_UNIFIED_SETTINGS.identityRail ? (
              <SettingResetButton
                label={t("identity rail")}
                onClick={() =>
                  updateSettings({ identityRail: DEFAULT_UNIFIED_SETTINGS.identityRail })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.identityRail}
              onValueChange={(value) => {
                if (isIdentityRail(value)) updateSettings({ identityRail: value });
              }}
            >
              <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={t("Identity rail")}>
                <SelectValue>{t(IDENTITY_RAIL_LABELS[settings.identityRail])}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value="off">{t("Off")}</SelectItem>
                <SelectItem value="project">{t("Project (default)")}</SelectItem>
                <SelectItem value="machine">{t("Machine")}</SelectItem>
              </SelectPopup>
            </Select>
          }
        />
        <MachineRailColorRows />
        <SettingsRow
          {...searchableSetting("motion")}
          description={t(
            "Off keeps panels and indicators still. Calm animates panels briefly and loops indicators only in the chat in front of you. Expressive animates everything.",
          )}
          resetAction={
            settings.motionLevel !== DEFAULT_UNIFIED_SETTINGS.motionLevel ? (
              <SettingResetButton
                label={t("motion")}
                onClick={() =>
                  updateSettings({ motionLevel: DEFAULT_UNIFIED_SETTINGS.motionLevel })
                }
              />
            ) : null
          }
          control={
            <div className="grid w-full grid-cols-[5rem_minmax(0,1fr)] items-center gap-3 sm:w-auto sm:grid-cols-[7rem_10rem] sm:gap-4">
              <PanelAnimationsPreview
                durationMs={MOTION_LEVEL_PANEL_DURATION_MS[settings.motionLevel]}
              />
              <Select
                value={settings.motionLevel}
                onValueChange={(value) => {
                  if (isMotionLevel(value)) updateSettings({ motionLevel: value });
                }}
              >
                <SelectTrigger size="sm" className="w-full min-w-0" aria-label={t("Motion")}>
                  <SelectValue>{t(MOTION_LEVEL_LABELS[settings.motionLevel])}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="off">{t("Off")}</SelectItem>
                  <SelectItem value="calm">{t("Calm (default)")}</SelectItem>
                  <SelectItem value="expressive">{t("Expressive")}</SelectItem>
                </SelectPopup>
              </Select>
            </div>
          }
        />
        <SettingsRow
          {...searchableSetting("pause-continuous-indicators")}
          description={t(
            "Stop spinners, pulses, and shimmer from repeating. Always on while your system reduces motion.",
          )}
          resetAction={
            settings.pauseContinuousIndicators ? (
              <SettingResetButton
                label={t("pause continuous indicators")}
                onClick={() => updateSettings({ pauseContinuousIndicators: false })}
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.pauseContinuousIndicators || prefersReducedMotion}
              disabled={prefersReducedMotion}
              onCheckedChange={(checked) =>
                updateSettings({ pauseContinuousIndicators: Boolean(checked) })
              }
              aria-label={t("Pause continuous indicators")}
            />
          }
        />
        <SettingsRow
          {...searchableSetting("accent-color")}
          description={t(
            "Color buttons, selections, and focus rings. Theme keeps the theme's own.",
          )}
          resetAction={
            settings.accentColor !== DEFAULT_UNIFIED_SETTINGS.accentColor ? (
              <SettingResetButton
                label={t("accent color")}
                onClick={() =>
                  updateSettings({ accentColor: DEFAULT_UNIFIED_SETTINGS.accentColor })
                }
              />
            ) : null
          }
          control={
            <AccentColorPicker
              value={settings.accentColor}
              onValueChange={(accentColor) => updateSettings({ accentColor })}
            />
          }
        />
        <SettingsRow
          {...searchableSetting("effort-display")}
          description={t(
            "Show reasoning effort in the composer as its name, such as High, or as bars.",
          )}
          resetAction={
            settings.effortDisplay !== DEFAULT_UNIFIED_SETTINGS.effortDisplay ? (
              <SettingResetButton
                label={t("effort display")}
                onClick={() =>
                  updateSettings({ effortDisplay: DEFAULT_UNIFIED_SETTINGS.effortDisplay })
                }
              />
            ) : null
          }
          control={
            <div className="w-full sm:w-40">
              <Select
                value={settings.effortDisplay}
                onValueChange={(value) => {
                  if (value === "bars" || value === "label")
                    updateSettings({ effortDisplay: value });
                }}
              >
                <SelectTrigger
                  size="sm"
                  className="w-full min-w-0"
                  aria-label={t("Effort display")}
                >
                  <SelectValue>{t(EFFORT_DISPLAY_LABELS[settings.effortDisplay])}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="label">{t("Word (default)")}</SelectItem>
                  <SelectItem value="bars">{t("Bars")}</SelectItem>
                </SelectPopup>
              </Select>
            </div>
          }
        />
        <AdvancedSettings
          targetIds={[
            searchableSetting("environment-identification").id,
            // Environment identification's search result lands on this section.
            "appearance-interface",
          ]}
        >
          <SettingsRow
            {...searchableSetting("environment-identification")}
            description={environmentIdentificationDescription}
            resetAction={
              settings.environmentIdentificationMode !== DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE ? (
                <SettingResetButton
                  label={t("environment identification")}
                  onClick={() =>
                    updateSettings({
                      environmentIdentificationMode: DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE,
                    })
                  }
                />
              ) : null
            }
            control={
              <Select
                value={settings.environmentIdentificationMode}
                onValueChange={(value) => {
                  const option = environmentIdentificationOptionList.find(
                    ([optionValue]) => optionValue === value,
                  );
                  if (option) updateSettings({ environmentIdentificationMode: option[0] });
                }}
              >
                <SelectTrigger
                  size="sm"
                  className="w-full sm:w-40"
                  aria-label={t("Environment identification")}
                >
                  <SelectValue>{environmentIdentificationLabel}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {environmentIdentificationOptionList.map(([value, label]) => (
                    <SelectItem hideIndicator key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
        </AdvancedSettings>
      </SettingsSection>

      <TypographySection />
    </SettingsPageContainer>
  );
}
