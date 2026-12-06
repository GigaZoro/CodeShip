import { RotateCcwIcon } from "lucide-react";

import { t } from "~/i18n";
import { Button } from "../ui/button";
import { useSettingsRestore } from "./SettingsPanels";

/** Restores the settings its page shows to their defaults; idle while none has changed. */
export function ResetPageButton({ page, onRestored }: { page: string; onRestored: () => void }) {
  const { changedSettingLabels, restoreDefaults } = useSettingsRestore(page, onRestored);
  return (
    <Button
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
