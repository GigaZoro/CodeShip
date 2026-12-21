import { Platform } from "react-native";

import { Menu } from "../../../../components/ui/Menu";
import type { MobileFontId, MobileMonoFontId } from "../../../../lib/fontFamilies";
import { t } from "../../../../lib/i18n";
import {
  BASE_FONT_SIZE_STEP,
  MAX_BASE_FONT_SIZE,
  MIN_BASE_FONT_SIZE,
} from "../../../../lib/appearancePreferences";
import { SettingsRow } from "../../components/SettingsRow";
import { SettingsSection } from "../../components/SettingsSection";
import { useAppearancePreferences } from "../AppearancePreferencesProvider";
import {
  AppearancePreviewSeparator,
  TextAppearancePreview,
} from "../components/AppearancePreviews";
import { FontSizeSliderRow } from "../components/FontSizeSliderRow";
import { SettingsSwitchRow } from "../../components/SettingsSwitchRow";

interface FontChoice<Id extends string> {
  readonly id: Id;
  /** Shown as given: a translated label or a typeface name. */
  readonly label: string;
  readonly detail?: string;
}

const fontChoices = (): ReadonlyArray<FontChoice<MobileFontId>> => [
  {
    id: "system",
    label: t("System"),
    // oxlint-disable-next-line t3code/no-untranslated-text, t3code/no-untranslated-copy -- typeface names are not translated
    detail: Platform.OS === "ios" ? "SF Pro" : "Roboto",
  },
  // oxlint-disable-next-line t3code/no-untranslated-text, t3code/no-untranslated-copy -- typeface names are not translated
  { id: "dm-sans", label: "DM Sans" },
];

const monoFontChoices = (): ReadonlyArray<FontChoice<MobileMonoFontId>> => [
  {
    id: "system",
    label: t("System"),
    // oxlint-disable-next-line t3code/no-untranslated-text -- typeface names are not translated
    detail: Platform.OS === "ios" ? "SF Mono" : undefined,
  },
  {
    id: "meslo",
    // oxlint-disable-next-line t3code/no-untranslated-text, t3code/no-untranslated-copy -- typeface names are not translated
    label: "MesloLGS NF",
    detail: t("Includes Nerd Font symbols"),
  },
];

function FontMenuRow<Id extends string>(props: {
  readonly disabled: boolean;
  readonly icon: "textformat" | "chevron.left.forwardslash.chevron.right";
  readonly label: string;
  readonly choices: ReadonlyArray<FontChoice<Id>>;
  readonly selected: Id;
  readonly onSelect: (id: Id) => void;
}) {
  const selected = props.choices.find((choice) => choice.id === props.selected);
  return (
    <Menu
      title={props.label}
      actions={props.choices.map((choice) => ({
        id: choice.id,
        title: choice.label,
        subtitle: choice.detail,
        state: choice.id === props.selected ? ("on" as const) : ("off" as const),
      }))}
      onPressAction={({ nativeEvent }) => {
        const choice = props.choices.find((item) => item.id === nativeEvent.event);
        if (choice) props.onSelect(choice.id);
      }}
    >
      <SettingsRow
        disabled={props.disabled}
        icon={props.icon}
        label={props.label}
        valuePosition="trailing"
        value={selected?.label}
      />
    </Menu>
  );
}

export function TextAppearanceSection() {
  const {
    isReady,
    appearance,
    setBaseFontSize,
    fontId,
    setFontId,
    monoFontId,
    setMonoFontId,
    mathRenderingEnabled,
    setMathRenderingEnabled,
  } = useAppearancePreferences();

  return (
    <SettingsSection title={t("Text")}>
      <TextAppearancePreview fontSize={appearance.baseFontSize} />
      <AppearancePreviewSeparator />
      <FontSizeSliderRow
        disabled={!isReady}
        icon="textformat.size"
        label={t("Text size")}
        max={MAX_BASE_FONT_SIZE}
        min={MIN_BASE_FONT_SIZE}
        onChange={setBaseFontSize}
        step={BASE_FONT_SIZE_STEP}
        value={appearance.baseFontSize}
        valueLabel={t("{size} pt", { size: appearance.baseFontSize })}
      />
      <FontMenuRow
        disabled={!isReady}
        icon="textformat"
        label={t("Font")}
        choices={fontChoices()}
        selected={fontId}
        onSelect={setFontId}
      />
      <FontMenuRow
        disabled={!isReady}
        icon="chevron.left.forwardslash.chevron.right"
        label={t("Monospace font")}
        choices={monoFontChoices()}
        selected={monoFontId}
        onSelect={setMonoFontId}
      />
      <SettingsSwitchRow
        disabled={!isReady}
        icon="plusminus"
        label={t("Render math")}
        value={mathRenderingEnabled}
        onValueChange={setMathRenderingEnabled}
      />
    </SettingsSection>
  );
}
