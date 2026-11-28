import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { SidebarGrouping } from "@t3tools/contracts/settings";
import { AsyncResult } from "effect/reactivity";

import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";

export function useThreadListV2ShelfPreferences() {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomSet(updateMobilePreferencesAtom);
  const loaded = AsyncResult.isSuccess(preferencesResult);
  const snoozedShelfExpanded =
    loaded && preferencesResult.value.threadListSnoozedShelfExpanded === true;
  const settledShelfExpanded =
    loaded && preferencesResult.value.threadListSettledShelfExpanded === true;
  const workingShelfEnabled = loaded && preferencesResult.value.workingShelfEnabled !== false;
  const workingShelfExpanded =
    loaded && preferencesResult.value.threadListWorkingShelfExpanded === true;
  const grouping: SidebarGrouping = {
    project: loaded && preferencesResult.value.threadListGroupByProject === true,
    machine: loaded && preferencesResult.value.threadListGroupByMachine === true,
  };
  const folderExpanded = loaded ? preferencesResult.value.threadListFolderExpanded : undefined;
  const expandedThreadParents = loaded
    ? (preferencesResult.value.threadListExpandedParents ?? EMPTY_EXPANDED_THREAD_PARENTS)
    : EMPTY_EXPANDED_THREAD_PARENTS;

  // Transforms read optimistic state so same-frame presses toggle twice.
  const toggleSnoozedShelf = () => {
    if (!loaded) return;
    savePreferences({
      transform: (current) => ({
        threadListSnoozedShelfExpanded: current.threadListSnoozedShelfExpanded !== true,
      }),
    });
  };
  const toggleSettledShelf = () => {
    if (!loaded) return;
    savePreferences({
      transform: (current) => ({
        threadListSettledShelfExpanded: current.threadListSettledShelfExpanded !== true,
      }),
    });
  };
  const toggleWorkingShelf = () => {
    if (!loaded) return;
    savePreferences({
      transform: (current) => ({
        threadListWorkingShelfExpanded: current.threadListWorkingShelfExpanded !== true,
      }),
    });
  };

  const setProjectGrouping = (value: boolean) => {
    if (!loaded) return;
    savePreferences({ threadListGroupByProject: value });
  };
  const toggleMachineGrouping = () => {
    if (!loaded) return;
    savePreferences({
      transform: (current) => ({
        threadListGroupByMachine: current.threadListGroupByMachine !== true,
      }),
    });
  };
  // A folder's default depends on its kind, so the caller passes it.
  const toggleFolder = (key: string, expandedByDefault: boolean) => {
    if (!loaded) return;
    savePreferences({
      transform: (current) => ({
        threadListFolderExpanded: {
          ...current.threadListFolderExpanded,
          [key]: !(current.threadListFolderExpanded?.[key] ?? expandedByDefault),
        },
      }),
    });
  };
  const toggleThreadParent = (key: string) => {
    if (!loaded) return;
    savePreferences({
      transform: (current) => {
        const previous = current.threadListExpandedParents ?? [];
        return {
          threadListExpandedParents: previous.includes(key)
            ? previous.filter((entry) => entry !== key)
            : [...previous, key],
        };
      },
    });
  };
  const expandThreadParents = (keys: ReadonlyArray<string>) => {
    if (!loaded || keys.length === 0) return;
    savePreferences({
      transform: (current) => {
        const previous = current.threadListExpandedParents ?? [];
        const missing = keys.filter((key) => !previous.includes(key));
        if (missing.length === 0) return {};
        return { threadListExpandedParents: [...previous, ...missing] };
      },
    });
  };

  return {
    loaded,
    grouping,
    folderExpanded,
    expandedThreadParents,
    setProjectGrouping,
    toggleMachineGrouping,
    toggleFolder,
    toggleThreadParent,
    expandThreadParents,
    settledShelfExpanded,
    snoozedShelfExpanded,
    workingShelfEnabled,
    workingShelfExpanded,
    toggleSettledShelf,
    toggleSnoozedShelf,
    toggleWorkingShelf,
  } as const;
}

const EMPTY_EXPANDED_THREAD_PARENTS: readonly string[] = [];
