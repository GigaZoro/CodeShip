import { t } from "~/i18n";
import { CircleAlertIcon, CircleCheckIcon } from "lucide-react";
import { useRef } from "react";
import { flushSync } from "react-dom";

import {
  type DiffToolContrastFailure,
  fixAllThemeContrast,
  fixThemeContrastPair,
  themeContrastFailures,
} from "../../themeContrast";
import type { ThemeColors } from "../../themePalette";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { getThemeContrastRoleLabel, getThemeRoleLabel } from "./ThemeColorPicker";

const formatRatio = (ratio: number) => `${(Math.floor(ratio * 100) / 100).toFixed(2)}:1`;

export function ThemeContrastChecks({
  colors,
  onFix,
  onUndo,
  greyscale,
  onGreyscaleChange,
  diffToolFailures,
}: {
  colors: ThemeColors;
  onFix: (colors: ThemeColors) => void;
  onUndo: (() => void) | null;
  greyscale: boolean;
  onGreyscaleChange: (greyscale: boolean) => void;
  diffToolFailures: ReadonlyArray<DiffToolContrastFailure>;
}) {
  const sectionRef = useRef<HTMLElement>(null);
  const failures = themeContrastFailures(colors);

  // The pressed button unmounts once its pair passes, so keep keyboard focus in the section.
  const runAndKeepFocus = (action: () => void) => {
    flushSync(action);
    const section = sectionRef.current;
    const next =
      section?.querySelector<HTMLElement>("[data-contrast-action]") ??
      section?.querySelector<HTMLElement>("h3");
    next?.focus();
  };

  return (
    <section aria-labelledby="theme-contrast-heading" className="space-y-2" ref={sectionRef}>
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-medium outline-none" id="theme-contrast-heading" tabIndex={-1}>
          {t("Contrast")}
        </h3>
        <label className="flex shrink-0 cursor-pointer items-center gap-2 text-sm">
          <span>{t("Greyscale preview")}</span>
          <Switch
            checked={greyscale}
            onCheckedChange={(checked) => onGreyscaleChange(Boolean(checked))}
          />
        </label>
      </div>
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
        {failures.length === 0 && diffToolFailures.length === 0 ? (
          <>
            <CircleCheckIcon aria-hidden className="size-3.5 shrink-0" />
            {t("All text and controls meet WCAG AA.")}
          </>
        ) : (
          <>
            <CircleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
            {t("Some text or controls fall below WCAG AA.")}
          </>
        )}
      </p>
      {diffToolFailures.length > 0 ? (
        <ul className="space-y-1">
          {diffToolFailures.map((failure) => (
            <li
              className="text-xs"
              key={`${failure.foreground}:${failure.background}:${failure.base}`}
            >
              <span className="block truncate">
                {t("{foreground} on {background} ({base})", {
                  foreground: getThemeContrastRoleLabel(failure.foreground),
                  background: getThemeContrastRoleLabel(failure.background),
                  base: getThemeRoleLabel(failure.base),
                })}
              </span>
              <span className="text-muted-foreground">
                {t("{ratio}, needs {minimum}", {
                  ratio: formatRatio(failure.ratio),
                  minimum: formatRatio(failure.minimum),
                })}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {failures.length > 0 ? (
        <ul className="space-y-1">
          {failures.map((failure) => {
            const label = t("{foreground} on {background}", {
              foreground: getThemeRoleLabel(failure.foreground),
              background: getThemeRoleLabel(failure.background),
            });
            return (
              <li
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 text-xs"
                key={`${failure.foreground}:${failure.background}`}
              >
                <span className="min-w-0">
                  <span className="block truncate">{label}</span>
                  <span className="text-muted-foreground">
                    {t("{ratio}, needs {minimum}", {
                      ratio: formatRatio(failure.ratio),
                      minimum: formatRatio(failure.minimum),
                    })}
                  </span>
                </span>
                <Button
                  aria-label={t("Fix contrast of {pair}", { pair: label })}
                  data-contrast-action=""
                  onClick={() =>
                    runAndKeepFocus(() => onFix(fixThemeContrastPair(colors, failure)))
                  }
                  size="xs"
                  variant="outline"
                >
                  {t("Fix")}
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}
      <div className="flex gap-2">
        {failures.length > 1 ? (
          <Button
            data-contrast-action=""
            onClick={() => runAndKeepFocus(() => onFix(fixAllThemeContrast(colors)))}
            size="xs"
            variant="outline"
          >
            {t("Fix all")}
          </Button>
        ) : null}
        {onUndo ? (
          <Button
            data-contrast-action=""
            onClick={() => runAndKeepFocus(onUndo)}
            size="xs"
            variant="ghost"
          >
            {t("Undo contrast fix")}
          </Button>
        ) : null}
      </div>
    </section>
  );
}
