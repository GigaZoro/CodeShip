import { allScheduledTasksUp } from "@t3tools/client-runtime/scheduled-task-attention";
import {
  normalProcesses,
  TaskHealth,
  useNormalGroupExpansion,
} from "../settings/ScheduledTaskHealth";
import { useNowMinuteMs } from "../../hooks/useNowMinute";
import { resolveThreadStatus } from "@t3tools/client-runtime/state/thread-status";
import { closestCenter, DndContext, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  arrayMove,
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  groupScheduledTaskItems,
  pinnedTaskGroupFolderCopy,
  scheduledTaskGroupAction,
} from "@t3tools/client-runtime/scheduled-task-groups";
import {
  applyHeldPinOrder,
  collectPinnedTasks,
  formatLastRunAgo,
  formatNextRunCountdown,
  groupPinnedTasks,
  holdPinOrder,
  intervalWaitProgress,
  pinnedTaskGroupLead,
  pinnedTaskGroupNextCopy,
  pinnedTaskGroupPrimary,
  pinnedTaskGroupRowStatus,
  pinnedTaskKey,
  pinnedTaskRowStatus,
  pinnedTaskRunThreadId,
  pinnedTaskSkippedText,
  pinnedTaskStatusLabel,
  pinnedTaskStatusTone,
  pinnedTaskTimingText,
  planPinnedTaskGroupMove,
  resolvePinnedTaskStatus,
  resolveScheduledTaskPlacement,
  scheduledTaskPlacementOptions,
  sharedScheduledTaskPlacement,
  type HeldPinOrder,
  type PinnedTaskCopyState,
  type PinnedTaskGroup,
  type PinnedTaskRowStatus,
  type PinnedTaskStatus,
} from "@t3tools/client-runtime/scheduled-task-pins";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  ContextMenuItem,
  EnvironmentId,
  EnvironmentMachineKind,
  ScheduledTask,
  ScheduledTaskPlacement,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { AuthOrchestrationOperateScope, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import {
  CalendarClockIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleDashedIcon,
  FolderIcon,
  HistoryIcon,
  MessageCircleQuestionIcon,
  PauseIcon,
  PinOffIcon,
  ShieldAlertIcon,
  ShieldQuestionIcon,
  TimerIcon,
  TriangleAlertIcon,
  UserRoundIcon,
} from "lucide-react";
import {
  Fragment,
  memo,
  useId,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";

import { useNowSecond } from "../../hooks/useNowSecond";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useScheduledTaskFolderMenu } from "../../hooks/useScheduledTaskFolders";
import {
  supportsScheduledTaskPlacement,
  useSetScheduledTaskPlacement,
} from "../../hooks/useSetScheduledTaskPlacement";
import { readLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import { useQuietThreadShellList } from "../../state/entities";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useScheduledTaskGroupPause } from "../settings/ScheduledTaskGroups";
import { ScheduledTaskRunsDialog } from "../settings/ScheduledTaskRunsDialog";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import { resolveSidebarRowAccessibility, resolveWorkingStartedAt } from "../Sidebar.logic";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { MachineBadge } from "../MachineBadge";
import { ThreadHoverCard, ThreadHoverCardPopup } from "../ThreadHoverCard";
import { isThreadFolderMenuAction, type ThreadFolderMenuAction } from "../threadActionMenu.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WorkingDuration } from "./SidebarThreadRow";
import { threadRowToneClass } from "./threadRowStatus";

import { t } from "~/i18n";
const pinnedTasksAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make((get) =>
    collectPinnedTasks(
      JSON.parse(environmentIdsKey) as ReadonlyArray<EnvironmentId>,
      (environmentId) =>
        AsyncResult.getOrElse(
          get(serverEnvironment.scheduledTasksLive({ environmentId, input: {} })),
          () => null,
        )?.tasks ?? [],
    ),
  ).pipe(Atom.withLabel(`web:sidebar-pinned-tasks:${environmentIdsKey}`)),
);

const operatePermissionsAtom = environmentAtomList(
  "web-sidebar-pinned-task-operate",
  serverEnvironment.setScheduledTaskPlacement.permissionAtom,
);

const STATUS_ICON: Record<Exclude<PinnedTaskStatus, "idle">, typeof CircleDashedIcon> = {
  starting: CircleDashedIcon,
  working: CircleDashedIcon,
  approval: ShieldQuestionIcon,
  input: MessageCircleQuestionIcon,
  request: UserRoundIcon,
  failed: CircleAlertIcon,
  limited: CircleAlertIcon,
  blocked: ShieldAlertIcon,
  check: TriangleAlertIcon,
  paused: PauseIcon,
};

function pinnedTaskStatusDisplay(status: Exclude<PinnedTaskStatus, "idle">) {
  return { icon: STATUS_ICON[status], className: threadRowToneClass(pinnedTaskStatusTone(status)) };
}

type PinnedTaskMenuId =
  | "open-run"
  | "edit"
  | "run-now"
  | "run-on"
  | "run-all"
  | `run:${string}`
  | "pause"
  | "resume"
  | "run-history"
  | "move-up"
  | "move-down"
  | "show-in"
  | "folder"
  | ThreadFolderMenuAction
  | `place:${ScheduledTaskPlacement}`;

