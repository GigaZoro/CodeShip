import { useState } from "react";

import { ResetPageButton } from "../settings/ResetPageButton";
import { SettingsScopeProvider } from "../settings/SettingsScopeContext";
import { SettingsPageContainer } from "../settings/settingsLayout";
import { AgentConversationsSettings } from "../settings/AgentConversationsSettings";
import { NewProjectsSettingsSection } from "../settings/SettingsPanels";
import { PROJECT_DEFAULTS_RESTORE_PAGE } from "../settings/SettingsPanels.logic";
import type { SettingsScopeSearch } from "../settings/settingsScope";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";

import { t } from "~/i18n";

// Each row picks its own machine scope with its pill, so the sheet itself never narrows one.
const EVERY_MACHINE: SettingsScopeSearch = {};
const ignoreScopeChange = () => undefined;

/** Settings that apply to every project, opened in place so the Projects page stays behind it. */
export function ProjectDefaultsSheet(props: {
  readonly open: boolean;
  readonly onClose: () => void;
}) {
  // A reset rewrites the stored values; remounting the rows drops their half-typed drafts.
  const [restoreSignal, setRestoreSignal] = useState(0);
  return (
    <Sheet open={props.open} onOpenChange={(open) => !open && props.onClose()}>
      <SheetPopup className="max-w-2xl">
        <SettingsScopeProvider search={EVERY_MACHINE} onChange={ignoreScopeChange}>
          <SheetHeader>
            <div className="flex items-start justify-between gap-3 pe-10">
              <SheetTitle>{t("Project defaults")}</SheetTitle>
              <ResetPageButton
                page={PROJECT_DEFAULTS_RESTORE_PAGE}
                onRestored={() => setRestoreSignal((value) => value + 1)}
              />
            </div>
            <SheetDescription>
              {t("Where new projects start and which conversations are imported.")}
            </SheetDescription>
          </SheetHeader>
          <div className="flex min-h-0 flex-1 flex-col">
            <SettingsPageContainer key={restoreSignal}>
              <NewProjectsSettingsSection />
              <AgentConversationsSettings />
            </SettingsPageContainer>
          </div>
        </SettingsScopeProvider>
      </SheetPopup>
    </Sheet>
  );
}
