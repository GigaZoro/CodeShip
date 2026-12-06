import { CirclePlayIcon, PauseIcon } from "lucide-react";
import { cn } from "../../lib/utils";
import { Skeleton } from "../ui/skeleton";
import { scheduledTaskRowStatus, type ScheduledTaskRowStatus } from "./scheduledTasksTable.logic";
import { useAtomValue } from "@effect/atom-react";
import {
  ArrowRightLeftIcon,
  CopyPlusIcon,
  FolderIcon,
  HistoryIcon,
  InboxIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PinIcon,
  PlayIcon,
  Trash2Icon,
} from "lucide-react";
import { Fragment, type ReactNode, useState } from "react";
import type {
  EnvironmentId,
  ProjectId,
  ScheduledTask,
  ScheduledTaskWebhookDeliverySummary,
  ThreadId,
} from "@t3tools/contracts";
import { scheduledTaskMachineOrderWitness } from "@t3tools/contracts";
import {
  resolveEnvironmentMachineKind,
  scheduledTaskSharedProjectKey,
  scheduledTaskThreadMode,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";

import { getFormattingLocale, t, tn } from "~/i18n";
import { useClientSettings } from "../../hooks/useSettings";
import { requestConfirmDialog } from "../../confirmDialog";
import { Link, useNavigate } from "@tanstack/react-router";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useScheduledTaskFolderMenu } from "../../hooks/useScheduledTaskFolders";
import {
  supportsScheduledTaskPlacement,
  useSetScheduledTaskPlacement,
} from "../../hooks/useSetScheduledTaskPlacement";
import { useEnvironments } from "../../state/environments";
import { useQuietThreadShell } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { pinnedTaskRunThreadId } from "@t3tools/client-runtime/scheduled-task-pins";
import {
  scheduledTaskListItemGroupCopy,
  type ScheduledTaskListItem,
} from "@t3tools/client-runtime/scheduled-task-groups";
import {
  describeOneMachineLinkWarning,
  effectiveOneMachineOrder,
  newestProjectMachineOrder,
  oneMachineLinkWarnings,
  projectMachineOrderSubject,
  type SharedScheduledTaskGroup,
} from "@t3tools/client-runtime/scheduled-task-sharing";
import {
  sharedScheduledTaskSnapshotsAtom,
  supportsSharedScheduledTasks,
  useSharedScheduledTaskFailures,
} from "../../state/sharedScheduledTasks";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { isThreadFolderMenuAction } from "../threadActionMenu.logic";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { readEnvironmentScope } from "~/state/session";
import { useSettingsScope } from "./SettingsScopeContext";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { webhookDeliveryLabel, scheduleLabel } from "./scheduledTasksSettings.logic";
import { scheduledTaskPreview } from "@t3tools/client-runtime/scheduled-task-description";
import { Label } from "../ui/label";
import { ScheduledTaskPlacementRadioGroup } from "./ScheduledTaskPlacementRadioGroup";
import { ScheduledTaskRunsDialog } from "./ScheduledTaskRunsDialog";
import {
  Menu,
  MenuTrigger,
  MenuPopup,
  MenuItem,
  MenuCheckboxItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
} from "../ui/menu";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  RunError,
  RunStatusBadge,
  ScheduledRelativeLabel,
  TaskFailingCheck,
  TaskFailureRatio,
  TaskLastRun,
  TaskMachineLabel,
  TaskNextRun,
  TaskNoWorkSkip,
  TaskProjectLabel,
  TaskWarnings,
} from "./ScheduledTaskParts";

function deliveryOutcomeVariant(outcome: string) {
  if (outcome === "accepted") return "success";
  if (
    outcome === "duplicate" ||
    outcome === "coalesced" ||
    outcome === "disabled" ||
    outcome === "rate_limited" ||
    outcome === "expired"
  ) {
    return "warning";
  }
  if (outcome === "dispatch_failed" || outcome === "rejected_signature") return "error";
  return "outline";
}

