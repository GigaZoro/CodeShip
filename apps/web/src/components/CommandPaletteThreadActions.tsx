import { threadDisplayTitle } from "@t3tools/client-runtime/state/side-chat-title";
import { t } from "~/i18n";
import type { ContextMenuItem, ScopedThreadRef } from "@t3tools/contracts";
import {
  CircleCheckIcon,
  ClockIcon,
  CopyIcon,
  GitBranchIcon,
  HashIcon,
  type LucideIcon,
  MailOpenIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  RefreshCwIcon,
  TimerIcon,
  Trash2Icon,
} from "lucide-react";

import { useThreadActionMenu } from "../hooks/useThreadActionMenu";
import { ADDON_ICON_CLASS, type CommandPaletteSubmenuItem } from "./CommandPalette.logic";
import { threadActionMenuCommand, type ThreadActionMenuId } from "./threadActionMenu.logic";

import {
  threadPreferenceCommand,
  threadPreferenceMenuItems,
} from "@t3tools/client-runtime/thread-preferences";
import { randomUUID } from "../lib/utils";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";

import { canSnooze, effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { chatParentRef } from "@t3tools/client-runtime/chat-origin";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import {
  AlarmClockIcon,
  AlarmClockOffIcon,
  ArchiveIcon,
  BellIcon,
  CheckCircle2Icon,
  CornerUpLeftIcon,
  FolderIcon,
  FolderMinusIcon,
  FolderPlusIcon,
  PaletteIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
} from "lucide-react";

import { useClientSettings } from "../hooks/useSettings";
import { useNowMinute } from "../hooks/useNowMinute";
import { useThreadActions } from "../hooks/useThreadActions";
import { readThreadFolderMenuState, useThreadFolderActions } from "../hooks/useThreadFolderActions";
import { archiveThreadWithConfirm } from "../lib/archiveThreadWithConfirm";
import { useThreadTitle } from "../state/entities";
import {
  setSidebarChatFamilyFocus,
  useHasChildChats,
  useSidebarChatFamilyFocus,
} from "./sidebar/sidebarChatFamilyFilter";
import { environmentServerConfigsAtom } from "../state/server";
import { buildThreadRouteParams } from "../threadRoutes";
import { useEnvironmentScope } from "../state/session";
import { requestCustomSnooze } from "./CustomSnoozeDialog";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "./CommandPalette.logic";
import { pickSnoozePreset, resolveSnoozePresets } from "./Sidebar.snooze";
import { requestThreadRename } from "./ThreadRenameDialog";
import { stackedThreadToast, toastManager } from "./ui/toast";

const SNOOZE_ROW_PREFIX = "action:thread-snooze:";

/** Whether the active thread's rows include snooze choices, so the snooze shortcut has a list to open. */
export function hasSnoozeRows(items: ReadonlyArray<CommandPaletteActionItem>): boolean {
  return items.some((item) => item.value.startsWith(SNOOZE_ROW_PREFIX));
}

function failureToast(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: error instanceof Error ? error.message : t("An error occurred."),
    }),
  );
}

