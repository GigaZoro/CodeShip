import type { EnvironmentSpeechStatus } from "@t3tools/contracts";
import { effectiveSpeechLanguage } from "@t3tools/shared/speech";
import { getFormattingLocale, t } from "~/i18n";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

const languageName = (code: string, locale: string) =>
  new Intl.DisplayNames(locale, { type: "language" }).of(code) ?? code;

export const languageLabel = (code: string) => languageName(code, getFormattingLocale() ?? "en");

export function compareLanguageLabels(
  left: string,
  right: string,
  locale = getFormattingLocale() ?? "en",
): number {
  return languageName(left, locale).localeCompare(languageName(right, locale), locale);
}

type ModelLanguages = Pick<
  Extract<EnvironmentSpeechStatus, { supported: true }>,
  "languages" | "supportsLanguageDetection"
>;

export function SpeechLanguageSelect({
  model,
  automaticLabel,
}: {
  readonly model: ModelLanguages | null;
  readonly automaticLabel?: string | undefined;
}) {
  const preference = useClientSettings((settings) => settings.speechLanguage);
  const languages = model?.languages ?? [];
  const resolved = model
    ? effectiveSpeechLanguage(
        { languages, supportsLanguageDetection: model.supportsLanguageDetection ?? false },
        preference,
      )
    : preference;
  const effectiveLabel =
    resolved === "auto" ? (automaticLabel ?? t("Auto-detect")) : languageLabel(resolved);
  const unavailable =
    preference !== "auto" && preference !== resolved
      ? t("{language} unavailable", { language: languageLabel(preference) })
      : null;
  const label = unavailable
    ? t("{language} ({status})", { language: effectiveLabel, status: unavailable })
    : preference === "auto" && resolved !== "auto"
      ? t("Auto ({language})", { language: effectiveLabel })
      : effectiveLabel;
  return (
    <Select
      value={preference}
      disabled={!model}
      onValueChange={(value) => {
        if (value) void updateClientSettings({ speechLanguage: value });
      }}
    >
      <SelectTrigger size="sm" aria-label={t("Transcription language")} className="max-w-64">
        <SelectValue>{label}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        <SelectItem value="auto">{t("Auto")}</SelectItem>
        {unavailable ? (
          <SelectItem value={preference} disabled>
            {unavailable}
          </SelectItem>
        ) : null}
        {languages
          .toSorted((left, right) => compareLanguageLabels(left, right))
          .map((code) => (
            <SelectItem key={code} value={code}>
              {languageLabel(code)}
            </SelectItem>
          ))}
      </SelectPopup>
    </Select>
  );
}
