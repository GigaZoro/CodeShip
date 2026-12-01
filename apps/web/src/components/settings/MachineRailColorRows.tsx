import {
  MACHINE_ACCENT_COLORS,
  machineAccentOverrideColor,
} from "@t3tools/client-runtime/connection";

import { msg, t, type Message } from "~/i18n";
import { useMachineAccent } from "../../hooks/useMachineAccent";
import type { EnvironmentId } from "@t3tools/contracts";
import { useEnvironments } from "../../state/environments";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const AUTOMATIC = "automatic";

const ACCENT_LABELS: Record<(typeof MACHINE_ACCENT_COLORS)[number], Message> = {
  "#be185d": msg("Pink"),
  "#13831c": msg("Green"),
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

function MachineColorRow(props: {
  environmentId: EnvironmentId;
  label: string;
  overridden: boolean;
  onChange: (color: string | null) => void;
}) {
  const { environmentId, label, overridden, onChange } = props;
  const shown = useMachineAccent(environmentId, label);
  return (
    <SettingsRow
      title={label}
      resetAction={
        overridden ? (
          <SettingResetButton
            label={t("color of {machine}", { machine: label })}
            onClick={() => onChange(null)}
          />
        ) : null
      }
      control={
        <Select
          value={overridden ? shown.color : AUTOMATIC}
          onValueChange={(value) => {
            if (value === AUTOMATIC) return onChange(null);
            const color = machineAccentOverrideColor(value ?? undefined);
            if (color !== undefined) onChange(color);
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
}

/**
 * Machine colors recolour each machine's badge as well as its identity rail, so they show whatever
 * the rail setting is. The section reset also clears picks for machines that have been removed.
 */
export function MachineRailColorRows() {
  const { environments } = useEnvironments();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const overrides = settings.machineAccentOverrides;
  const setOverride = (environmentId: string, color: string | null) => {
    const rest = Object.fromEntries(
      Object.entries(overrides).filter(([key]) => key !== environmentId),
    );
    updateSettings({
      machineAccentOverrides: color === null ? rest : { ...rest, [environmentId]: color },
    });
  };

  return (
    <>
      <SettingsRow
        title={t("Machine colors")}
        description={t(
          "The color of each machine's badge and identity rail. Automatic picks one that no other machine uses.",
        )}
        resetAction={
          Object.keys(overrides).length > 0 ? (
            <SettingResetButton
              label={t("machine colors")}
              onClick={() => updateSettings({ machineAccentOverrides: {} })}
            />
          ) : null
        }
      />
      {environments.map(({ environmentId, label }) => (
        <MachineColorRow
          key={environmentId}
          environmentId={environmentId}
          label={label}
          overridden={machineAccentOverrideColor(overrides[environmentId]) !== undefined}
          onChange={(color) => setOverride(environmentId, color)}
        />
      ))}
    </>
  );
}
