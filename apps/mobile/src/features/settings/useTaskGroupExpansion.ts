import { useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";

/** The collapsed-groups preference stores this for the tasks without a group. */
export const NO_GROUP_PREFERENCE_KEY = "\u0000no-group";

// Auto-fold healthy groups only while they are healthy. Keep deliberate collapses separate.
export function useTaskGroupExpansion() {
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  const collapsed = AsyncResult.isSuccess(preferences)
    ? (preferences.value.collapsedScheduledTaskGroups ?? [])
    : [];
  return {
    isCollapsed: (key: string, normal: boolean) =>
      collapsed.includes(key) || (normal && !opened.has(key)),
    toggle: (key: string, normal: boolean) => {
      if (normal) {
        setOpened((current) => {
          const next = new Set(current);
          if (collapsed.includes(key) || !next.has(key)) next.add(key);
          else next.delete(key);
          return next;
        });
        if (!collapsed.includes(key)) return;
      }
      void save({
        transform: (current) => {
          const keys = current.collapsedScheduledTaskGroups ?? [];
          return {
            collapsedScheduledTaskGroups: keys.includes(key)
              ? keys.filter((candidate) => candidate !== key)
              : [...keys, key],
          };
        },
      });
    },
  };
}