/** The task's project, named as the "Showing tasks for" picker names it. */
function ScheduledTaskProject({
  environmentId,
  projectId,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const { groups } = useSettingsScope();
  for (const group of groups) {
    const member = group.memberProjects.find(
      (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
    );
    if (member === undefined) continue;
    return <TaskProjectLabel name={member.isScratch ? t("No project") : group.displayName} />;
  }
  return null;
}

/** What every client knows about a shared task across the machines it can reach. */
function useSharedTaskView(task: ScheduledTask) {
  const nowMinute = useNowMinute();
  const { environments } = useEnvironments();
  const failures = useSharedScheduledTaskFailures();
  const sharingIds = environments
    .filter(
      (entry) => entry.connection.phase === "connected" && supportsSharedScheduledTasks(entry),
    )
    .map((entry) => entry.environmentId);
  const snapshots = useAtomValue(sharedScheduledTaskSnapshotsAtom(environmentIdsKey(sharingIds)));
  const labelOf = (environmentId: EnvironmentId) => {
    const entry = environments.find((candidate) => candidate.environmentId === environmentId);
    return entry ? settingsScopeEnvironmentLabel(entry, environments) : environmentId;
  };
  const shared = task.shared;
  const oneMachine = shared?.runOn === "one";
  const orderSubject = shared
    ? projectMachineOrderSubject(scheduledTaskSharedProjectKey(shared.project))
    : null;
  const notSynced = [...failures.values()].filter(
    (failure) => failure.subject === task.id || failure.subject === orderSubject,
  );
  const storedOrder =
    oneMachine && shared ? newestProjectMachineOrder(snapshots, shared.project) : null;
  const order =
    oneMachine && shared
      ? effectiveOneMachineOrder(
          storedOrder?.order ?? [],
          shared.excludedEnvironmentIds,
          sharingIds,
        )
      : [];
  return {
    labelOf,
    oneMachine,
    order,
    sharingIds,
    excluded: shared?.excludedEnvironmentIds ?? [],
    holders: snapshots.flatMap((snapshot) =>
      snapshot.tasks.some((candidate) => candidate.id === task.id && candidate.shared)
        ? [snapshot.environmentId]
        : [],
    ),
    linkWarnings: oneMachineLinkWarnings(
      snapshots,
      order,
      Date.parse(`${nowMinute}:00.000Z`),
      scheduledTaskMachineOrderWitness(storedOrder),
    ).map((warning) => describeOneMachineLinkWarning(warning, labelOf)),
    notSyncedIds: [...new Set(notSynced.map((failure) => failure.environmentId))],
    /** Every failed sync of the task, or only those to one machine. */
    syncWarnings: (environmentId?: EnvironmentId) =>
      notSynced
        .filter((failure) => environmentId === undefined || failure.environmentId === environmentId)
        .map((failure) =>
          t("Not synced to {machine}: {error}", {
            machine: labelOf(failure.environmentId),
            error: failure.error,
          }),
        ),
  };
}

type SharedTaskView = ReturnType<typeof useSharedTaskView>;

function copyWarnings(view: SharedTaskView, environmentId: EnvironmentId, task: ScheduledTask) {
  const decision = view.oneMachine ? task.lastOneMachineDecision : null;
  const unchecked = decision?.unchecked ?? [];
  return [
    ...(decision?.otherVersion === true && decision.ranOn !== null
      ? [
          t(
            "{machine} leaves its runs to {other}, which runs another version of T3.CodeShip. Update T3.CodeShip on both machines.",
            { machine: view.labelOf(environmentId), other: view.labelOf(decision.ranOn) },
          ),
        ]
      : []),
    ...unchecked.map((entry) =>
      t("{machine} couldn't check {other}: {reason}", {
        machine: view.labelOf(environmentId),
        other: view.labelOf(entry.environmentId),
        reason: entry.reason,
      }),
    ),
    ...(task.modelUnavailableHere
      ? [
          t("Runs the default model on {machine}: the task's own model isn't set up there.", {
            machine: view.labelOf(environmentId),
          }),
        ]
      : []),
  ];
}

function lastOneMachineDecisionLabel(
  view: SharedTaskView,
  environmentId: EnvironmentId,
  task: ScheduledTask,
) {
  const decision = view.oneMachine ? task.lastOneMachineDecision : null;
  if (!decision) return null;
  const time = new Date(decision.at).toLocaleString(getFormattingLocale());
  if (decision.unconfirmed === true) {
    return t("Skipped {time}: too few machines answered to confirm it", { time });
  }
  if (decision.otherVersion === true && decision.ranOn !== null) {
    return t(
      "Skipped {time}: {machine} runs another version of T3.CodeShip. Update both machines.",
      {
        time,
        machine: view.labelOf(decision.ranOn),
      },
    );
  }
  return decision.ranOn === null
    ? t("{machine} ran it last, at {time}", { machine: view.labelOf(environmentId), time })
    : t("Skipped {time}: {machine} ran it", { time, machine: view.labelOf(decision.ranOn) });
}

/** How the task is shared; warnings stay on the row, where they show without hovering. */
function SharedTaskBadge({
  view,
  warn,
  children,
}: {
  readonly view: SharedTaskView;
  readonly warn: boolean;
  readonly children?: ReactNode;
}) {
  const leftOut = view.excluded.map(view.labelOf);
  return (
    <SharedTooltipTrigger
      render={<Badge variant={warn ? "warning" : "info"} tabIndex={0} />}
      side="top"
      label={
        <>
          <div className="space-y-1">
            <p>
              {view.oneMachine
                ? t(
                    "Each run happens on one machine: the first in the order that is online and finishes it.",
                  )
                : t("Runs on every machine, each on its own schedule.")}
            </p>
            {view.order.length > 0 ? (
              <p>
                {t("Order: {machines}", { machines: view.order.map(view.labelOf).join(" → ") })}
              </p>
            ) : null}
            {leftOut.length > 0 ? (
              <p>{t("Not on: {machines}", { machines: leftOut.join(", ") })}</p>
            ) : null}
            {children}
          </div>
        </>
      }
    >
      {view.oneMachine ? t("One machine") : t("Every machine")}
    </SharedTooltipTrigger>
  );
}

function SharedTaskStatus({
  environmentId,
  task,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
}) {
  const view = useSharedTaskView(task);
  const warnings = [
    ...view.linkWarnings,
    ...copyWarnings(view, environmentId, task),
    ...view.syncWarnings(),
  ];
  const decision = lastOneMachineDecisionLabel(view, environmentId, task);
  return (
    <>
      <SharedTaskBadge view={view} warn={warnings.length > 0}>
        {decision ? <p>{decision}</p> : null}
      </SharedTaskBadge>
      <TaskWarnings warnings={warnings} />
    </>
  );
}

/** A task the editor starts from: Duplicate saves a copy; Move saves it elsewhere, then deletes this one. */
export interface EditorSource {
  readonly kind: "duplicate" | "move";
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
}

export interface ScheduledTaskActions {
  readonly onEdit: (environmentId: EnvironmentId, task: ScheduledTask) => void;
  /** Undefined when no machine lets this client create a task. */
  readonly onDuplicate: ((environmentId: EnvironmentId, task: ScheduledTask) => void) | undefined;
  readonly onMove: (environmentId: EnvironmentId, task: ScheduledTask) => void;
  /** Machines this client can create a task on. */
  readonly moveTargetIds: ReadonlyArray<EnvironmentId>;
}

/**
 * A shared task's copies follow one machine's edits, so it has one place to move from: a task of
 * its own, not bound to a thread there, and without a webhook URL that would change on the way.
 */
function canMoveTask(
  actions: ScheduledTaskActions,
  environmentId: EnvironmentId,
  task: ScheduledTask,
) {
  return (
    !task.shared &&
    task.schedule.type !== "webhook" &&
    task.threadId === null &&
    actions.moveTargetIds.some((id) => id !== environmentId)
  );
}

function deleteConfirmation(task: ScheduledTask, machines: ReadonlyArray<string>) {
  if (!task.shared) return t('Delete "{name}"?\nThis cannot be undone.', { name: task.title });
  return t(
    'Delete "{name}" on every machine?\nIt\'s shared, so this deletes it on {machines} and on any other machine with a copy. To remove it from one machine only, edit it and untick that machine. This cannot be undone.',
    {
      name: task.title,
      machines: new Intl.ListFormat(getFormattingLocale(), {
        style: "long",
        type: "conjunction",
      }).format(machines),
    },
  );
}

/** Row commands, one at a time per row; a failure toasts under the action's own title. */
function useScheduledTaskCommands() {
  const [busy, setBusy] = useState(false);
  const toggle = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "scheduled task enabled",
  });
  const run = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "scheduled task run now",
  });
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "scheduled task delete",
  });
  const navigate = useNavigate();
  const failToast = (title: string, description: string) =>
    toastManager.add(stackedThreadToast({ type: "error", title, description }));
  const perform = async <A, E>(
    environmentId: EnvironmentId,
    failureTitle: string,
    command: () => Promise<AtomCommandResult<A, E>>,
  ): Promise<A | null> => {
    if (busy || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return null;
    setBusy(true);
    const result = await command();
    setBusy(false);
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      failToast(failureTitle, String(squashAtomCommandFailure(result)));
    }
    return null;
  };
  const toggleEnabled = (environmentId: EnvironmentId, task: ScheduledTask) =>
    perform(
      environmentId,
      task.enabled ? t("Could not pause task") : t("Could not resume task"),
      () => toggle({ environmentId, input: { id: task.id, enabled: !task.enabled } }),
    );
  const runNow = async (environmentId: EnvironmentId, task: ScheduledTask) => {
    const ran = (
      await perform(environmentId, t("Could not run task"), () =>
        run({ environmentId, input: { id: task.id } }),
      )
    )?.task;
    if (!ran) return;
    // A run whose thread could not start still succeeds as a call and records why.
    if (ran.lastRunStatus === "failed") {
      failToast(t("Could not run task"), ran.lastRunError ?? t("The run did not start."));
      return;
    }
    const threadId = pinnedTaskRunThreadId(ran);
    const id = toastManager.add(
      stackedThreadToast({
        type: "success",
        title: t("Started {name}", { name: task.title }),
        ...(threadId
          ? {
              actionProps: {
                children: t("Open thread"),
                onClick: () => {
                  toastManager.close(id);
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
                  });
                },
              },
            }
          : {}),
      }),
    );
  };
  /** `machines` names the machines known to hold a shared task's copies. */
  const deleteTask = async (
    environmentId: EnvironmentId,
    task: ScheduledTask,
    machines: ReadonlyArray<string>,
  ) => {
    if (busy) return;
    const message = deleteConfirmation(task, machines);
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ??
      window.confirm(message.replace("\n", " "));
    if (confirmed) {
      await perform(environmentId, t("Could not delete task"), () =>
        remove({ environmentId, input: { id: task.id } }),
      );
    }
  };
  return { busy, toggleEnabled, runNow, deleteTask };
}