export function useActiveThreadPaletteItems(
  thread: EnvironmentThreadShell | null | undefined,
): ReadonlyArray<CommandPaletteActionItem> {
  const {
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    confirmAndUnpinThread,
    archiveThread,
  } = useThreadActions();
  const folderActions = useThreadFolderActions();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const confirmThreadArchive = useClientSettings((settings) => settings.confirmThreadArchive);
  // The clock read in render would freeze in the compiler's cache, so presets follow the minute tick.
  const nowMinute = useNowMinute();
  const canOperate = useEnvironmentScope(
    thread?.environmentId ?? ("" as EnvironmentThreadShell["environmentId"]),
    AuthOrchestrationOperateScope,
  );
  // Subscribed, not read, so rows appear when the config loads after the palette opens.
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const canSetPreferences = useAtomValue(
    threadEnvironment.setPreferences.permissionAtom(thread?.environmentId ?? null),
  );
  const setPreferences = useAtomCommand(
    threadEnvironment.setPreferences,
    t("Failed to update thread preferences"),
  );
  const navigate = useNavigate();
  const parentRef = thread ? chatParentRef(thread) : null;
  const parentTitle = useThreadTitle(parentRef);
  const familyFiltered = useSidebarChatFamilyFocus() !== null;
  const hasChildChats = useHasChildChats(
    thread ? scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) : null,
  );
  if (!thread) return [];

  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  const config = serverConfigs.get(thread.environmentId);
  const now = new Date(`${nowMinute}:00.000Z`);
  const items: CommandPaletteActionItem[] = [];

  if (parentTitle !== null && parentRef !== null) {
    items.push({
      kind: "action",
      value: "action:thread-go-to-parent",
      searchTerms: ["parent", "origin", "launched", "forked", "from", "go", "thread"],
      title: t("Go to parent chat"),
      description: parentTitle,
      icon: <CornerUpLeftIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "thread.goToParent",
      run: async () => {
        await navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(parentRef),
        });
      },
    });
  }
  if (familyFiltered) {
    items.push({
      kind: "action",
      value: "action:thread-family-filter-clear",
      searchTerms: ["family", "children", "child", "chats", "filter", "show", "all", "clear"],
      title: t("Show all chats"),
      icon: <GitBranchIcon className={ITEM_ICON_CLASS} />,
      run: async () => setSidebarChatFamilyFocus(null),
    });
  } else if (parentRef !== null || hasChildChats) {
    items.push({
      kind: "action",
      value: "action:thread-family-filter",
      searchTerms: ["family", "children", "child", "chats", "filter", "fork", "launched", "tree"],
      title: t("Show only this chat's family"),
      icon: <GitBranchIcon className={ITEM_ICON_CLASS} />,
      run: async () => setSidebarChatFamilyFocus(threadKey),
    });
  }
  if (!canOperate) return items;

  if (canSetPreferences) {
    for (const group of threadPreferenceMenuItems(thread, config?.environment.capabilities)) {
      const notifications = group.id === "notifications";
      const Icon = notifications ? BellIcon : PaletteIcon;
      const shortcutCommand = notifications ? "thread.notifications" : "thread.color";
      const searchTerms = notifications
        ? ["thread", "notifications", "alerts", "mute", "follow"]
        : ["thread", "color", "colour", "marker"];
      for (const [index, choice] of group.children.entries()) {
        items.push({
          kind: "action",
          value: `action:thread-preference:${choice.id}`,
          title: notifications
            ? t("Notifications: {value}", { value: choice.label })
            : t("Color: {value}", { value: choice.label }),
          searchTerms: [...searchTerms, choice.id, choice.label],
          icon: <Icon className={ITEM_ICON_CLASS} />,
          ...(index === 0 ? { shortcutCommand } : {}),
          choiceOf: shortcutCommand,
          run: async () => {
            const command = threadPreferenceCommand(choice.id, thread.id, randomUUID);
            if (command)
              await setPreferences({ environmentId: thread.environmentId, input: command });
          },
        });
      }
    }
  }

  if (config) {
    const pinned = thread.pinnedAt != null;
    items.push({
      kind: "action",
      value: "action:thread-pin",
      searchTerms: ["pin", "unpin", "favorite", "keep", "thread"],
      title: pinned ? t("Unpin thread") : t("Pin thread"),
      icon: pinned ? (
        <PinOffIcon className={ITEM_ICON_CLASS} />
      ) : (
        <PinIcon className={ITEM_ICON_CLASS} />
      ),
      shortcutCommand: "thread.pin",
      run: async () => {
        failureToast(
          pinned ? t("Failed to unpin thread") : t("Failed to pin thread"),
          await (pinned ? confirmAndUnpinThread(threadRef) : pinThread(threadRef)),
        );
      },
    });

    const settled = thread.settledOverride === "settled";
    items.push({
      kind: "action",
      value: "action:thread-settle",
      searchTerms: ["settle", "unsettle", "done", "finish", "close", "thread"],
      title: settled ? t("Un-settle thread") : t("Settle thread"),
      icon: <CheckCircle2Icon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "thread.settle",
      run: async () => {
        failureToast(
          settled ? t("Failed to un-settle thread") : t("Failed to settle thread"),
          await (settled ? unsettleThread(threadRef) : settleThread(threadRef)),
        );
      },
    });

    if (effectiveSnoozed(thread, { now: now.toISOString() })) {
      items.push({
        kind: "action",
        value: "action:thread-unsnooze",
        searchTerms: ["snooze", "wake", "unsnooze", "thread"],
        title: t("Wake thread"),
        icon: <AlarmClockOffIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          failureToast(t("Failed to wake thread"), await unsnoozeThread(threadRef));
        },
      });
    } else if (canSnooze(thread, { now: now.toISOString() })) {
      const presets = resolveSnoozePresets(now, timestampFormat, thread.environmentId);
      const snoozeWith = async (snoozedUntil: string) =>
        failureToast(t("Failed to snooze thread"), await snoozeThread(threadRef, snoozedUntil));
      for (const [index, preset] of presets.entries()) {
        items.push({
          kind: "action",
          value: `${SNOOZE_ROW_PREFIX}${preset.id}`,
          searchTerms: ["snooze", "later", "remind", "hide", "thread", preset.label],
          title: t("Snooze: {when}", { when: preset.label }),
          description: preset.whenLabel,
          icon: <AlarmClockIcon className={ITEM_ICON_CLASS} />,
          // The shortcut lists the presets rather than picking one, so only the first row shows it.
          ...(index === 0 ? { shortcutCommand: "thread.snooze" as const } : {}),
          choiceOf: "thread.snooze",
          run: async () => {
            const picked = pickSnoozePreset(
              presets,
              preset.id,
              timestampFormat,
              thread.environmentId,
            );
            if (picked) await snoozeWith(picked.snoozedUntil);
          },
        });
      }
      items.push({
        kind: "action",
        value: `${SNOOZE_ROW_PREFIX}custom`,
        searchTerms: ["snooze", "later", "remind", "custom", "thread"],
        title: t("Snooze: Custom…"),
        icon: <AlarmClockIcon className={ITEM_ICON_CLASS} />,
        choiceOf: "thread.snooze",
        run: async () => {
          const choice = await requestCustomSnooze();
          if (choice) await snoozeWith(choice.snoozedUntil);
        },
      });
    }
  }

  const folderState = readThreadFolderMenuState([threadRef]);
  if (folderState !== null) {
    for (const entry of folderState.entries) {
      if (entry.key === folderState.currentKey) continue;
      items.push({
        kind: "action",
        value: `action:thread-folder:${entry.key}`,
        searchTerms: ["folder", "move", "file", "thread", entry.name],
        title: t("Move to folder: {name}", { name: entry.name }),
        icon: <FolderIcon className={ITEM_ICON_CLASS} />,
        run: () => folderActions.setFolder([threadRef], entry.name),
      });
    }
    items.push({
      kind: "action",
      value: "action:thread-folder-new",
      searchTerms: ["folder", "new", "create", "move", "thread"],
      title: t("Move to new folder…"),
      icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
      run: () => folderActions.createFolder([threadRef]),
    });
    if (folderState.inFolder) {
      items.push({
        kind: "action",
        value: "action:thread-folder-remove",
        searchTerms: ["folder", "remove", "unfile", "thread"],
        title: t("Remove from folder"),
        icon: <FolderMinusIcon className={ITEM_ICON_CLASS} />,
        run: () => folderActions.setFolder([threadRef], null),
      });
    }
  }

  items.push({
    kind: "action",
    value: "action:thread-rename",
    searchTerms: ["rename", "title", "name", "thread"],
    title: t("Rename thread"),
    icon: <PencilIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      requestThreadRename({ threadRef, title: thread.title });
    },
  });

  const running = !threadRuntimeCanArchive(thread.runtime);
  items.push({
    kind: "action",
    value: "action:thread-archive",
    searchTerms: ["archive", "hide", "remove", "thread"],
    title: t("Archive thread"),
    description: running ? t("Stop the agent first") : undefined,
    disabled: running,
    icon: <ArchiveIcon className={ITEM_ICON_CLASS} />,
    shortcutCommand: "thread.archive",
    run: () =>
      archiveThreadWithConfirm({
        threadRef,
        title: threadDisplayTitle(thread),
        confirm: confirmThreadArchive,
        archiveThread,
      }),
  });

  return items;
}

