import { useAtomValue } from "@effect/atom-react";

import { t } from "~/i18n";
import { isElectron } from "../env";
import { environmentThreadShells } from "../state/threads";
import { isAllAgentsClear } from "./allClear";
import { BrandedEmptyIllustration, BrandedEmptyScreen } from "./BrandedEmptyIllustration";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { SidebarInset } from "./ui/sidebar";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

export function NoActiveThreadState() {
  const threads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const allClear = isAllAgentsClear(threads);

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border">
          {isElectron ? (
            <span className="text-xs text-muted-foreground/50">{t("No active thread")}</span>
          ) : (
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-foreground md:text-muted-foreground/60">
                {t("No active thread")}
              </span>
            </div>
          )}
        </WorkspacePageHeader>

        <Empty className="flex-1">
          <BrandedEmptyScreen
            key={allClear ? "all-clear" : "idle"}
            className="w-full max-w-lg px-8 py-12"
          >
            <EmptyHeader className="max-w-none">
              <BrandedEmptyIllustration
                kind={allClear ? "all-clear" : "new-chat"}
                className="mb-4"
              />
              <EmptyTitle>{allClear ? t("All clear") : t("Pick a thread to continue")}</EmptyTitle>
              <EmptyDescription>
                {allClear
                  ? t("Every agent has finished.")
                  : t("Select an existing thread or create a new one to get started.")}
              </EmptyDescription>
            </EmptyHeader>
          </BrandedEmptyScreen>
        </Empty>
      </div>
    </SidebarInset>
  );
}