function ScheduledTaskFolderMenu({ target }: { readonly target: ScheduledTaskListItem }) {
  const { environmentId, task } = scheduledTaskListItemGroupCopy(target);
  const folder = useScheduledTaskFolderMenu(environmentId, task);
  if (folder === null) return null;
  const item = folder.menu();
  if (!item.children?.length) return null;
  return (
    <MenuSub>
      <MenuSubTrigger>
        <FolderIcon />
        {item.label}
      </MenuSubTrigger>
      <MenuSubPopup>
        {item.children.map((entry) => {
          const action = entry.id;
          if (!isThreadFolderMenuAction(action)) return null;
          return (
            <Fragment key={action}>
              {entry.separatorBefore ? <MenuSeparator /> : null}
              {entry.checked ? (
                <MenuCheckboxItem checked disabled>
                  {entry.label}
                </MenuCheckboxItem>
              ) : (
                <MenuItem disabled={entry.disabled} onClick={() => void folder.choose(action)}>
                  {entry.label}
                </MenuItem>
              )}
            </Fragment>
          );
        })}
      </MenuSubPopup>
    </MenuSub>
  );
}

const COLUMNS = [
  { id: "status", width: "w-28" },
  { id: "task", width: "w-auto" },
  { id: "machines", width: "w-44" },
  { id: "schedule", width: "w-52" },
  { id: "result", width: "w-56" },
  { id: "actions", width: "w-40" },
] as const;

