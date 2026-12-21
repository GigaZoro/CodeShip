import { useNowMinuteMs } from "../../lib/clock";
import { allScheduledTasksUp } from "@t3tools/client-runtime/scheduled-task-attention";
import { TaskHealthLine } from "../settings/TaskHealthLine";
import { NO_GROUP_PREFERENCE_KEY, useTaskGroupExpansion } from "../settings/useTaskGroupExpansion";
import { hiddenScheduledTaskThreadKeysAtom } from "../../state/threads";
import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  taskHealthSummary,
  collectPinnedTasks,
  groupPinnedTasks,
  intervalWaitProgress,
  pinnedTaskGroupLead,
  pinnedTaskGroupNextCopy,
  pinnedTaskGroupPrimary,
  pinnedTaskGroupRowStatus,
  pinnedTaskRunThreadId,
  pinnedTaskSkippedText,
  pinnedTaskStatusLabel,
  pinnedTaskStatusTone,
  pinnedTaskTimingText,
  resolvePinnedTaskStatus,
  resolveScheduledTaskPlacement,
  scheduledTaskPlacementOptions,
  sharedScheduledTaskPlacement,
  type PinnedTaskGroup,
  type PinnedTaskRowStatus,
  type PinnedTaskStatus,
} from "@t3tools/client-runtime/scheduled-task-pins";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import {
  groupScheduledTaskItems,
  pinnedTaskGroupFolderCopy,
} from "@t3tools/client-runtime/scheduled-task-groups";
import { resolveThreadWorkingStartedAt } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  ThreadId,
  type EnvironmentId,
  type ScheduledTask,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import type { StatusColors } from "@t3tools/contracts/settings";
import { useNavigation } from "@react-navigation/native";
import { AsyncResult, Atom } from "effect/reactivity";
import { memo } from "react";
import { Pressable, View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { MachineBadge } from "../../components/MachineBadge";
import { useQuietThreadShellList, useServerConfigs } from "../../state/entities";
import { showThreadUndoNotice } from "../home/thread-undo-notice";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { startScheduledTaskEditor } from "../settings/scheduled-task-editor-state";
import { editDraft } from "../settings/scheduledTaskDraft";
import { describeSchedule } from "../settings/scheduledTaskPresentation";
import { useScheduledTaskFolderMenu } from "../settings/useScheduledTaskFolderMenu";
import { useOpenScheduledTasks } from "../layout/workspace/useOpenScheduledTasks";
import {
  THREAD_LIST_V2_ROW_DIVIDERS,
  getThreadListV2RowAppearance,
} from "./thread-list-v2-row-appearance";
import { resolveThreadStatus } from "@t3tools/client-runtime/state/thread-status";
import { threadStatusToneClasses } from "./thread-list-v2-items";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import { useVisibleWorkingDurationLabel } from "./use-visible-working-duration-label";
import { useThreadListRowContentClassName } from "./useThreadListRowDensity";
import { t, tn } from "../../lib/i18n";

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
  ).pipe(Atom.withLabel(`mobile:thread-list-pinned-tasks:${environmentIdsKey}`)),
);

/** Scoped keys of the threads that scheduled tasks placed nowhere in the thread list. */
export function useScheduledTaskHiddenThreadKeys(environmentIdsKey: string): ReadonlySet<string> {
  return useAtomValue(hiddenScheduledTaskThreadKeysAtom(environmentIdsKey));
}

const STATUS_ICON = {
  starting: "circle.dashed",
  working: "circle.dashed",
  approval: "exclamationmark.shield",
  input: "questionmark.bubble",
  request: "person.crop.circle",
  failed: "exclamationmark.circle",
  limited: "exclamationmark.circle",
  blocked: "exclamationmark.shield",
  check: "exclamationmark.triangle",
  paused: "slash.circle",
} as const satisfies Record<Exclude<PinnedTaskStatus, "idle">, string>;

/** Keyed by "\n"-joined environment ids, one per copy of a row. */
const operatePermissionsAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    (key.split("\n") as EnvironmentId[]).map((environmentId) =>
      get(serverEnvironment.setScheduledTaskPlacement.permissionAtom(environmentId)),
    ),
  ).pipe(Atom.withLabel(`mobile:thread-list-pinned-task-operate:${key}`)),
);
/** Badges a row shows before it folds the rest into "+N". */
const MAX_ROW_BADGES = 3;

function WorkingDuration(props: { readonly thread: EnvironmentThreadShell }) {
  return useVisibleWorkingDurationLabel(
    resolveThreadWorkingStartedAt(props.thread),
    props.thread.environmentId,
  );
}

