import type {
  ContextMenuSource,
  EnvironmentId,
  EnvironmentMachineKind,
  TailscaleUnavailableReason,
} from "@t3tools/contracts";
import {
  localTailscaleHeadline,
  localTailscaleStatusLabel,
  machineAvailabilityLabel,
  type MachineAvailability,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadFolderEntry } from "@t3tools/client-runtime/thread-folders";
import { ChevronDownIcon, FolderIcon, FolderOpenIcon, SquarePenIcon } from "lucide-react";
import { memo, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import {
  resolveSidebarFolderDot,
  resolveThreadLastVisitedAt,
  sidebarMachineFolderKey,
} from "../Sidebar.logic";
import { MachineBadge, MachineLastSeen } from "../MachineBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

import { t } from "~/i18n";
export interface SidebarMachine {
  readonly environmentId: EnvironmentId;
  /** The machine's own name, which other lists file its work under; `label` may add an address. */
  readonly name: string;
  readonly label: string;
  readonly machineKind: EnvironmentMachineKind;
  readonly disconnected: boolean;
  readonly availability: MachineAvailability;
  /** False when the user switched the connection off; a retry does nothing until it is on. */
  readonly enabled: boolean;
  readonly lastSeenAt: number | null;
  /** Set when this machine only connects over Tailscale and local desktop Tailscale is unavailable. */
  readonly localTailscaleUnavailableReason?: TailscaleUnavailableReason | null;
}

/** Local Tailscale blocker active on an enabled disconnected machine, or null. */
export function sidebarMachineLocalTailscaleReason(
  machine: SidebarMachine,
): TailscaleUnavailableReason | null {
  return machine.enabled && machine.disconnected
    ? (machine.localTailscaleUnavailableReason ?? null)
    : null;
}

const FOLDER_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const FOLDER_DOT_LABEL = {
  attention: ", needs you",
  failed: ", failed",
  unread: ", done",
  working: ", working",
} as const;

/** The folder's sidebar tree row; its thread rows name it as their parent. */
export function sidebarFolderRowId(folderKey: string) {
  return `folder:${folderKey}`;
}

export function sidebarFolderMoreRowId(folderKey: string) {
  return `${sidebarFolderRowId(folderKey)}:more`;
}

export const SidebarProjectFolderHeader = memo(function SidebarProjectFolderHeader(props: {
  folderKey: string;
  group: SidebarProjectSnapshot;
  /** The group's project on the machine folder this folder sits in. */
  member: SidebarProjectGroupMember | null;
  collapsed: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  /** Set while this folder is being dragged to a new place. */
  dragging: boolean;
  /** Where a dragged sibling would land, in pixels below this folder's top. */
  dropLineOffset: number | null;
  onToggle: (folderKey: string, siblings: boolean) => void;
  onDragStart: (folderKey: string, event: PointerEvent) => void;
  onNewThread: (group: SidebarProjectSnapshot, member: SidebarProjectGroupMember | null) => void;
  onContextMenu: (
    group: SidebarProjectSnapshot,
    member: SidebarProjectGroupMember | null,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const { folderKey, group, member } = props;
  return (
    <SidebarFolderHeader
      rowId={sidebarFolderRowId(folderKey)}
      parentRowId={
        member ? sidebarFolderRowId(sidebarMachineFolderKey(member.environmentId)) : undefined
      }
      icon={<ProjectFavicon project={group} className="size-4 shrink-0" />}
      label={group.displayName}
      collapsed={props.collapsed}
      hiddenThreads={props.hiddenThreads}
      dragging={props.dragging}
      dropLineOffset={props.dropLineOffset}
      onToggle={(siblings) => props.onToggle(folderKey, siblings)}
      onDragStart={(event) => props.onDragStart(folderKey, event)}
      newThread={{
        label: t("New thread in {name}", { name: group.displayName }),
        onClick: () => props.onNewThread(group, member),
      }}
      onContextMenu={(position, source) => props.onContextMenu(group, member, position, source)}
    />
  );
});

export const SidebarMachineFolderHeader = memo(function SidebarMachineFolderHeader(props: {
  machine: SidebarMachine;
  collapsed: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  onToggle: (folderKey: string, siblings: boolean) => void;
  onNewThread: (machine: SidebarMachine) => void;
  onContextMenu: (
    machine: SidebarMachine,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const { machine } = props;
  const folderKey = sidebarMachineFolderKey(machine.environmentId);
  const localTailscaleReason = sidebarMachineLocalTailscaleReason(machine);
  const statusLabel =
    localTailscaleReason !== null
      ? localTailscaleStatusLabel(localTailscaleReason)
      : machineAvailabilityLabel(machine.availability);
  return (
    <SidebarFolderHeader
      rowId={sidebarFolderRowId(folderKey)}
      icon={<MachineBadge environmentId={machine.environmentId} label={machine.label} />}
      label={machine.label}
      status={
        machine.disconnected ? (
          // The last-seen time sits in the tooltip, so the state never squeezes out the name.
          <Tooltip>
            <TooltipTrigger
              render={<span className="shrink-0 text-xs text-sidebar-muted-foreground" />}
            >
              {statusLabel}
              {machine.lastSeenAt !== null ? (
                <span className="sr-only">
                  {", "}
                  <MachineLastSeen lastSeenAt={machine.lastSeenAt} />
                </span>
              ) : null}
            </TooltipTrigger>
            {localTailscaleReason !== null || machine.lastSeenAt !== null ? (
              <TooltipPopup>
                {localTailscaleReason !== null
                  ? localTailscaleHeadline(localTailscaleReason)
                  : null}
                {localTailscaleReason !== null && machine.lastSeenAt !== null ? " · " : null}
                {machine.lastSeenAt !== null ? (
                  <MachineLastSeen lastSeenAt={machine.lastSeenAt} />
                ) : null}
              </TooltipPopup>
            ) : null}
          </Tooltip>
        ) : null
      }
      collapsed={props.collapsed}
      hiddenThreads={props.hiddenThreads}
      onToggle={(siblings) => props.onToggle(folderKey, siblings)}
      onContextMenu={(position, source) => props.onContextMenu(machine, position, source)}
      // An offline machine cannot start a thread until it is back.
      newThread={
        machine.disconnected
          ? null
          : {
              label: t("New thread on {name}", { name: machine.label }),
              onClick: () => props.onNewThread(machine),
            }
      }
    />
  );
});

/** A folder the user filed chats in; it has no new-thread button, since a chat joins it by moving. */
export const SidebarUserFolderHeader = memo(function SidebarUserFolderHeader(props: {
  entry: ThreadFolderEntry;
  folderKey: string;
  collapsed: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  olderCount: number;
  onToggle: (folderKey: string, siblings: boolean) => void;
  onContextMenu: (
    entry: ThreadFolderEntry,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const { entry, folderKey } = props;
  const Icon = props.collapsed ? FolderIcon : FolderOpenIcon;
  return (
    <SidebarFolderHeader
      rowId={sidebarFolderRowId(folderKey)}
      icon={<Icon aria-hidden className="size-4 shrink-0 text-sidebar-muted-foreground" />}
      label={entry.name}
      collapsed={props.collapsed}
      hiddenThreads={props.hiddenThreads}
      olderCount={props.olderCount}
      onToggle={(siblings) => props.onToggle(folderKey, siblings)}
      onContextMenu={(position, source) => props.onContextMenu(entry, position, source)}
      newThread={null}
    />
  );
});

/** The muted row an open folder shows while it has no chats. */
export const SidebarUserFolderEmptyRow = memo(function SidebarUserFolderEmptyRow(props: {
  folderKey: string;
}) {
  return (
    <li
      role="none"
      className="list-none px-(--sidebar-row-content-inset) py-1.5 ps-9 text-xs text-sidebar-muted-foreground"
      data-sidebar-parent={sidebarFolderRowId(props.folderKey)}
    >
      {t("No chats")}
    </li>
  );
});

/**
 * A sidebar folder. It reads like a shelf header: a trailing count and chevron,
 * with the count and a status dot only while it is closed, so a closed folder
 * still says when a hidden thread needs you.
 */
function SidebarFolderHeader(props: {
  rowId: string;
  /** Set for a folder inside another, which indents under its parent's name. */
  parentRowId?: string | undefined;
  icon: ReactNode;
  label: string;
  status?: ReactNode;
  newThread: { readonly label: string; readonly onClick: () => void } | null;
  collapsed: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  /** Older threads the folder holds that are not loaded, counted with the hidden ones. */
  olderCount?: number;
  dragging?: boolean;
  dropLineOffset?: number | null;
  onToggle: (siblings: boolean) => void;
  onDragStart?: (event: PointerEvent) => void;
  onContextMenu?: (position: { x: number; y: number }, source: ContextMenuSource) => void;
}) {
  const { onContextMenu, onDragStart, newThread } = props;
  const { rowId, parentRowId, collapsed, hiddenThreads } = props;
  const closedCount = hiddenThreads.length + (props.olderCount ?? 0);
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const dot = collapsed
    ? resolveSidebarFolderDot(
        hiddenThreads.map((thread) => ({
          ...thread,
          lastVisitedAt: resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            localLastVisitedAtById[
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
            ],
          ),
        })),
      )
    : null;
  return (
    <li
      data-testid="sidebar-project-folder"
      className={cn(
        "group/project-folder relative list-none",
        parentRowId ? "mt-0.5" : "mt-2 first:mt-0",
        props.dragging && "opacity-50",
      )}
    >
      {props.dropLineOffset != null ? (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-x-1 z-10 h-0.5 -translate-y-1/2 rounded-full bg-primary"
          style={{ top: props.dropLineOffset }}
        />
      ) : null}
      <button
        type="button"
        data-sidebar-row={rowId}
        data-sidebar-parent={parentRowId}
        aria-expanded={!collapsed}
        onClick={(event) => props.onToggle(event.altKey)}
        onPointerDown={
          onDragStart
            ? (event) => {
                if (event.button === 0 && event.isPrimary) onDragStart(event.nativeEvent);
              }
            : undefined
        }
        onContextMenu={
          onContextMenu
            ? (event) => {
                event.preventDefault();
                onContextMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
              }
            : undefined
        }
        className={cn(
          "flex h-(--sidebar-folder-header-height) w-full cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          // Lines the icon up with the parent folder's name.
          parentRowId && "ps-9",
        )}
      >
        {props.icon}
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground/90">
          {props.label}
        </span>
        {props.status}
        {dot ? (
          <span className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[dot])}>
            <span className="sr-only">{FOLDER_DOT_LABEL[dot]}</span>
          </span>
        ) : null}
        {collapsed && closedCount > 0 ? (
          <span className="shrink-0 text-xs tabular-nums text-sidebar-muted-foreground group-hover/project-folder:invisible group-has-[[data-sidebar-action-for]:focus]/project-folder:invisible pointer-coarse:invisible">
            {closedCount}
          </span>
        ) : null}
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
            collapsed && "-rotate-90",
          )}
        />
      </button>
      {newThread ? (
        // Sits over the count, which hides on hover or focus, and left of the chevron.
        <span className="absolute inset-y-0 right-6 flex items-center opacity-0 focus-within:opacity-100 group-hover/project-folder:opacity-100 pointer-coarse:opacity-100">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  data-sidebar-action-for={rowId}
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={newThread.label}
                  onClick={newThread.onClick}
                />
              }
            >
              <SquarePenIcon aria-hidden />
            </TooltipTrigger>
            <TooltipPopup>{newThread.label}</TooltipPopup>
          </Tooltip>
        </span>
      ) : null}
    </li>
  );
}

/** What the row under an open folder does: list `count` more, fold, or retry a failed read. */
export type SidebarFolderMoreState = "show" | "less" | "loading" | "retry";

/** The row under an open folder that lists the threads past its preview, or folds them again. */
export const SidebarFolderMoreRow = memo(function SidebarFolderMoreRow(props: {
  folderKey: string;
  /** Set when the folder sits in a machine folder, so the label lines up with nested titles. */
  nested: boolean;
  state: SidebarFolderMoreState;
  /** Null when a filter hides how many older threads match. */
  count: number | null;
  onToggle: (folderKey: string) => void;
}) {
  const { folderKey, state } = props;
  return (
    <li className="list-none">
      <button
        type="button"
        data-sidebar-row={
          state === "retry" ? `folder-retry:${folderKey}` : sidebarFolderMoreRowId(folderKey)
        }
        data-sidebar-parent={sidebarFolderRowId(folderKey)}
        disabled={state === "loading"}
        onClick={() => props.onToggle(folderKey)}
        className={cn(
          "flex h-(--sidebar-folder-header-height) w-full cursor-pointer items-center rounded-md pe-2.5 text-left text-xs text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default",
          props.nested ? "ps-15.5" : "ps-9",
        )}
      >
        {state === "loading"
          ? t("Loading")
          : state === "retry"
            ? t("Could not load older threads. Retry")
            : state === "less"
              ? t("Show less")
              : props.count === null
                ? t("Show more")
                : t("Show {count} more", { count: props.count })}
      </button>
    </li>
  );
});