/** Fixed widths keep columns still while data loads, and across the tables of grouped folders. */
function TableColumns() {
  return (
    <colgroup>
      {COLUMNS.map((column) => (
        <col key={column.id} className={column.width} />
      ))}
    </colgroup>
  );
}

const CELL = "px-3 py-3 align-top";

const STATUS_BADGE: Record<
  ScheduledTaskRowStatus,
  { readonly variant: "error" | "info" | "outline" | "success"; readonly label: () => string }
> = {
  failing: { variant: "error", label: () => t("Failing") },
  running: { variant: "info", label: () => t("Running") },
  paused: { variant: "outline", label: () => t("Paused") },
  active: { variant: "success", label: () => t("Active") },
};

function TaskStatusBadge({ status }: { readonly status: ScheduledTaskRowStatus }) {
  const { variant, label } = STATUS_BADGE[status];
  return <Badge variant={variant}>{label()}</Badge>;
}

/** A machine as a badge. Its name stays in the text, so the badge is not colour alone. */
function MachineBadge({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  return (
    <Badge variant="outline" className="max-w-full">
      <TaskMachineLabel
        kind={resolveEnvironmentMachineKind(environment?.serverConfig ?? null)}
        label={
          environment ? settingsScopeEnvironmentLabel(environment, environments) : environmentId
        }
      />
    </Badge>
  );
}

function TaskNameCell({ task, children }: { readonly task: ScheduledTask; children?: ReactNode }) {
  const folder = task.group?.trim() ?? "";
  return (
    <th scope="row" className={cn(CELL, "min-w-0 text-left font-normal")}>
      <div className="break-words font-medium text-foreground">{task.title}</div>
      <div className="line-clamp-2 break-words text-xs text-muted-foreground">
        {scheduledTaskPreview(task)}
      </div>
      {folder !== "" ? (
        <div className="mt-1 flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          <FolderIcon aria-hidden className="size-3 shrink-0" />
          <span className="sr-only">{t("Folder: {value}", { value: folder })}</span>
          <span aria-hidden className="truncate">
            {folder}
          </span>
        </div>
      ) : null}
      {children}
    </th>
  );
}

function NotRunYet() {
  return <span className="text-xs text-muted-foreground">{t("Not run yet")}</span>;
}

/** What a copy's last run left behind: how it ended, when, and why a run was held or skipped. */
function LastResult({
  environmentId,
  task,
  decision,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly decision?: string | null;
}) {
  const quiet =
    task.lastRunStatus === "never" &&
    !task.lastRunAt &&
    !task.lastRunError &&
    !decision &&
    task.failingCheck == null;
  if (quiet) return <NotRunYet />;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <RunStatusBadge task={task} />
      <TaskFailureRatio task={task} />
      <TaskLastRun environmentId={environmentId} task={task} />
      <TaskNoWorkSkip task={task} />
      <TaskFailingCheck task={task} />
      {decision ? <span>{decision}</span> : null}
      {task.lastRunError ? <RunError error={task.lastRunError} /> : null}
    </div>
  );
}

interface RunTarget {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly label: string;
  /** Running is permitted per machine: a read-only copy sits next to a runnable one. */
  readonly canRun: boolean;
}

const runPermissionsAtom = environmentAtomList("web-scheduled-task-run-permissions", (id) =>
  serverEnvironment.runScheduledTaskNow.permissionAtom(id),
);

/**
 * Run now, Pause or Resume and History are one click; everything else stays in the menu.
 * Each name carries the task title, so a screen reader can tell the rows' buttons apart.
 */