// Ticks once a second while the list is on screen, so only these views re-render.
function TimingText(props: { readonly timing: NonNullable<PinnedTaskRowStatus["timing"]> }) {
  return pinnedTaskTimingText(props.timing, useVisibleSecondClock(true), "long");
}

function SkippedLine(props: {
  readonly skipped: NonNullable<PinnedTaskRowStatus["skipped"]>;
  readonly className: string;
}) {
  return (
    <Text className={cn("mt-0.5 text-xs", props.className)} numberOfLines={1}>
      {pinnedTaskSkippedText(props.skipped, useVisibleSecondClock(true))}
    </Text>
  );
}

function IntervalWaitBar(props: {
  readonly task: ScheduledTask;
  readonly statusColors: StatusColors;
}) {
  const progress = intervalWaitProgress(props.task, useVisibleSecondClock(true));
  if (progress === null) return null;
  return (
    <View className="mt-2 h-0.5 overflow-hidden rounded-full bg-border-subtle">
      <View
        className={cn(
          "h-full",
          props.statusColors === "vivid" ? "bg-adaptive-sky-600-400" : "bg-calm-status-quiet/60",
        )}
        style={{ width: `${Math.round(progress * 1000) / 10}%` }}
      />
    </View>
  );
}

const PinnedTaskRow = memo(function PinnedTaskRow(props: {
  readonly group: PinnedTaskGroup;
  readonly labelOf: (environmentId: EnvironmentId) => string;
  readonly showMachine: boolean;
  readonly pane: "screen" | "sidebar";
  readonly selectedThreadKey: string | null;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
}) {
  const { group, labelOf } = props;
  const rowContentClassName = useThreadListRowContentClassName();
  const openScheduledTasks = useOpenScheduledTasks();
  const navigation = useNavigation();
  const theme = useUniwindTheme();
  const sidebarPane = props.pane === "sidebar";
  const runThreads = useQuietThreadShellList(
    group.copies.map(({ environmentId, task }) => {
      const runThreadId = pinnedTaskRunThreadId(task);
      return runThreadId === null
        ? null
        : scopeThreadRef(environmentId, ThreadId.make(runThreadId));
    }),
  );
  const permissions = useAtomValue(
    operatePermissionsAtom(group.copies.map((copy) => copy.environmentId).join("\n")),
  );
  const copies = group.copies.map(({ environmentId, task }, index) => {
    const runThread = runThreads[index] ?? null;
    return {
      environmentId,
      task,
      runThread,
      canOperate: permissions[index] === true,
      machineLabel: labelOf(environmentId),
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
  const primary = pinnedTaskGroupPrimary(copies);
  const lead = pinnedTaskGroupLead(copies);
  const { task, environmentId } = primary;
  const runThread = lead.runThread;
  const status = lead.status;
  const selected = copies.some(
    (copy) =>
      copy.runThread !== null &&
      scopedThreadKey(copy.environmentId, copy.runThread.id) === props.selectedThreadKey,
  );
  const appearance = getThreadListV2RowAppearance(theme, sidebarPane, selected);
  const rowStatus = pinnedTaskGroupRowStatus(copies);
  const health = taskHealthSummary(
    copies.map((copy) => copy.task),
    useNowMinuteMs(),
  );
  const { statusColors } = useAppearancePreferences();
  const display =
    rowStatus.run === null
      ? null
      : {
          icon: STATUS_ICON[rowStatus.run.status],
          ...threadStatusToneClasses(pinnedTaskStatusTone(rowStatus.run.status), statusColors),
          text: rowStatus.run.text,
        };
  const serverConfigs = useServerConfigs();
  const historyCopies = copies.filter(
    (copy) =>
      serverConfigs.get(copy.environmentId)?.environment.capabilities.scheduledTaskRunHistory ===
      true,
  );
  const writable = copies.filter((copy) => copy.canOperate);
  const placeable = writable.filter((copy) => copy.task.placement !== undefined);
  const currentPlacement = sharedScheduledTaskPlacement(copies.map((copy) => copy.task));
  const runnable = writable.filter((copy) => copy.status !== "starting");
  const folderMenu = useScheduledTaskFolderMenu(environmentId);
  const setPlacement = useAtomCommand(serverEnvironment.setScheduledTaskPlacement, {
    label: "thread list task placement",
    reportFailure: false,
  });
  const runNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "thread list task run now",
    reportFailure: false,
  });
  const setEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "thread list task enabled",
    reportFailure: false,
  });

  const openRun = () => {
    if (runThread !== null) props.onSelectThread(runThread);
    else openScheduledTasks();
  };
  const failed = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(title, String(squashAtomCommandFailure(result)));
      return true;
    }
    return false;
  };
  const place = (
    targets: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly task: ScheduledTask;
      readonly placement: ReturnType<typeof resolveScheduledTaskPlacement>;
    }>,
  ) =>
    Promise.all(
      targets.map(async (target) => {
        // Checked when it runs: an Undo can come after this device lost a machine's grant.
        if (!readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope))
          return false;
        const result = await setPlacement({
          environmentId: target.environmentId,
          input: { ids: [target.task.id], placement: target.placement },
        });
        return !failed(t("Could not move task"), result) && result._tag === "Success";
      }),
    );
  const unpin = async () => {
    const before = placeable.map((copy) => ({
      environmentId: copy.environmentId,
      task: copy.task,
      placement: resolveScheduledTaskPlacement(copy.task),
    }));
    const claim = ThreadUndo.begin("scheduled-task-unpin", group.key);
    const done = await place(before.map((entry) => ({ ...entry, placement: "chat" as const })));
    const undone = before.filter((_, index) => done[index] === true);
    if (undone.length === 0) {
      claim.finish();
      return;
    }
    showThreadUndoNotice({
      action: "Unpinned",
      title:
        undone.length > 1
          ? t("Unpinned {title} on {count} machines", { title: task.title, count: undone.length })
          : t("Unpinned {title}", { title: task.title }),
      claim,
      undo: async () => {
        await place(undone);
      },
    });
  };
  const pauseAction = task.enabled ? "pause" : "resume";
  const actions: MenuAction[] = [
    ...(runThread !== null ? [{ id: "open-run", title: t("Open last run") }] : []),
    { id: "edit", title: t("Edit task") },
    ...folderMenu.actions(task),
    // Webhook tasks run only when their URL receives a request.
    ...(task.schedule.type === "webhook"
      ? []
      : several
        ? [
            {
              id: "run-on",
              title: t("Run now"),
              attributes: { disabled: runnable.length === 0 },
              subactions: [
                ...copies.map((copy) => ({
                  id: `run:${copy.environmentId}`,
                  title: t("On {machine}", { machine: copy.machineLabel }),
                  attributes: { disabled: !copy.canOperate || copy.status === "starting" },
                })),
                ...((task.shared?.runOn ?? "every") === "every" && runnable.length > 1
                  ? [
                      {
                        id: "run-all",
                        title: t("On all machines ({count})", { count: runnable.length }),
                      },
                    ]
                  : []),
              ],
            },
          ]
        : [
            {
              id: "run-all",
              title: t("Run now"),
              attributes: { disabled: runnable.length === 0 },
            },
          ]),
    {
      id: pauseAction,
      title:
        pauseAction === "pause"
          ? several
            ? t("Pause on all machines")
            : t("Pause")
          : several
            ? t("Resume on all machines")
            : t("Resume"),
      attributes: { disabled: !primary.canOperate },
    },
    ...(historyCopies.length > 1
      ? [
          {
            id: "runs",
            title: t("Run history"),
            subactions: historyCopies.map((copy) => ({
              id: `runs:${copy.environmentId}`,
              title: t("On {machine}", { machine: copy.machineLabel }),
            })),
          },
        ]
      : historyCopies.length === 1
        ? [{ id: `runs:${historyCopies[0]!.environmentId}`, title: t("Run history") }]
        : []),
    ...(copies.every((copy) => copy.task.placement === undefined)
      ? []
      : [
          {
            id: "show-in",
            title: several ? t("Show on all machines in") : t("Show in"),
            ...(currentPlacement === null ? { subtitle: t("Machines differ") } : {}),
            attributes: { disabled: placeable.length === 0 },
            subactions: scheduledTaskPlacementOptions().map((option) => ({
              id: `placement:${option.value}`,
              title: option.label,
              // Machines that disagree check nothing, so no choice reads as already applied.
              state: option.value === currentPlacement ? ("on" as const) : ("off" as const),
            })),
          },
          {
            id: "unpin",
            title: several ? t("Unpin on every machine") : t("Unpin"),
            attributes: { destructive: true, disabled: placeable.length === 0 },
          },
        ]),
  ];
  const handleAction = async (action: string) => {
    if (action === "open-run") return openRun();
    if (action === "edit") {
      startScheduledTaskEditor({
        environmentId,
        environmentLabel: labelOf(environmentId),
        draft: editDraft(task),
      });
      return navigation.navigate("SettingsScheduledTaskEdit");
    }
    if (action.startsWith("runs:")) {
      const copy = copies.find((candidate) => `runs:${candidate.environmentId}` === action);
      if (copy === undefined) return;
      return navigation.navigate("SettingsScheduledTaskRuns", {
        environmentId: copy.environmentId,
        taskId: copy.task.id,
        title: copy.task.title,
      });
    }
    if (action === "unpin") return unpin();
    if (action === "pause" || action === "resume") {
      // A shared task's on/off syncs, so one change on the newest copy reaches every machine.
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
      const result = await setEnabled({
        environmentId,
        input: { id: task.id, enabled: action === "resume" },
      });
      failed(action === "pause" ? t("Could not pause task") : t("Could not resume task"), result);
      return;
    }
    if (action === "run-all" || action.startsWith("run:")) {
      const targets =
        action === "run-all"
          ? runnable
          : runnable.filter((copy) => `run:${copy.environmentId}` === action);
      for (const copy of targets) {
        if (!readEnvironmentScope(copy.environmentId, AuthOrchestrationOperateScope)) continue;
        failed(
          t("Could not run task"),
          await runNow({ environmentId: copy.environmentId, input: { id: copy.task.id } }),
        );
      }
      return;
    }
    // Placement is per machine, so it goes to every copy this device can change.
    const placement = scheduledTaskPlacementOptions().find(
      (option) => `placement:${option.value}` === action,
    )?.value;
    if (placement !== undefined) {
      await place(placeable.map((copy) => ({ ...copy, placement })));
      return;
    }
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    folderMenu.handleAction(task, action);
  };
  const machineLabels = copies.map((copy) => copy.machineLabel);
  const shownBadges = copies.slice(0, MAX_ROW_BADGES);

  const content = (
    <>
      <View className="flex-row items-center gap-1.5">
        <SymbolView
          name="calendar.badge.clock"
          size={14}
          tintColorClassName={appearance.mutedIconTintClassName}
          type="monochrome"
        />
        <Text
          className={cn("flex-1 text-base font-t3-medium", appearance.foregroundClassName)}
          numberOfLines={1}
        >
          {task.title}
        </Text>
        {display !== null ? (
          <View className="flex-row items-center gap-1">
            <SymbolView
              name={display.icon}
              size={12}
              tintColorClassName={display.iconTintClassName}
              type="monochrome"
            />
            <Text className={cn("text-xs font-t3-medium tabular-nums", display.className)}>
              {display.text}
              {status === "working" && runThread !== null ? (
                <WorkingDuration thread={runThread} />
              ) : null}
            </Text>
          </View>
        ) : null}
      </View>
      <View className="mt-1 flex-row items-center gap-2">
        <Text
          className={cn("flex-1 text-xs", appearance.mutedForegroundClassName)}
          numberOfLines={1}
        >
          {describeSchedule(task)}
          {rowStatus.timing !== null ? (
            <>
              {" · "}
              <TimingText timing={rowStatus.timing} />
            </>
          ) : null}
        </Text>
        {props.showMachine ? (
          <View className="max-w-[45%] shrink-0 flex-row items-center gap-1">
            {shownBadges.map((copy) => (
              <MachineBadge
                key={copy.environmentId}
                environmentId={copy.environmentId}
                label={copy.machineLabel}
                size={14}
              />
            ))}
            {copies.length > MAX_ROW_BADGES ? (
              <Text className={cn("text-xs", appearance.mutedForegroundClassName)}>
                +{copies.length - MAX_ROW_BADGES}
              </Text>
            ) : null}
            {several ? null : (
              <Text
                className={cn("shrink text-xs", appearance.mutedForegroundClassName)}
                numberOfLines={1}
              >
                {copies[0]!.machineLabel}
              </Text>
            )}
          </View>
        ) : null}
      </View>
      <TaskHealthLine summary={health} pinnedRun={rowStatus.run} />
      {rowStatus.skipped !== null ? (
        <SkippedLine skipped={rowStatus.skipped} className={appearance.mutedForegroundClassName} />
      ) : null}
      {status === "idle" || status === "failed" ? (
        <IntervalWaitBar
          task={(pinnedTaskGroupNextCopy(copies) ?? lead).task}
          statusColors={statusColors}
        />
      ) : null}
    </>
  );

  return (
    <View style={appearance.swipeContainerStyle}>
      <Menu
        actions={actions}
        onPressAction={({ nativeEvent }) => void handleAction(nativeEvent.event)}
        shouldOpenOnLongPress
      >
        <RowPressable
          accessibilityRole="button"
          accessibilityLabel={[
            task.title,
            pinnedTaskStatusLabel(
              rowStatus.run?.spoken === health.state ? { ...rowStatus, run: null } : rowStatus,
            ),
            health.accessibilityLabel,
            describeSchedule(task),
            ...(props.showMachine ? machineLabels : []),
          ]
            .filter(Boolean)
            .join(", ")}
          accessibilityHint={
            runThread !== null
              ? t("Opens the task's last run.")
              : t("Opens scheduled task settings.")
          }
          accessibilityState={{ selected }}
          className={appearance.className}
          interactionClassName={appearance.interactionClassName}
          interactionOpacity={appearance.interactionOpacity}
          onPress={openRun}
          style={appearance.cardStyle}
        >
          {sidebarPane ? (
            content
          ) : (
            <View>
              <View className={rowContentClassName}>{content}</View>
              {THREAD_LIST_V2_ROW_DIVIDERS ? <View className="ml-5 h-px bg-border-subtle" /> : null}
            </View>
          )}
        </RowPressable>
      </Menu>
    </View>
  );
});

