import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { chatParentOpenStateAtom, setChatParentOpen } from "@t3tools/client-runtime/chat-nesting";
import type { SidebarGrouping } from "@t3tools/contracts/settings";
import { AsyncResult } from "effect/reactivity";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";

export function useThreadListV2ShelfPreferences() {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const loaded = AsyncResult.isSuccess(preferencesResult);
  const snoozedShelfExpanded =
    loaded && preferencesResult.value.threadListSnoozedShelfExpanded === true;
  const settledShelfExpanded =
    loaded && preferencesResult.value.threadListSettledShelfExpanded === true;
  const workingShelfEnabled = loaded && preferencesResult.value.workingShelfEnabled !== false;
  const nestChildChats = loaded && preferencesResult.value.nestChildChats !== false;
  const chatParentOpenState = useAtomValue(chatParentOpenStateAtom);
  const setChatParentOpenState = useAtomSet(chatParentOpenStateAtom);
  const chatNesting = nestChildChats ? { openState: chatParentOpenState } : null;
  const setNestedChildrenOpen = (threadKey: string, open: boolean) =>
    setChatParentOpenState((state) => setChatParentOpen(state, threadKey, open));
  const workingShelfExpanded =
    loaded && preferencesResult.value.threadListWorkingShelfExpanded === true;
  const grouping: SidebarGrouping = {
    project: loaded && preferencesResult.value.threadListGroupByProject === true,
    machine: loaded && preferencesResult.value.threadListGroupByMachine === true,
  };
  const workstreams = loaded && preferencesResult.value.threadListWorkstreams === true;
  const toggleWorkstreams = () => {
    if (loaded)
      void savePreferences({
        transform: (current) => ({ threadListWorkstreams: current.threadListWorkstreams !== true }),
      });
  };
  const folderExpanded = loaded ? preferencesResult.value.threadListFolderExpanded : undefined;

  // Transforms read optimistic state so same-frame presses toggle twice.
  const toggleSnoozedShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListSnoozedShelfExpanded: current.threadListSnoozedShelfExpanded !== true,
      }),
    });
  };
  const toggleSettledShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListSettledShelfExpanded: current.threadListSettledShelfExpanded !== true,
      }),
    });
  };
  const toggleWorkingShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListWorkingShelfExpanded: current.threadListWorkingShelfExpanded !== true,
      }),
    });
  };

  const setProjectGrouping = (value: boolean) => {
    if (!loaded) return;
    void savePreferences({ threadListGroupByProject: value, threadListWorkstreams: false });
  };
  const toggleMachineGrouping = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListGroupByMachine: current.threadListGroupByMachine !== true,
        threadListWorkstreams: false,
      }),
    });
  };
  // A folder's default depends on its kind, so the caller passes it.
  const toggleFolder = (key: string, expandedByDefault: boolean) => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListFolderExpanded: {
          ...current.threadListFolderExpanded,
          [key]: !(current.threadListFolderExpanded?.[key] ?? expandedByDefault),
        },
      }),
    });
  };

  return {
    loaded,
    workstreams,
    toggleWorkstreams,
    grouping,
    folderExpanded,
    setProjectGrouping,
    toggleMachineGrouping,
    toggleFolder,
    settledShelfExpanded,
    snoozedShelfExpanded,
    workingShelfEnabled,
    workingShelfExpanded,
    chatNesting,
    setNestedChildrenOpen,
    toggleSettledShelf,
    toggleSnoozedShelf,
    toggleWorkingShelf,
  } as const;
}