const ICONS: Record<string, LucideIcon> = {
  archive: ArchiveIcon,
  "circle-check": CircleCheckIcon,
  clock: ClockIcon,
  copy: CopyIcon,
  folder: FolderIcon,
  "folder-plus": FolderPlusIcon,
  "git-branch": GitBranchIcon,
  hash: HashIcon,
  "mail-open": MailOpenIcon,
  "message-square": MessageSquareIcon,
  "message-square-plus": MessageSquarePlusIcon,
  pin: PinIcon,
  "pin-off": PinOffIcon,
  "refresh-cw": RefreshCwIcon,
  timer: TimerIcon,
  trash: Trash2Icon,
};

// The palette has its own rows for these, and no inline title editor for rename.
const SKIPPED: ReadonlySet<ThreadActionMenuId> = new Set(["rename", "project-settings"]);

// Rows whose key, pressed in the palette, runs them. The palette's own rows show the other keys,
// and the snooze, notifications and color keys list choices instead.
const RUN_BY_KEY: ReadonlySet<ThreadActionMenuId> = new Set([
  "settle",
  "unsettle",
  "pin",
  "unpin",
  "regenerate-title",
]);

/** The open thread's menu actions (settle, pin, snooze, archive...) as palette rows. */
export function useCommandPaletteThreadActions(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly projectCwd: string | null;
}): Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> {
  const { readMenu } = useThreadActionMenu({ ...input, canShareWithGuest: false });
  const menu = readMenu();
  if (!menu) return [];

  const toPaletteItem = (
    item: ContextMenuItem<ThreadActionMenuId>,
  ): CommandPaletteActionItem | CommandPaletteSubmenuItem | null => {
    if (SKIPPED.has(item.id)) return null;
    const Icon = item.icon ? ICONS[item.icon] : undefined;
    const command = threadActionMenuCommand(item.id);
    const shared = {
      value: `thread-action:${item.id}`,
      searchTerms: [],
      title: item.label,
      icon: Icon ? <Icon className={ITEM_ICON_CLASS} /> : null,
      ...(item.detail ? { description: item.detail } : {}),
      ...(item.disabled ? { disabled: true } : {}),
      ...(command ? { choiceOf: command } : {}),
    };
    if (item.children) {
      // Palette search lists children directly, so they inherit the parent's disabled state.
      const children = item.children.flatMap(
        (child) => toPaletteItem(item.disabled ? { ...child, disabled: true } : child) ?? [],
      );
      if (children.length === 0) return null;
      return {
        ...shared,
        kind: "submenu",
        addonIcon: Icon ? <Icon className={ADDON_ICON_CLASS} /> : null,
        groups: [{ value: shared.value, label: item.label, items: children }],
      };
    }
    return {
      ...shared,
      kind: "action",
      ...(command && RUN_BY_KEY.has(item.id) ? { shortcutCommand: command } : {}),
      ...(item.checked !== undefined ? { checked: item.checked } : {}),
      run: () => menu.run(item.id),
    };
  };

  return menu.items.flatMap((item) => toPaletteItem(item) ?? []);
}