function TaskRowActions({
  task,
  environmentId,
  everyMachine,
  canOperate,
  commands,
  runTargets,
  history,
  menu,
  dialogs,
}: {
  readonly task: ScheduledTask;
  readonly environmentId: EnvironmentId;
  readonly everyMachine: boolean;
  readonly canOperate: boolean;
  readonly commands: ReturnType<typeof useScheduledTaskCommands>;
  readonly runTargets: ReadonlyArray<RunTarget>;
  /** Null when no machine keeps run history; `environmentIds` limits a shared task's history. */
  readonly history: { readonly environmentIds?: ReadonlyArray<EnvironmentId> } | null;
  readonly menu: ReactNode;
  readonly dialogs?: ReactNode;
}) {
  const [runsOpen, setRunsOpen] = useState(false);
  const disabled = commands.busy || !canOperate;
  const runnable = runTargets.filter((target) => target.canRun);
  const runDisabled = commands.busy || runnable.length === 0;
  const runLabel = t("Run {name} now", { name: task.title });
  const toggleLabel = task.enabled
    ? everyMachine
      ? t("Pause {name} on every machine", { name: task.title })
      : t("Pause {name}", { name: task.title })
    : everyMachine
      ? t("Resume {name} on every machine", { name: task.title })
      : t("Resume {name}", { name: task.title });
  const historyLabel = t("Run history for {name}", { name: task.title });
  return (
    <div className="flex items-center gap-0.5">
      {runTargets.length === 1 ? (
        <Button
          size="icon-sm"
          variant="ghost"
          disabled={runDisabled}
          aria-label={runLabel}
          title={runLabel}
          onClick={() => void commands.runNow(runTargets[0]!.environmentId, runTargets[0]!.task)}
        >
          <PlayIcon className="size-4" />
        </Button>
      ) : runTargets.length > 1 ? (
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost"
                disabled={runDisabled}
                aria-label={runLabel}
                title={runLabel}
              />
            }
          >
            <PlayIcon className="size-4" />
          </MenuTrigger>
          <MenuPopup align="end">
            {runTargets.map((target) => (
              <MenuItem
                key={target.environmentId}
                disabled={!target.canRun}
                onClick={() => void commands.runNow(target.environmentId, target.task)}
              >
                {target.canRun
                  ? t("Run on {machine}", { machine: target.label })
                  : t("Run on {machine} (read-only)", { machine: target.label })}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      ) : null}
      <Button
        size="icon-sm"
        variant="ghost"
        disabled={disabled}
        aria-label={toggleLabel}
        title={toggleLabel}
        onClick={() => void commands.toggleEnabled(environmentId, task)}
      >
        {task.enabled ? <PauseIcon className="size-4" /> : <CirclePlayIcon className="size-4" />}
      </Button>
      {history ? (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={historyLabel}
          title={historyLabel}
          onClick={() => setRunsOpen(true)}
        >
          <HistoryIcon className="size-4" />
        </Button>
      ) : null}
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={disabled}
              aria-label={t("Actions for {name}", { name: task.title })}
            />
          }
        >
          <MoreHorizontalIcon className="size-4" />
        </MenuTrigger>
        <MenuPopup align="end">{menu}</MenuPopup>
      </Menu>
      {runsOpen && history ? (
        <ScheduledTaskRunsDialog
          environmentId={environmentId}
          {...(history.environmentIds ? { environmentIds: history.environmentIds } : {})}
          task={task}
          onClose={() => setRunsOpen(false)}
        />
      ) : null}
      {dialogs}
    </div>
  );
}

function LocalTaskRow({
  environmentId,
  task,
  timeZone,
  actions,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly timeZone?: string | undefined;
  readonly actions: ScheduledTaskActions;
}) {
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const { environments } = useEnvironments();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const commands = useScheduledTaskCommands();
  const [deliveriesOpen, setDeliveriesOpen] = useState(false);
  const isWebhook = task.schedule.type === "webhook";
  const offersRunHistory =
    environments.find((entry) => entry.environmentId === environmentId)?.serverConfig?.environment
      .capabilities.scheduledTaskRunHistory === true;
  const setPlacement = useSetScheduledTaskPlacement();
  const sharedHolders = useAtomValue(
    sharedScheduledTaskSnapshotsAtom(
      environmentIdsKey(
        task.shared
          ? environments
              .filter(
                (entry) =>
                  entry.connection.phase === "connected" && supportsSharedScheduledTasks(entry),
              )
              .map((entry) => entry.environmentId)
          : [],
      ),
    ),
  ).flatMap((snapshot) =>
    snapshot.tasks.some((candidate) => candidate.id === task.id) ? [snapshot.environmentId] : [],
  );
  const labelOf = (id: EnvironmentId) => {
    const entry = environments.find((candidate) => candidate.environmentId === id);
    return entry ? settingsScopeEnvironmentLabel(entry, environments) : id;
  };
  return (
    <tr className="border-t border-border/50 first:border-t-0">
      <td className={CELL}>
        <TaskStatusBadge status={scheduledTaskRowStatus([task])} />
      </td>
      <TaskNameCell task={task}>
        {task.threadId !== null && scheduledTaskThreadMode(task) !== "new_thread" ? (
          <div className="mt-1 text-xs text-muted-foreground">
            <ScheduledTaskThreadLink environmentId={environmentId} threadId={task.threadId} />
          </div>
        ) : null}
      </TaskNameCell>
      <td className={CELL}>
        <div className="flex flex-col items-start gap-1.5 text-xs">
          <MachineBadge environmentId={environmentId} />
          <ScheduledTaskProject environmentId={environmentId} projectId={task.projectId} />
          {task.shared ? <SharedTaskStatus environmentId={environmentId} task={task} /> : null}
        </div>
      </td>
      <td className={cn(CELL, "text-xs")}>
        <div className="text-foreground">
          {scheduleLabel(task.schedule, timestampFormat, timeZone, task.nextRunAt)}
        </div>
        <div className="text-muted-foreground">
          <TaskNextRun task={task} />
        </div>
      </td>
      <td className={CELL}>
        <LastResult environmentId={environmentId} task={task} />
      </td>
      <td className={CELL}>
        <TaskRowActions
          task={task}
          environmentId={environmentId}
          everyMachine={Boolean(task.shared)}
          canOperate={canOperate}
          commands={commands}
          runTargets={
            isWebhook
              ? []
              : [{ environmentId, task, label: labelOf(environmentId), canRun: canOperate }]
          }
          history={offersRunHistory ? {} : null}
          dialogs={
            deliveriesOpen ? (
              <WebhookDeliveriesDialog
                environmentId={environmentId}
                task={task}
                onClose={() => setDeliveriesOpen(false)}
              />
            ) : null
          }
          menu={
            <>
              <MenuItem onClick={() => actions.onEdit(environmentId, task)}>
                <PencilIcon />
                {t("Edit")}
              </MenuItem>
              {actions.onDuplicate ? (
                <MenuItem onClick={() => actions.onDuplicate?.(environmentId, task)}>
                  <CopyPlusIcon />
                  {t("Duplicate")}
                </MenuItem>
              ) : null}
              {canMoveTask(actions, environmentId, task) ? (
                <MenuItem onClick={() => actions.onMove(environmentId, task)}>
                  <ArrowRightLeftIcon />
                  {t("Move to another machine")}
                </MenuItem>
              ) : null}
              <ScheduledTaskFolderMenu target={{ kind: "local", environmentId, task }} />
              {isWebhook ? (
                <MenuItem onClick={() => setDeliveriesOpen(true)}>
                  <InboxIcon />
                  {t("Deliveries")}
                </MenuItem>
              ) : null}
              {supportsScheduledTaskPlacement(task) ? (
                <MenuSub>
                  <MenuSubTrigger>
                    <PinIcon />
                    {t("Show in")}
                  </MenuSubTrigger>
                  <MenuSubPopup>
                    <ScheduledTaskPlacementRadioGroup
                      tasks={[task]}
                      onChange={(placement) => void setPlacement(environmentId, [task], placement)}
                    />
                  </MenuSubPopup>
                </MenuSub>
              ) : null}
              <MenuSeparator />
              <MenuItem
                variant="destructive"
                onClick={() =>
                  void commands.deleteTask(
                    environmentId,
                    task,
                    [...new Set([environmentId, ...sharedHolders])].map(labelOf),
                  )
                }
              >
                <Trash2Icon />
                {task.shared ? t("Delete on every machine") : t("Delete")}
              </MenuItem>
            </>
          }
        />
      </td>
    </tr>
  );
}

/**
 * A shared task once, however many machines hold it. Edits, pausing and deleting go to the
 * newest copy and reach the others by sync; running and history are per machine.
 */
function SharedTaskTableRow({
  group,
  actions,
}: {
  readonly group: SharedScheduledTaskGroup;
  readonly actions: ScheduledTaskActions;
}) {
  const { environmentId, task } = group.primary;
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const { environments } = useEnvironments();
  const view = useSharedTaskView(task);
  const commands = useScheduledTaskCommands();
  const setPlacement = useSetScheduledTaskPlacement();
  const rank = (id: EnvironmentId) => {
    const index = view.order.indexOf(id);
    return index < 0 ? view.order.length : index;
  };
  const copies = view.oneMachine
    ? group.copies.toSorted((left, right) => rank(left.environmentId) - rank(right.environmentId))
    : group.copies;
  const runPermissions = useAtomValue(
    runPermissionsAtom(environmentIdsKey(copies.map((copy) => copy.environmentId))),
  );
  const unsynced = view.sharingIds.filter(
    (id) => !view.excluded.includes(id) && !copies.some((copy) => copy.environmentId === id),
  );
  const historyIds = copies.flatMap((copy) =>
    environments.find((entry) => entry.environmentId === copy.environmentId)?.serverConfig
      ?.environment.capabilities.scheduledTaskRunHistory === true
      ? [copy.environmentId]
      : [],
  );
  const placeable = copies.filter((copy) => supportsScheduledTaskPlacement(copy.task));
  const warnings = [
    ...new Set([
      ...view.linkWarnings,
      ...copies.flatMap((copy) => copyWarnings(view, copy.environmentId, copy.task)),
      ...view.syncWarnings(),
    ]),
  ];
  const named = copies.length > 1;
  const machineName = (id: EnvironmentId) => (
    <span className="font-medium text-foreground">{view.labelOf(id)}: </span>
  );
  return (
    <tr className="border-t border-border/50 first:border-t-0">
      <td className={CELL}>
        <TaskStatusBadge status={scheduledTaskRowStatus(copies.map((copy) => copy.task))} />
      </td>
      <TaskNameCell task={task} />
      <td className={CELL}>
        <div className="flex flex-col items-start gap-1.5 text-xs">
          <ul aria-label={t("Machines")} className="flex max-w-full flex-wrap gap-1">
            {copies.map((copy) => (
              <li key={copy.environmentId} className="min-w-0 max-w-full">
                <MachineBadge environmentId={copy.environmentId} />
              </li>
            ))}
            {unsynced.map((id) => (
              <li key={id} className="min-w-0 max-w-full">
                <Badge variant="warning" className="max-w-full">
                  <span className="truncate">
                    {t("{machine} · Not synced yet", { machine: view.labelOf(id) })}
                  </span>
                </Badge>
              </li>
            ))}
          </ul>
          <ScheduledTaskProject environmentId={environmentId} projectId={task.projectId} />
          <SharedTaskBadge view={view} warn={warnings.length > 0} />
          <TaskWarnings warnings={warnings} />
        </div>
      </td>
      <td className={cn(CELL, "text-xs")}>
        <div className="text-foreground">
          {task.enabled
            ? scheduleLabel(task.schedule)
            : t("{schedule} · paused", { schedule: scheduleLabel(task.schedule) })}
        </div>
        <ul className="space-y-0.5 text-muted-foreground">
          {copies.map((copy) => (
            <li key={copy.environmentId}>
              {named ? machineName(copy.environmentId) : null}
              <TaskNextRun task={copy.task} />
            </li>
          ))}
        </ul>
      </td>
      <td className={CELL}>
        <ul className="space-y-2">
          {copies.map((copy) => (
            <li key={copy.environmentId} className="text-xs">
              {named ? machineName(copy.environmentId) : null}
              <LastResult
                environmentId={copy.environmentId}
                task={copy.task}
                decision={lastOneMachineDecisionLabel(view, copy.environmentId, copy.task)}
              />
            </li>
          ))}
        </ul>
      </td>
      <td className={CELL}>
        <TaskRowActions
          task={task}
          environmentId={environmentId}
          everyMachine
          canOperate={canOperate}
          commands={commands}
          runTargets={copies.map((copy, index) => ({
            environmentId: copy.environmentId,
            task: copy.task,
            label: view.labelOf(copy.environmentId),
            canRun: runPermissions[index] === true,
          }))}
          history={historyIds.length > 0 ? { environmentIds: historyIds } : null}
          menu={
            <>
              <MenuItem onClick={() => actions.onEdit(environmentId, task)}>
                <PencilIcon />
                {t("Edit")}
              </MenuItem>
              {actions.onDuplicate ? (
                <MenuItem onClick={() => actions.onDuplicate?.(environmentId, task)}>
                  <CopyPlusIcon />
                  {t("Duplicate")}
                </MenuItem>
              ) : null}
              <ScheduledTaskFolderMenu target={{ kind: "shared", group }} />
              {placeable.length > 0 ? (
                <MenuSub>
                  <MenuSubTrigger>
                    <PinIcon />
                    {t("Show in")}
                  </MenuSubTrigger>
                  <MenuSubPopup>
                    <ScheduledTaskPlacementRadioGroup
                      tasks={placeable.map((copy) => copy.task)}
                      onChange={(placement) =>
                        void Promise.all(
                          placeable.map((copy) =>
                            setPlacement(copy.environmentId, [copy.task], placement),
                          ),
                        )
                      }
                    />
                  </MenuSubPopup>
                </MenuSub>
              ) : null}
              <MenuSeparator />
              <MenuItem
                variant="destructive"
                onClick={() =>
                  void commands.deleteTask(
                    environmentId,
                    task,
                    [
                      ...new Set([...copies.map((copy) => copy.environmentId), ...view.holders]),
                    ].map(view.labelOf),
                  )
                }
              >
                <Trash2Icon />
                {t("Delete on every machine")}
              </MenuItem>
            </>
          }
        />
      </td>
    </tr>
  );
}

/**
 * Every task as one row, whichever machine holds it. The table scrolls inside its own container
 * at narrow widths, so the page itself never scrolls sideways.
 */
export function ScheduledTasksTable({
  items,
  label,
  timeZoneOf,
  actions,
}: {
  readonly items: ReadonlyArray<ScheduledTaskListItem>;
  /** Names the table for assistive technology. */
  readonly label: string;
  readonly timeZoneOf: (environmentId: EnvironmentId) => string | undefined;
  readonly actions: ScheduledTaskActions;
}) {
  return (
    <div
      role="region"
      aria-label={label}
      tabIndex={0}
      className="overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
    >
      <table aria-label={label} className="w-full min-w-[62rem] table-fixed text-left text-sm">
        <TableColumns />
        <thead className="border-b border-border/50 bg-muted/30 text-xs text-muted-foreground">
          <tr>
            {[
              t("Status"),
              t("Task"),
              t("Machines"),
              t("Schedule"),
              t("Last result"),
              t("Actions"),
            ].map((heading) => (
              <th key={heading} scope="col" className="px-3 py-2 text-left font-medium">
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {items.map((item) =>
            item.kind === "shared" ? (
              <SharedTaskTableRow
                key={`shared:${item.group.primary.task.id}`}
                group={item.group}
                actions={actions}
              />
            ) : (
              <LocalTaskRow
                key={`local:${item.environmentId}:${item.task.id}`}
                environmentId={item.environmentId}
                task={item.task}
                timeZone={timeZoneOf(item.environmentId)}
                actions={actions}
              />
            ),
          )}
        </tbody>
      </table>
    </div>
  );
}

const SKELETON_ROWS = [0, 1] as const;

/** The table's own columns with empty rows, so the data replaces them without moving the page. */
export function ScheduledTasksTableSkeleton() {
  return (
    <div role="status" aria-label={t("Loading scheduled tasks…")} className="overflow-x-auto">
      <table aria-hidden className="w-full min-w-[62rem] table-fixed">
        <TableColumns />
        <tbody>
          {SKELETON_ROWS.map((row) => (
            <tr key={row} className="border-t border-border/50 first:border-t-0">
              {COLUMNS.map((column) => (
                <td key={column.id} className={CELL}>
                  <Skeleton
                    shape="pill"
                    className={column.id === "task" ? "h-10 w-48" : "h-5 w-20"}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ScheduledTaskThreadLink({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const ref = scopeThreadRef(environmentId, threadId);
  const title = useQuietThreadShell(ref)?.title.trim();
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(ref)}
      className="max-w-64 truncate underline underline-offset-2 hover:text-foreground"
    >
      {title || t("Open thread")}
    </Link>
  );
}

function WebhookDeliveriesDialog({
  environmentId,
  task,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly onClose: () => void;
}) {
  const deliveriesQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTaskWebhookDeliveries({
      environmentId,
      input: { id: task.id, acceptAnyOutcome: true },
    }),
  );
  const [selectedId, setSelectedId] = useState<ScheduledTaskWebhookDeliverySummary["id"] | null>(
    null,
  );
  const selectedQuery = useEnvironmentQuery(
    selectedId === null
      ? null
      : serverEnvironment.scheduledTaskWebhookDelivery({
          environmentId,
          input: { id: task.id, deliveryId: selectedId, acceptAnyOutcome: true },
        }),
  );
  const deliveries = deliveriesQuery.data?.deliveries ?? null;
  const selected = selectedQuery.data?.delivery ?? null;
  const error = selectedId === null ? deliveriesQuery.error : selectedQuery.error;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("Deliveries · {name}", { name: task.title })}</DialogTitle>
          <DialogDescription>{t("Recent requests to this task's webhook URL.")}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {error ? <p className="text-sm text-destructive-foreground">{error}</p> : null}
          {selectedId !== null && selected === null && selectedQuery.error === null ? (
            <p className="text-sm text-muted-foreground" role="status">
              {t("Loading delivery…")}
            </p>
          ) : selected ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <Badge
                  variant={deliveryOutcomeVariant(
                    selected.pendingWindow ? "coalesced" : selected.outcome,
                  )}
                >
                  {webhookDeliveryLabel(selected)}
                </Badge>
                <span>
                  {selected.method} · <ScheduledRelativeLabel value={selected.receivedAt} />
                </span>
                {selected.signatureVerified ? (
                  <span className="text-muted-foreground">{t("Signature verified")}</span>
                ) : null}
              </div>
              {selected.error ? (
                <p
                  className={
                    selected.outcome === "filtered"
                      ? "text-sm text-muted-foreground"
                      : "text-sm text-destructive-foreground"
                  }
                >
                  {selected.error}
                </p>
              ) : null}
              <DeliveryBlock
                title={selected.pendingWindow ? t("Scheduled run") : t("Prompt sent to the agent")}
              >
                {selected.renderedPrompt ??
                  (selected.pendingWindow
                    ? t("Run scheduled when the window closes; no run started yet.")
                    : t("No run was started for this request."))}
              </DeliveryBlock>
              {selected.missingFields.length > 0 ? (
                <p className="text-sm text-muted-foreground">
                  {t("Empty placeholders: {names}", { names: selected.missingFields.join(", ") })}
                </p>
              ) : null}
              <DeliveryBlock title={t("Headers")}>
                {Object.entries(selected.headers)
                  .map(([name, value]) => `${name}: ${value}`)
                  .join("\n")}
              </DeliveryBlock>
              {selected.query ? (
                <DeliveryBlock title={t("Query")}>{selected.query}</DeliveryBlock>
              ) : null}
              <DeliveryBlock title={selected.bodyTruncated ? t("Body (truncated)") : t("Body")}>
                {selected.body || t("(empty)")}
              </DeliveryBlock>
            </div>
          ) : selectedId !== null ? null : deliveries === null ? (
            <p className="text-sm text-muted-foreground" role="status">
              {t("Loading deliveries…")}
            </p>
          ) : deliveries.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("No requests yet.")}</p>
          ) : (
            <ul className="divide-y divide-border">
              {deliveries.map((delivery) => (
                <li key={delivery.id}>
                  <button
                    type="button"
                    className="flex w-full flex-wrap items-center gap-2 py-2 text-left text-sm hover:bg-accent/40"
                    onClick={() => setSelectedId(delivery.id)}
                  >
                    <Badge
                      variant={deliveryOutcomeVariant(
                        delivery.pendingWindow ? "coalesced" : delivery.outcome,
                      )}
                    >
                      {webhookDeliveryLabel(delivery)}
                    </Badge>
                    <span>{delivery.method}</span>
                    <span className="text-muted-foreground">
                      <ScheduledRelativeLabel value={delivery.receivedAt} />
                    </span>
                    {delivery.outcome === "filtered" && delivery.error ? (
                      <span className="text-muted-foreground">{delivery.error}</span>
                    ) : null}
                    {delivery.missingFields.length > 0 ? (
                      <span className="text-muted-foreground">
                        {tn(
                          delivery.missingFields.length,
                          "{count} empty placeholder",
                          "{count} empty placeholders",
                        )}
                      </span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </DialogPanel>
        <DialogFooter>
          {selectedId !== null ? (
            <Button variant="outline" size="sm" onClick={() => setSelectedId(null)}>
              {t("Back")}
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              disabled={deliveriesQuery.isPending}
              onClick={deliveriesQuery.refresh}
            >
              {t("Refresh")}
            </Button>
          )}
          <DialogClose render={<Button size="sm" />}>{t("Done")}</DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function DeliveryBlock({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <Label>{title}</Label>
      <pre className="max-h-64 overflow-auto rounded-md bg-muted p-2 text-xs whitespace-pre-wrap break-all">
        {children}
      </pre>
    </div>
  );
}
