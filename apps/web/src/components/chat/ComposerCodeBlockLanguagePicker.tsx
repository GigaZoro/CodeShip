import { t } from "~/i18n";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useState } from "react";

import {
  CODE_BLOCK_LANGUAGES,
  codeLanguageEntry,
  codeLanguageLabel,
} from "~/composer-code-languages";
import { syntheticFileNameForLanguageId } from "~/pierre-icons";

import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { PierreEntryIcon } from "./PierreEntryIcon";

function LanguageIcon(props: { language: string; theme: "light" | "dark" }) {
  const fileName = props.language ? syntheticFileNameForLanguageId(props.language) : "file.txt";
  return (
    <PierreEntryIcon pathValue={fileName} kind="file" theme={props.theme} className="size-3.5" />
  );
}

export function ComposerCodeBlockLanguagePicker(props: {
  language: string;
  theme: "light" | "dark";
  disabled: boolean;
  onChange: (language: string) => void;
}) {
  const [query, setQuery] = useState("");
  const current = codeLanguageEntry(props.language)?.id ?? props.language;
  const languages = CODE_BLOCK_LANGUAGES.map((entry) => ({
    ...entry,
    label: codeLanguageLabel(entry.id),
  }));
  const items = languages.some((entry) => entry.id === current)
    ? languages
    : [{ id: current, label: current }, ...languages];
  const needle = query.trim().toLowerCase();
  const filteredItems = needle
    ? items.filter(
        (entry) =>
          codeLanguageLabel(entry.id).toLowerCase().includes(needle) ||
          entry.label.toLowerCase().includes(needle) ||
          entry.id.includes(needle),
      )
    : items;
  const selected = items.find((entry) => entry.id === current) ?? null;

  return (
    <span className="-ml-1.5 flex min-w-0">
      <Combobox
        items={items}
        filteredItems={filteredItems}
        autoHighlight
        itemToStringLabel={(entry) => codeLanguageLabel(entry.id)}
        isItemEqualToValue={(a, b) => a.id === b.id}
        value={selected}
        onOpenChange={(open) => {
          if (!open) setQuery("");
        }}
        onValueChange={(entry) => {
          if (entry && entry.id !== current) props.onChange(entry.id);
        }}
      >
        <ComboboxTrigger
          render={
            <Button
              type="button"
              variant="ghost-muted"
              size="xs"
              disabled={props.disabled}
              aria-label={t("Code language: {language}", {
                language: codeLanguageLabel(props.language, t),
              })}
            />
          }
        >
          <LanguageIcon language={current} theme={props.theme} />
          <span className="max-w-40 truncate">{codeLanguageLabel(props.language, t)}</span>
          <ChevronDownIcon className="opacity-60" />
        </ComboboxTrigger>
        <ComboboxPopup aria-label={t("Search languages")} align="start" className="w-56">
          <ComboboxSearchInput
            aria-label={t("Search languages")}
            placeholder={t("Search languages")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <ComboboxEmpty>{t("No matching languages.")}</ComboboxEmpty>
          <ComboboxList>
            {(entry: { id: string; label: string }) => (
              <ComboboxItem key={entry.id || "plain"} value={entry}>
                <LanguageIcon language={entry.id} theme={props.theme} />
                <span className="min-w-0 flex-1 truncate">{codeLanguageLabel(entry.id)}</span>
                {entry.id === current ? <CheckIcon className="ml-auto" /> : null}
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxPopup>
      </Combobox>
    </span>
  );
}
