import { useAtomValue } from "@effect/atom-react";
import {
  MACHINE_ACCENT_COLORS,
  applyMachineAccentOverride,
  machineAccent,
} from "@t3tools/client-runtime/connection";

import { msg, t, type Message } from "~/i18n";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironments } from "../../state/environments";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const AUTOMATIC = "automatic";

const ACCENT_LABELS: Record<(typeof MACHINE_ACCENT_COLORS)[number], Message> = {
  "#be185d": msg("Pink"),
  "#13861d": msg("Green"),
  "#4d7c0f": msg("Lime"),
  "#047857": msg("Emerald"),
  "#0369a1": msg("Sky"),
  "#4338ca": msg("Indigo"),
  "#86198f": msg("Fuchsia"),
  "#475569": msg("Slate"),
};

function Swatch(props: { color: string }) {
  return (
    <span
      aria-hidden
      className="size-2.5 shrink-0 rounded-full"
      style={{ backgroundColor: props.color }}
    />
  );
}

/** One row per machine: pick the color of its badge and rail, or return it to the automatic one. */
export function MachineRailColorRows() {
  const { environments } = useEnvironments();
  const accents = useAtomValue(environmentPresentations.machineAccentsAtom);
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const clearOverride = (environmentId: string) => {
    const { [environmentId]: _removed, ...rest } = settings.machineAccentOverrides;
    updateSettings({ machineAccentOverrides: rest });
  };

  return environments.map(({ environmentId, label }) => {
    const override = settings.machineAccentOverrides[environmentId];
    const automatic = accents.get(environmentId) ?? machineAccent(environmentId, label);
    const shown = applyMachineAccentOverride(automatic, override);
    const overridden = MACHINE_ACCENT_COLORS.some((candidate) => candidate === override);
    return (
      <SettingsRow
        key={environmentId}
        title={label}
        resetAction={
          overridden ? (
            <SettingResetButton
              label={t("color of {machine}", { machine: label })}
              onClick={() => clearOverride(environmentId)}
            />
          ) : null
        }
        control={
          <Select
            value={overridden ? shown.color : AUTOMATIC}
            onValueChange={(value) => {
              if (value === AUTOMATIC) return clearOverride(environmentId);
              const color = MACHINE_ACCENT_COLORS.find((candidate) => candidate === value);
              if (color === undefined) return;
              updateSettings({
                machineAccentOverrides: {
                  ...settings.machineAccentOverrides,
                  [environmentId]: color,
                },
              });
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-40"
              aria-label={t("Color of {machine}", { machine: label })}
            >
              <SelectValue>
                <span className="inline-flex items-center gap-2">
                  <Swatch color={shown.color} />
                  {overridden ? t(ACCENT_LABELS[shown.color]) : t("Automatic")}
                </span>
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value={AUTOMATIC}>{t("Automatic")}</SelectItem>
              {MACHINE_ACCENT_COLORS.map((color) => (
                <SelectItem key={color} value={color}>
                  <span className="inline-flex items-center gap-2">
                    <Swatch color={color} />
                    {t(ACCENT_LABELS[color])}
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    );
  });
}