// Module constants keep dnd-kit's sensor and modifier inputs stable across renders.
const PINNED_TASK_POINTER_OPTIONS = { activationConstraint: { distance: 6 } };
const PINNED_TASK_DRAG_MODIFIERS = [restrictToVerticalAxis, restrictToFirstScrollableAncestor];
/** Badges a row shows before it folds the rest into "+N". */
const MAX_ROW_BADGES = 3;

const COLLAPSED_FOLDERS_KEY = "t3code:sidebar:scheduled-collapsed-folders";
const COLLAPSED_FOLDERS_SCHEMA = Schema.Array(Schema.String);
const NO_COLLAPSED_FOLDERS: ReadonlyArray<string> = [];

// Each ticks once a second on the shared clock, so only these spans re-render.
function NextRunCountdown(props: { nextRunAt: string }) {
  return (
    <span className="tabular-nums">{formatNextRunCountdown(props.nextRunAt, useNowSecond())}</span>
  );
}

function LastRunAgo(props: { lastRunAt: string }) {
  return <>{formatLastRunAgo(props.lastRunAt, useNowSecond())}</>;
}

function TimingText(props: { timing: NonNullable<PinnedTaskRowStatus["timing"]> }) {
  return <>{pinnedTaskTimingText(props.timing, useNowSecond(), "short")}</>;
}

function SkippedText(props: { skipped: NonNullable<PinnedTaskRowStatus["skipped"]> }) {
  return <>{pinnedTaskSkippedText(props.skipped, useNowSecond())}</>;
}

function PinnedTaskDetail(props: { icon: typeof CalendarClockIcon; children: ReactNode }) {
  const Icon = props.icon;
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Icon aria-hidden className="size-3 shrink-0 stroke-muted-foreground" />
      <div className="min-w-0 truncate text-foreground/75">{props.children}</div>
    </div>
  );
}

function IntervalWaitBar(props: { task: ScheduledTask }) {
  const progress = intervalWaitProgress(props.task, useNowSecond());
  if (progress === null) return null;
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute inset-x-(--sidebar-row-content-inset) bottom-1 h-0.5 overflow-hidden rounded-full bg-sidebar-foreground/10"
    >
      <span
        className="block h-full origin-left bg-info-foreground/60 calm:bg-calm-quiet/60"
        style={{ transform: `scaleX(${progress})` }}
      />
    </span>
  );
}

interface CopyRowState extends PinnedTaskCopyState {
  readonly runThread: EnvironmentThreadShell | null;
  readonly runThreadRef: ScopedThreadRef | null;
  readonly canOperate: boolean;
}

/** A row's run state, or its timing when nothing is running. */
function RunTiming(props: {
  rowStatus: PinnedTaskRowStatus;
  workingThread: EnvironmentThreadShell | null;
}) {
  const { rowStatus } = props;
  if (rowStatus.run !== null) {
    const display = pinnedTaskStatusDisplay(rowStatus.run.status);
    const StatusIcon = display.icon;
    return (
      <span className={cn("inline-flex items-center gap-1 text-xs font-medium", display.className)}>
        <StatusIcon aria-hidden className="size-3 shrink-0" />
        {rowStatus.run.text}
        {rowStatus.run.status === "working" && props.workingThread !== null ? (
          <span aria-hidden className="font-normal">
            <WorkingDuration
              environmentId={props.workingThread.environmentId}
              startedAt={resolveWorkingStartedAt(props.workingThread)}
            />
          </span>
        ) : null}
      </span>
    );
  }
  return rowStatus.timing !== null ? (
    <span className="text-xs">
      <TimingText timing={rowStatus.timing} />
    </span>
  ) : null;
}

function useRunNow() {
  const runNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "sidebar scheduled task run now",
  });
  return async (copies: ReadonlyArray<{ environmentId: EnvironmentId; task: ScheduledTask }>) => {
    const results = await Promise.all(
      copies
        .filter(({ environmentId }) =>
          readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
        )
        .map(({ environmentId, task }) => runNow({ environmentId, input: { id: task.id } })),
    );
    for (const result of results) {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: t("Could not run task"),
            description: String(squashAtomCommandFailure(result)),
            data: { source: "user-action" },
          }),
        );
      }
    }
  };
}

