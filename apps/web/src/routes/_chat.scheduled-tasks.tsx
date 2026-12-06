import { createFileRoute } from "@tanstack/react-router";
import { workspaceAreaProps } from "../lib/workspaceFocus";

import { ScheduledTasksSettings } from "../components/settings/ScheduledTasksSettings";
import { SettingsScopeProvider } from "../components/settings/SettingsScopeContext";
import { validateScheduledTasksSearch } from "../components/settings/scheduledTasksSettings.logic";
import { SidebarInset } from "../components/ui/sidebar";

import { t } from "~/i18n";
function ScheduledTasksRoute() {
  const { environmentId, taskId, view, ...scopeSearch } = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <SidebarInset
      {...workspaceAreaProps("scheduled-tasks", 1, t("Scheduled tasks"))}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <SettingsScopeProvider
        search={scopeSearch}
        viewFilter="project-and-machine"
        onChange={(next) => {
          // Replacing the whole search also closes the sheet a link opened.
          void navigate({
            to: "/scheduled-tasks",
            search: () => ({
              project: next.project,
              machine: next.machine,
              checkout: next.checkout,
            }),
            resetScroll: false,
          });
        }}
      >
        <ScheduledTasksSettings environmentId={environmentId} taskId={taskId} view={view} />
      </SettingsScopeProvider>
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/scheduled-tasks")({
  validateSearch: validateScheduledTasksSearch,
  component: ScheduledTasksRoute,
});
