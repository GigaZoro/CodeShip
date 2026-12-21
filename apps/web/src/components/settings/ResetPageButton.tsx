import { RotateCcwIcon } from "lucide-react";

import { t } from "~/i18n";
import { Button } from "../ui/button";
import { useSettingsRestore } from "./SettingsPanels";

/** Restores the settings its page shows to their defaults; idle while none has changed. */
export function ResetPageButton({ page, onRestored }: { page: string; onRestored: () => void }) {
  const { changedSettingLabels, restoreDefaults, section } = useSettingsRestore(page, onRestored);
  return (
    <Button
      aria-label={t("Reset page · {section}", { section: section ?? t("Settings") })}
      size="xs"
      variant="ghost"
      disabled={changedSettingLabels.length === 0}
      onClick={() => void restoreDefaults()}
    >
      <RotateCcwIcon className="mx-1 size-3.5" />
      <span className="max-sm:sr-only">{t("Reset page")}</span>
    </Button>
  );
}
