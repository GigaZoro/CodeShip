import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { useSettingsProjectGroups } from "./useSettingsProjectGroups";

/**
 * The project a per-project settings result opens: the one the settings scope picked, else the
 * only active project. With several and none picked, the result opens the Projects page so the
 * person chooses.
 */
export function useSettingsSearchProjectKey(): string | null {
  const picked = useOptionalSettingsScope()?.search.project;
  const active = useSettingsProjectGroups().filter((group) => !group.archived);
  return picked ?? (active.length === 1 ? active[0]!.projectKey : null);
}