/** One machine's copy under an expanded row: its own state and the actions on that machine. */
function SidebarPinnedTaskCopyRow(props: {
  parentRowId: string;
  copy: CopyRowState;
  machineKind: EnvironmentMachineKind;
  routeThreadKey: string | null;
  onNavigateToThread: (threadRef: ScopedThreadRef) => void;
}) {
  const { copy } = props;
  const navigate = useNavigate();
  const runNow = useRunNow();
  const healthId = useId();
  const rowStatus = pinnedTaskRowStatus(copy.task, copy.status);
  const isActive =
    copy.runThreadRef !== null && scopedThreadKey(copy.runThreadRef) === props.routeThreadKey;
  const openSettings = () =>
    void navigate({
      to: "/scheduled-tasks",
      search: { environmentId: copy.environmentId, taskId: copy.task.id },
    });
  const openRun = () => {
    if (copy.runThread !== null && copy.runThreadRef !== null) {
      props.onNavigateToThread(copy.runThreadRef);
    } else openSettings();
  };
  const showMenu = async (position: { x: number; y: number }) => {
    const api = readLocalApi();
    if (!api) return;
    const items: ContextMenuItem<PinnedTaskMenuId>[] = [
      ...(copy.runThread !== null
        ? [{ id: "open-run" as const, label: t("Open last run"), icon: "message-square" }]
        : []),
      { id: "edit", label: t("Edit task"), icon: "pencil" },
      ...(copy.task.schedule.type === "webhook"
        ? []
        : [
            {
              id: "run-now" as const,
              label: t("Run now on {machine}", { machine: copy.machineLabel }),
              icon: "refresh-cw",
              disabled: !copy.canOperate || copy.status === "starting",
            },
          ]),
    ];
    const clicked = await settlePromise(() => api.contextMenu.show(items, position));
    if (clicked._tag === "Failure") return;
    if (clicked.value === "open-run") openRun();
    else if (clicked.value === "edit") openSettings();
    else if (clicked.value === "run-now") await runNow([copy]);
  };
  const label = [copy.machineLabel, pinnedTaskStatusLabel(rowStatus)].filter(Boolean).join(", ");
  return (
    <li className="list-none">
      <div
        role="treeitem"
        tabIndex={-1}
        data-sidebar-row={`task:${copy.environmentId}:${copy.task.id}`}
        data-sidebar-parent={props.parentRowId}
        aria-label={label}
        aria-describedby={healthId}
        aria-current={isActive ? "page" : undefined}
        data-testid="sidebar-pinned-task-copy-row"
        className={cn(
          "relative flex h-12 pb-4 w-full cursor-pointer items-center gap-2 overflow-hidden rounded-md ps-8 pe-(--sidebar-row-content-inset) text-left text-sidebar-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          isActive ? "bg-sidebar-row-active" : "hover:bg-sidebar-row-hover",
        )}
        onClick={openRun}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void showMenu({ x: event.clientX, y: event.clientY });
        }}
        onKeyDown={(event) => {
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault();
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            void showMenu({ x: rect.left, y: rect.bottom });
          } else if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            event.stopPropagation();
            openRun();
          }
        }}
      >
        <MachineBadge
          environmentId={copy.environmentId}
          label={copy.machineLabel}
          className="size-3.5 text-4xs"
        />
        <EnvironmentMachineIcon
          kind={props.machineKind}
          className="size-3 shrink-0 stroke-muted-foreground"
        />
        <span className="min-w-0 flex-1 truncate text-xs text-foreground/80">
          {copy.machineLabel}
        </span>
        <span className="shrink-0 text-secondary-label tabular-nums">
          <RunTiming rowStatus={rowStatus} workingThread={copy.runThread} />
        </span>
        <span className="absolute inset-x-2 bottom-0.5 ps-6">
          <TaskHealth
            id={healthId}
            tasks={[copy.task]}
            pausedLabelVisible={rowStatus.run?.status === "paused"}
          />
        </span>
      </div>
    </li>
  );
}