/** Pinned scheduled tasks above the thread list, with each one's run and countdown. */
export function ThreadListPinnedTasks(props: {
  /** JSON array of environment ids, so the atom stays the same across renders. */
  readonly environmentIdsKey: string;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs: ReadonlyArray<ScopedProjectRef> | null;
  readonly pane: "screen" | "sidebar";
  readonly selectedThreadKey: string | null;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
}) {
  const { savedConnectionsById } = useSavedRemoteConnections();
  const showMachine = props.environmentId === null && Object.keys(savedConnectionsById).length > 1;
  const labelOf = (environmentId: EnvironmentId) =>
    savedConnectionsById[environmentId]?.environmentLabel ?? environmentId;
  const entries = useAtomValue(pinnedTasksAtom(props.environmentIdsKey)).filter(
    ({ environmentId, task }) =>
      (props.environmentId === null || environmentId === props.environmentId) &&
      (props.projectRefs === null ||
        props.projectRefs.some(
          (ref) => ref.environmentId === environmentId && ref.projectId === task.projectId,
        )),
  );
  const expansion = useTaskGroupExpansion();
  const now = useNowMinuteMs();
  if (entries.length === 0) return null;
  const groups = groupPinnedTasks(entries);
  const sections = groupScheduledTaskItems(
    groups,
    (group) => pinnedTaskGroupFolderCopy(group).task.group,
  );
  const grouped = sections.some((section) => section.key !== null);
  const renderEntries = (items: ReadonlyArray<PinnedTaskGroup>) =>
    items.map((group) => (
      <PinnedTaskRow
        key={group.key}
        group={group}
        labelOf={labelOf}
        showMachine={showMachine}
        pane={props.pane}
        selectedThreadKey={props.selectedThreadKey}
        onSelectThread={props.onSelectThread}
      />
    ));
  return (
    <View className={cn(props.pane === "sidebar" && "pb-2")}>
      {grouped
        ? sections.map((section) => {
            const key = section.key ?? NO_GROUP_PREFERENCE_KEY;
            const normal =
              section.key !== null &&
              allScheduledTasksUp(
                section.items.flatMap((group) => group.copies.map((copy) => copy.task)),
                now,
              );
            const collapsed = expansion.isCollapsed(key, normal);
            const paused = section.items.every((group) =>
              group.copies.every((copy) => !copy.task.enabled),
            );
            return (
              <View key={key}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: !collapsed }}
                  onPress={() => expansion.toggle(key, normal)}
                  className="min-h-11 flex-row items-center gap-2 px-4 py-2 active:opacity-70"
                >
                  <SymbolView
                    name={collapsed ? "chevron.right" : "chevron.down"}
                    size={14}
                    tintColorClassName="accent-chevron"
                  />
                  <Text className="min-w-0 flex-1 text-sm font-t3-medium text-foreground-muted">
                    {section.label ?? t("No group")}
                  </Text>
                  {paused ? (
                    <Text className="text-xs text-foreground-muted">{t("Paused")}</Text>
                  ) : null}
                  <Text className="shrink text-xs text-foreground-muted tabular-nums">
                    {normal
                      ? tn(
                          section.items.length,
                          "{count} process normal",
                          "{count} processes normal",
                        )
                      : section.items.length}
                  </Text>
                </Pressable>
                {collapsed ? null : renderEntries(section.items)}
              </View>
            );
          })
        : renderEntries(groups)}
    </View>
  );
}