const SidebarPinnedTaskRow = memo(function SidebarPinnedTaskRow(props: {
  sortableId: string;
  parentRowId: string;
  group: PinnedTaskGroup;
  projectDisplayNameByKey: ReadonlyMap<string, string>;
  environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  showMachine: boolean;
  routeThreadKey: string | null;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onMove: (sortableId: string, offset: -1 | 1) => void;
  onNavigateToThread: (threadRef: ScopedThreadRef) => void;
}) {
  const { group, onNavigateToThread } = props;
  const navigate = useNavigate();
  const runRefs = group.copies.map(({ environmentId, task }) => {
    const runThreadId = pinnedTaskRunThreadId(task);
    return runThreadId === null ? null : scopeThreadRef(environmentId, ThreadId.make(runThreadId));
  });
  const runThreads = useQuietThreadShellList(runRefs);
  const permissions = useAtomValue(
    operatePermissionsAtom(environmentIdsKey(group.copies.map((copy) => copy.environmentId))),
  );
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const copies: CopyRowState[] = group.copies.map(({ environmentId, task }, index) => {
    const runThread = runThreads[index] ?? null;
    return {
      environmentId,
      task,
      runThread,
      runThreadRef: runRefs[index] ?? null,
      canOperate: permissions[index] === true,
      machineLabel: props.environmentLabelById.get(environmentId) ?? environmentId,
      status: resolvePinnedTaskStatus(
        task,
        runThread === null
          ? null
          : {
              status: resolveThreadStatus(runThread),
              runtimeStatus: runThread.runtime?.status ?? null,
            },
      ),
    };
  });
  const several = copies.length > 1;
  // The definition every machine settles on, and the copy whose run the row opens.
  const primary = pinnedTaskGroupPrimary(copies);
  const lead = pinnedTaskGroupLead(copies);
  const task = primary.task;
  const folderMenu = useScheduledTaskFolderMenu(primary.environmentId, task);
  const writable = copies.filter((copy) => copy.canOperate);
  const canReorder = writable.some((copy) => copy.task.pinOrderKey !== undefined);
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: props.sortableId,
    disabled: !canReorder,
  });
  const setPlacement = useSetScheduledTaskPlacement();
  const placeable = writable.filter((copy) => supportsScheduledTaskPlacement(copy.task));
  const canMove = copies.some((copy) => supportsScheduledTaskPlacement(copy.task));
  const currentPlacement = sharedScheduledTaskPlacement(copies.map((copy) => copy.task));
  const runNow = useRunNow();
  const setEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "sidebar scheduled task enabled",
  });
  const historyEnvironmentIds = copies
    .filter(
      ({ environmentId }) =>
        serverConfigs.get(environmentId)?.environment.capabilities.scheduledTaskRunHistory === true,
    )
    .map(({ environmentId }) => environmentId);
  const [runsOpen, setRunsOpen] = useState(false);
  const [open, setOpen] = useState(false);
  const healthId = useId();
  const rowStatus = pinnedTaskGroupRowStatus(copies);
  const isActive = copies.some(
    ({ runThreadRef }) =>
      runThreadRef !== null && scopedThreadKey(runThreadRef) === props.routeThreadKey,
  );
  const projectDisplayName =
    props.projectDisplayNameByKey.get(`${primary.environmentId}:${task.projectId}`) ?? null;
  const machineLabels = copies.map((copy) => copy.machineLabel);
  const accessibility = resolveSidebarRowAccessibility({
    title: task.title,
    statusLabel: pinnedTaskStatusLabel(rowStatus),
    projectDisplayName:
      [projectDisplayName, ...(props.showMachine ? machineLabels : [])]
        .filter(Boolean)
        .join(", ") || null,
    isActive,
  });
  const rowId = several ? `task-group:${group.key}` : `task:${primary.environmentId}:${task.id}`;

  const openSettings = () =>
    void navigate({
      to: "/scheduled-tasks",
      search: { environmentId: primary.environmentId, taskId: task.id },
    });
  const openRun = () => {
    if (lead.runThread !== null && lead.runThreadRef !== null) {
      onNavigateToThread(lead.runThreadRef);
    } else openSettings();
  };
  const runnable = writable.filter((copy) => copy.status !== "starting");
  const runOnEvery = (task.shared?.runOn ?? "every") === "every";
  const runNowItem = (): ContextMenuItem<PinnedTaskMenuId>[] => {
    // Webhook tasks run only when their URL receives a request.
    if (task.schedule.type === "webhook") return [];
    if (!several) {
      return [
        {
          id: "run-now",
          label: t("Run now"),
          icon: "refresh-cw",
          disabled: runnable.length === 0,
        },
      ];
    }
    return [
      {
        id: "run-on",
        label: t("Run now"),
        icon: "refresh-cw",
        disabled: runnable.length === 0,
        children: [
          ...copies.map((copy) => ({
            id: `run:${copy.environmentId}` as const,
            label: t("On {machine}", { machine: copy.machineLabel }),
            disabled: !copy.canOperate || copy.status === "starting",
          })),
          ...(runOnEvery && runnable.length > 1
            ? [
                {
                  id: "run-all" as const,
                  label: t("On all machines ({count})", { count: runnable.length }),
                  separatorBefore: true,
                },
              ]
            : []),
        ],
      },
    ];
  };
  const pauseAction = primary.task.enabled ? ("pause" as const) : ("resume" as const);
  const setPaused = async (paused: boolean) => {
    // A shared task's on/off syncs, so one change on the newest copy reaches every machine.
    if (!primary.canOperate) return;
    const result = await setEnabled({
      environmentId: primary.environmentId,
      input: { id: task.id, enabled: !paused },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: paused ? t("Could not pause task") : t("Could not resume task"),
          description: String(squashAtomCommandFailure(result)),
          data: { source: "user-action" },
        }),
      );
    }
  };
  const place = async (
    targets: ReadonlyArray<{
      environmentId: EnvironmentId;
      task: ScheduledTask;
      placement: ScheduledTaskPlacement;
    }>,
  ) =>
    Promise.all(
      targets.map(({ environmentId, task: target, placement }) =>
        setPlacement(environmentId, [target], placement),
      ),
    );
  const unpin = async () => {
    const before = placeable.map((copy) => ({
      environmentId: copy.environmentId,
      task: copy.task,
      placement: resolveScheduledTaskPlacement(copy.task),
    }));
    const done = await place(before.map((entry) => ({ ...entry, placement: "chat" as const })));
    const undone = before.filter((_, index) => done[index] === true);
    if (undone.length === 0) return;
    const toastId = toastManager.add({
      type: "info",
      data: { source: "user-action" },
      title:
        undone.length > 1
          ? t("Unpinned {title} on {count} machines", { title: task.title, count: undone.length })
          : t("Unpinned {title}", { title: task.title }),
      actionProps: {
        children: t("Undo"),
        onClick: () => {
          toastManager.close(toastId);
          void place(undone);
        },
      },
    });
  };
  const showMenu = async (position: { x: number; y: number }) => {
    const api = readLocalApi();
    if (!api) return;
    const folderItem = folderMenu?.menu();
    const items: ContextMenuItem<PinnedTaskMenuId>[] = [
      ...(lead.runThread !== null
        ? [{ id: "open-run" as const, label: t("Open last run"), icon: "message-square" }]
        : []),
      { id: "edit", label: t("Edit task"), icon: "pencil" },
      ...(folderItem?.children?.length ? [folderItem] : []),
      ...runNowItem(),
      {
        id: pauseAction,
        label:
          pauseAction === "pause"
            ? several
              ? t("Pause on all machines")
              : t("Pause")
            : several
              ? t("Resume on all machines")
              : t("Resume"),
        icon: pauseAction === "pause" ? "pause" : "play",
        disabled: !primary.canOperate,
      },
      ...(historyEnvironmentIds.length > 0
        ? [{ id: "run-history" as const, label: t("Run history"), icon: "history" }]
        : []),
      ...(canReorder
        ? [
            {
              id: "move-up" as const,
              label: t("Move up"),
              icon: "arrow-up",
              disabled: !props.canMoveUp,
              separatorBefore: true,
            },
            {
              id: "move-down" as const,
              label: t("Move down"),
              icon: "arrow-down",
              disabled: !props.canMoveDown,
            },
          ]
        : []),
      ...(canMove
        ? [
            {
              id: "show-in" as const,
              label: several ? t("Show on all machines in") : t("Show in"),
              icon: "pin",
              disabled: placeable.length === 0,
              separatorBefore: true,
              children: scheduledTaskPlacementOptions().map((option) => ({
                id: `place:${option.value}` as const,
                label: option.label,
                // Machines that disagree check nothing, so no choice reads as already applied.
                checked: option.value === currentPlacement,
              })),
            },
          ]
        : []),
    ];
    const clicked = await settlePromise(() => api.contextMenu.show(items, position));
    if (clicked._tag === "Failure" || clicked.value === null) return;
    const value = clicked.value;
    if (isThreadFolderMenuAction(value)) {
      await folderMenu?.choose(value);
      return;
    }
    switch (value) {
      case "open-run":
        openRun();
        return;
      case "edit":
        openSettings();
        return;
      case "run-history":
        setRunsOpen(true);
        return;
      case "run-now":
      case "run-all":
        await runNow(runnable);
        return;
      case "pause":
      case "resume":
        await setPaused(value === "pause");
        return;
      case "move-up":
        props.onMove(props.sortableId, -1);
        return;
      case "move-down":
        props.onMove(props.sortableId, 1);
        return;
    }
    if (value.startsWith("run:")) {
      const target = copies.find((copy) => `run:${copy.environmentId}` === value);
      if (target !== undefined) await runNow([target]);
      return;
    }
    const placement = scheduledTaskPlacementOptions().find(
      (option) => `place:${option.value}` === value,
    )?.value;
    if (placement !== undefined) {
      await place(placeable.map((copy) => ({ ...copy, placement })));
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if ((event.target as HTMLElement).closest("button")) return;
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      void showMenu({ x: rect.left, y: rect.bottom });
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openRun();
    }
  };
  const handleContextMenu = (event: ReactMouseEvent) => {
    event.preventDefault();
    void showMenu({ x: event.clientX, y: event.clientY });
  };
  const handleUnpin = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    void unpin();
  };
  const handleToggleOpen = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setOpen((value) => !value);
  };

  const shownBadges = copies.slice(0, MAX_ROW_BADGES);
  const hiddenBadges = copies.length - shownBadges.length;
  const unpinLabel = several
    ? t("Unpin {title} on every machine", { title: task.title })
    : t("Unpin {title} from sidebar", { title: task.title });
  const row = (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      {...listeners}
      className={cn(
        "list-none",
        props.parentRowId !== "shelf:scheduled" && "ms-4",
        isDragging && "relative z-20",
      )}
    >
      <Tooltip disabled={isDragging}>
        <TooltipTrigger
          render={
            <div
              role="treeitem"
              tabIndex={-1}
              data-sidebar-row={rowId}
              data-sidebar-parent={props.parentRowId}
              aria-label={accessibility.label}
              aria-describedby={healthId}
              aria-current={accessibility.current}
              aria-expanded={several ? open : undefined}
              data-testid="sidebar-pinned-task-row"
              className={cn(
                "group/sidebar-row relative flex h-13 pb-4 w-full cursor-pointer items-center gap-2.5 overflow-hidden rounded-md px-(--sidebar-row-content-inset) text-left text-sidebar-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                isActive ? "bg-sidebar-row-active" : "hover:bg-sidebar-row-hover",
                isDragging &&
                  "bg-sidebar bg-linear-to-b from-sidebar-row-active to-sidebar-row-active shadow-lg",
              )}
              onClick={openRun}
              onContextMenu={handleContextMenu}
              onKeyDown={handleKeyDown}
            />
          }
        >
          {several ? (
            <button
              type="button"
              tabIndex={-1}
              aria-hidden
              data-sidebar-expander
              onClick={handleToggleOpen}
              className="-ms-1 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
            >
              <ChevronRightIcon
                className={cn(
                  "size-3.5 transition-transform motion-reduce:transition-none",
                  open && "rotate-90",
                )}
              />
            </button>
          ) : (
            <CalendarClockIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground/90">
            {task.title}
          </span>
          {props.showMachine ? (
            <span className="flex shrink-0 items-center -space-x-1">
              {shownBadges.map((copy) => (
                <MachineBadge
                  key={copy.environmentId}
                  environmentId={copy.environmentId}
                  label={copy.machineLabel}
                  className="size-3.5 text-4xs ring-1 ring-sidebar"
                />
              ))}
              {hiddenBadges > 0 ? (
                <span aria-hidden className="ps-1.5 text-4xs text-muted-foreground tabular-nums">
                  +{hiddenBadges}
                </span>
              ) : null}
            </span>
          ) : null}
          <span className="relative flex h-6 min-w-6 shrink-0 items-center justify-end">
            <span
              className={cn(
                "inline-flex justify-end text-secondary-label tabular-nums transition-opacity motion-reduce:transition-none",
                canMove && "group-any-hover/sidebar-row:opacity-0",
              )}
            >
              <RunTiming rowStatus={rowStatus} workingThread={lead.runThread} />
            </span>
            {canMove ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-label={unpinLabel}
                      disabled={placeable.length === 0}
                      onClick={handleUnpin}
                      className="pointer-events-none absolute inset-y-0 right-0 inline-flex cursor-pointer items-center rounded-md bg-transparent px-1 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100 motion-reduce:transition-none"
                    >
                      <PinOffIcon className="size-3.5" />
                    </button>
                  }
                />
                <TooltipPopup side="top">
                  {several ? t("Unpin on every machine") : t("Unpin from sidebar")}
                </TooltipPopup>
              </Tooltip>
            ) : null}
          </span>
          <span className="absolute inset-x-(--sidebar-row-content-inset) bottom-0.5">
            <TaskHealth
              id={healthId}
              tasks={copies.map((copy) => copy.task)}
              pausedLabelVisible={rowStatus.run?.status === "paused"}
            />
          </span>
          {lead.status === "idle" || lead.status === "failed" ? (
            <IntervalWaitBar task={(pinnedTaskGroupNextCopy(copies) ?? lead).task} />
          ) : null}
        </TooltipTrigger>
        <ThreadHoverCardPopup side="right" align="start" sideOffset={4}>
          <ThreadHoverCard title={task.title}>
            <PinnedTaskDetail icon={CalendarClockIcon}>
              {scheduleLabel(task.schedule)}
            </PinnedTaskDetail>
            {rowStatus.timing?.kind === "next" ? (
              <PinnedTaskDetail icon={TimerIcon}>
                <NextRunCountdown nextRunAt={rowStatus.timing.at} />
              </PinnedTaskDetail>
            ) : null}
            {lead.task.lastRunAt !== null ? (
              <PinnedTaskDetail icon={HistoryIcon}>
                <LastRunAgo lastRunAt={lead.task.lastRunAt} />
              </PinnedTaskDetail>
            ) : null}
            {rowStatus.skipped !== null ? (
              <PinnedTaskDetail icon={HistoryIcon}>
                <SkippedText skipped={rowStatus.skipped} />
              </PinnedTaskDetail>
            ) : null}
            {projectDisplayName !== null ? (
              <PinnedTaskDetail icon={FolderIcon}>{projectDisplayName}</PinnedTaskDetail>
            ) : null}
            {props.showMachine ? (
              <PinnedTaskCopyDetails
                copies={copies}
                environmentMachineById={props.environmentMachineById}
              />
            ) : null}
          </ThreadHoverCard>
        </ThreadHoverCardPopup>
      </Tooltip>
      {several && open ? (
        <ul role="presentation" className="list-none">
          {copies.map((copy) => (
            <SidebarPinnedTaskCopyRow
              key={copy.environmentId}
              parentRowId={rowId}
              copy={copy}
              machineKind={props.environmentMachineById.get(copy.environmentId) ?? "server"}
              routeThreadKey={props.routeThreadKey}
              onNavigateToThread={onNavigateToThread}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
  if (!runsOpen) return row;
  return (
    <>
      {row}
      {/* Outside the row: React bubbles a portal's events to its parents, which drag and open runs. */}
      <ScheduledTaskRunsDialog
        environmentId={historyEnvironmentIds[0] ?? primary.environmentId}
        environmentIds={historyEnvironmentIds}
        task={task}
        onClose={() => setRunsOpen(false)}
      />
    </>
  );
});

/** Each machine's line in a row's hover card; a component, so it formats only once the card opens. */
function PinnedTaskCopyDetails(props: {
  copies: ReadonlyArray<CopyRowState>;
  environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
}) {
  return props.copies.map((copy) => (
    <div key={copy.environmentId} className="flex min-w-0 items-center gap-2">
      <EnvironmentMachineIcon
        kind={props.environmentMachineById.get(copy.environmentId) ?? "server"}
        className="size-3 shrink-0 stroke-muted-foreground"
      />
      <div className="min-w-0 truncate text-foreground/75">
        {props.copies.length > 1
          ? [copy.machineLabel, pinnedTaskStatusLabel(pinnedTaskRowStatus(copy.task, copy.status))]
              .filter(Boolean)
              .join(" · ")
          : copy.machineLabel}
      </div>
    </div>
  ));
}

/** A sidebar folder of pinned tasks: its rows' count, an all-paused hint, and its pause action. */
function SidebarPinnedTaskFolderHeader(props: {
  folderKey: string;
  normal: boolean;
  label: string;
  rowId: string;
  groups: ReadonlyArray<PinnedTaskGroup>;
  expanded: boolean;
  onToggle: () => void;
  pause: ReturnType<typeof useScheduledTaskGroupPause>;
}) {
  const targets = props.groups.map(pinnedTaskGroupFolderCopy);
  const action = scheduledTaskGroupAction(targets.map(({ task }) => task));
  const allPaused = props.groups.every((group) => group.copies.every(({ task }) => !task.enabled));
  const showMenu = async (position: { x: number; y: number }) => {
    const api = readLocalApi();
    if (!api || action === null) return;
    const writable = targets.filter(({ environmentId }) =>
      readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
    );
    const clicked = await settlePromise(() =>
      api.contextMenu.show(
        [
          {
            id: action,
            label: action === "pause" ? t("Pause group") : t("Resume group"),
            icon: action === "pause" ? "pause" : "play",
            disabled: writable.length === 0 || props.pause.busy,
          },
        ],
        position,
      ),
    );
    if (clicked._tag === "Failure" || clicked.value === null) return;
    await props.pause.run(props.label, writable, clicked.value === "pause");
  };
  return (
    <li className="ms-2 list-none">
      <CollapsibleSectionHeader
        role="treeitem"
        tabIndex={-1}
        data-sidebar-row={props.rowId}
        data-sidebar-parent="shelf:scheduled"
        expanded={props.expanded}
        onClick={props.onToggle}
        onContextMenu={(event) => {
          event.preventDefault();
          void showMenu({ x: event.clientX, y: event.clientY });
        }}
        onKeyDown={(event) => {
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault();
            const rect = event.currentTarget.getBoundingClientRect();
            void showMenu({ x: rect.left, y: rect.bottom });
          }
        }}
        accessory={
          <span className="flex items-center gap-1.5 whitespace-nowrap font-normal tabular-nums">
            {allPaused ? (
              <span className="inline-flex items-center gap-0.5">
                <PauseIcon aria-hidden className="size-3" />
                {t("Paused")}
              </span>
            ) : null}
            {props.normal ? normalProcesses(props.groups.length) : props.groups.length}
          </span>
        }
      >
        <span className="flex min-w-0 items-center gap-1">
          <FolderIcon aria-hidden className="size-3 shrink-0" />
          <span className="truncate">{props.label}</span>
        </span>
      </CollapsibleSectionHeader>
    </li>
  );
}

/** Pinned scheduled tasks above the thread list, one row per task however many machines hold it. */
export const SidebarPinnedTasksBlock = memo(function SidebarPinnedTasksBlock(props: {
  /** JSON array of environment ids, so the prop stays equal across renders. */
  environmentIdsKey: string;
  scopedProjectKeys: ReadonlySet<string> | null;
  projectDisplayNameByKey: ReadonlyMap<string, string>;
  environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  routeThreadKey: string | null;
  onNavigateToThread: (threadRef: ScopedThreadRef) => void;
}) {
  const [expanded, setExpanded] = useLocalStorage(
    "t3code:sidebar:scheduled-expanded",
    true,
    Schema.Boolean,
  );
  // Keys this client sent, shown until the server's list reflects them, so a drop does not snap back.
  const [held, setHeld] = useState<HeldPinOrder | null>(null);
  const nowMs = useNowMinuteMs();
  const { expanded: opened, toggleNormal } = useNormalGroupExpansion();
  const [collapsedFolders, setCollapsedFolders] = useLocalStorage(
    COLLAPSED_FOLDERS_KEY,
    NO_COLLAPSED_FOLDERS,
    COLLAPSED_FOLDERS_SCHEMA,
  );
  const pause = useScheduledTaskGroupPause();
  const reorder = useAtomCommand(serverEnvironment.reorderPinnedScheduledTasks, {
    label: "sidebar scheduled task reorder",
  });
  const sensors = useSensors(useSensor(PointerSensor, PINNED_TASK_POINTER_OPTIONS));
  const collected = useAtomValue(pinnedTasksAtom(props.environmentIdsKey));
  const pinned = held === null ? collected : applyHeldPinOrder(collected, held);
  const groups = groupPinnedTasks(pinned);
  const scoped = props.scopedProjectKeys;
  const visible =
    scoped === null
      ? groups
      : groupPinnedTasks(
          pinned.filter(({ environmentId, task }) =>
            scoped.has(`${environmentId}:${task.projectId}`),
          ),
        );
  if (visible.length === 0) return null;
  const sections = groupScheduledTaskItems(
    visible,
    (group) => pinnedTaskGroupFolderCopy(group).task.group,
  );

  const moveTo = (visibleKeys: string[], movedKey: string, toIndex: number) => {
    const fromIndex = visibleKeys.indexOf(movedKey);
    if (fromIndex === -1 || toIndex < 0 || toIndex >= visibleKeys.length || toIndex === fromIndex) {
      return;
    }
    const taskByKey = new Map(pinned.map((entry) => [pinnedTaskKey(entry), entry.task]));
    // A copy this client cannot write keeps its key; the row follows the copies that moved.
    const assignments = planPinnedTaskGroupMove({
      groups,
      visibleOrder: arrayMove(visibleKeys, fromIndex, toIndex),
      movedKey,
    }).filter(
      (assignment) =>
        taskByKey.get(pinnedTaskKey({ environmentId: assignment.environmentId, task: assignment }))
          ?.pinOrderKey !== undefined &&
        readEnvironmentScope(assignment.environmentId, AuthOrchestrationOperateScope),
    );
    if (assignments.length === 0) return;
    const nextHeld = holdPinOrder(collected, held, assignments, new Date().toISOString());
    setHeld(nextHeld);
    const byEnvironment = new Map<
      EnvironmentId,
      Array<{ id: ScheduledTask["id"]; orderKey: string }>
    >();
    for (const { environmentId, id, orderKey } of assignments) {
      byEnvironment.set(environmentId, [
        ...(byEnvironment.get(environmentId) ?? []),
        { id, orderKey },
      ]);
    }
    void (async () => {
      const results = await Promise.all(
        [...byEnvironment].map(([environmentId, environmentAssignments]) =>
          reorder({ environmentId, input: { assignments: environmentAssignments } }),
        ),
      );
      const failure = results.find((result) => result._tag === "Failure");
      if (failure === undefined) return;
      setHeld((current) => (current === nextHeld ? null : current));
      if (isAtomCommandInterrupted(failure)) return;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: t("Could not reorder pinned tasks"),
          description: String(squashAtomCommandFailure(failure)),
          data: { source: "user-action" },
        }),
      );
    })();
  };
  const showMachine = (JSON.parse(props.environmentIdsKey) as ReadonlyArray<string>).length > 1;
  return (
    <>
      <li className="mx-0.5 h-8 shrink-0 list-none">
        <CollapsibleSectionHeader
          role="treeitem"
          tabIndex={-1}
          data-sidebar-row="shelf:scheduled"
          expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          accessory={<span className="font-normal tabular-nums">{visible.length}</span>}
        >
          {t("Scheduled")}
        </CollapsibleSectionHeader>
      </li>
      {expanded &&
        sections.map((section) => {
          const keys = section.items.map((group) => group.key);
          const folderKey = section.key;
          const parentRowId =
            folderKey === null ? "shelf:scheduled" : `scheduled-folder:${folderKey}`;
          const normal =
            folderKey !== null &&
            allScheduledTasksUp(
              section.items.flatMap((group) => group.copies.map((copy) => copy.task)),
              nowMs,
            );
          const closed =
            folderKey !== null &&
            (normal ? !opened.includes(folderKey) : collapsedFolders.includes(folderKey));
          return (
            <Fragment key={parentRowId}>
              {folderKey !== null && (
                <SidebarPinnedTaskFolderHeader
                  normal={normal}
                  folderKey={folderKey}
                  label={section.label ?? folderKey}
                  rowId={parentRowId}
                  groups={section.items}
                  expanded={!closed}
                  pause={pause}
                  onToggle={() =>
                    normal
                      ? toggleNormal(folderKey)
                      : setCollapsedFolders((current) =>
                          current.includes(folderKey)
                            ? current.filter((entry) => entry !== folderKey)
                            : [...current, folderKey],
                        )
                  }
                />
              )}
              {!closed && (
                <DndContext
                  sensors={sensors}
                  collisionDetection={closestCenter}
                  modifiers={PINNED_TASK_DRAG_MODIFIERS}
                  onDragEnd={({ active, over }) => {
                    if (over !== null)
                      moveTo(keys, String(active.id), keys.indexOf(String(over.id)));
                  }}
                >
                  <SortableContext items={keys} strategy={verticalListSortingStrategy}>
                    {section.items.map((group, index) => (
                      <SidebarPinnedTaskRow
                        key={group.key}
                        sortableId={group.key}
                        parentRowId={parentRowId}
                        group={group}
                        projectDisplayNameByKey={props.projectDisplayNameByKey}
                        environmentLabelById={props.environmentLabelById}
                        environmentMachineById={props.environmentMachineById}
                        showMachine={showMachine}
                        routeThreadKey={props.routeThreadKey}
                        canMoveUp={index > 0}
                        canMoveDown={index < keys.length - 1}
                        onMove={(key, offset) => moveTo(keys, key, keys.indexOf(key) + offset)}
                        onNavigateToThread={props.onNavigateToThread}
                      />
                    ))}
                  </SortableContext>
                </DndContext>
              )}
            </Fragment>
          );
        })}
      <li
        aria-hidden
        data-testid="sidebar-pinned-tasks-divider"
        className="mx-2.5 my-1.5 h-px list-none bg-sidebar-border/60"
      />
    </>
  );
});
