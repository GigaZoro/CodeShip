import { FolderIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import type {
  EnvironmentId,
  EnvironmentMachineKind,
  ScheduledTask,
  ScheduledTaskFailingCheck,
  ScheduledTaskNoWorkSkip,
} from "@t3tools/contracts";
import { RUN_CONDITION_FAILING_STREAK } from "@t3tools/contracts";
import {
  failedCheckReason,
  shownNoWorkSkip,
} from "@t3tools/client-runtime/scheduled-task-run-condition";

import { t, tx } from "~/i18n";
import { cn } from "../../lib/utils";
import { formatRelativeTime, formatUpcomingTimestamp } from "../../timestampFormat";
import { useClientSettings } from "../../hooks/useSettings";
import { Link } from "@tanstack/react-router";
import { useNowMinute } from "../../hooks/useNowMinute";
import { buildThreadRouteParams } from "../../threadRoutes";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { pinnedTaskRunThreadId } from "@t3tools/client-runtime/scheduled-task-pins";
import { isFailingScheduledTask } from "@t3tools/client-runtime/scheduled-task-attention";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { scheduleLabel } from "./scheduledTasksSettings.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** formatRelativeTime handles only the past; upcoming runs need future labels. */
function relativeLabel(value: string | null, nowMs: number): string {
  if (!value) return t("Not scheduled");
  const diffMs = new Date(value).getTime() - nowMs;
  if (diffMs <= 0) {
    const relative = formatRelativeTime(value, nowMs);
    if (!relative) return t("Not scheduled");
    return relative.suffix ? `${relative.value} ${relative.suffix}` : relative.value;
  }
  const minutes = Math.ceil(diffMs / 60_000);
  if (minutes < 2) return t("in under a minute");
  if (minutes < 60) return t("in {minutes}m", { minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t("in {hours}h", { hours });
  return t("in {days}d", { days: Math.round(hours / 24) });
}

// Use the label's minute tick because the compiler caches render-time Date.now() on the timestamp.
export function ScheduledRelativeLabel(props: { value: string | null }) {
  const nowMinute = useNowMinute();
  return relativeLabel(props.value, Date.parse(`${nowMinute}:00.000Z`));
}

function UpcomingTime(props: { value: string }) {
  const nowMinute = useNowMinute();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (
    <time dateTime={props.value}>
      {formatUpcomingTimestamp(props.value, timestampFormat, Date.parse(`${nowMinute}:00.000Z`))}
    </time>
  );
}

/** What holds or comes next for a task on its machine. */
export function TaskNextRun({
  task,
}: {
  readonly task: Pick<ScheduledTask, "blockedByPolicy" | "enabled" | "schedule" | "nextRunAt">;
}) {
  if (task.blockedByPolicy !== undefined) return task.blockedByPolicy;
  if (!task.enabled) return t("Paused");
  if (task.schedule.type === "webhook") return t("Listening");
  if (!task.nextRunAt) return t("Not scheduled");
  return tx("Next run {when} ({time})", {
    when: <ScheduledRelativeLabel value={task.nextRunAt} />,
    time: <UpcomingTime value={task.nextRunAt} />,
  });
}

/** The last run, linked to its thread on the machine that ran it. */
export function TaskLastRun({
  environmentId,
  task,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
}) {
  if (!task.lastRunAt || task.lastRunStatus === "running") return null;
  const label = tx("Last run {when}", { when: <ScheduledRelativeLabel value={task.lastRunAt} /> });
  // A run that failed before it had a thread leaves an older run's thread recorded.
  const threadId = task.lastRunStatus === "succeeded" ? pinnedTaskRunThreadId(task) : null;
  if (threadId === null) return <span>{label}</span>;
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(scopeThreadRef(environmentId, threadId))}
      className="underline underline-offset-2 hover:text-foreground"
    >
      {label}
    </Link>
  );
}

/** The sentence for an occurrence a task's check skipped, without a tooltip of its own. */
export function NoWorkSkipSentence({ skip }: { readonly skip: ScheduledTaskNoWorkSkip }) {
  const reason = skip.reason?.trim() ?? "";
  const when = <ScheduledRelativeLabel value={skip.at} />;
  return reason === ""
    ? tx("Skipped {when}", { when })
    : tx("Skipped {when}: {reason}", { when, reason });
}

/** The occurrence a task's check skipped. There is no chat to open, so it is never a link. */
export function TaskNoWorkSkip({
  task,
  className = "min-w-0 max-w-full truncate",
}: {
  readonly task: Pick<ScheduledTask, "lastNoWorkSkip" | "lastRunAt">;
  readonly className?: string;
}) {
  const skip = shownNoWorkSkip(task);
  if (skip === null) return null;
  const text = <NoWorkSkipSentence skip={skip} />;
  return (
    <SharedTooltipTrigger
      render={<span tabIndex={0} className={className} />}
      side="top"
      label={text}
    >
      {text}
    </SharedTooltipTrigger>
  );
}

/** The sentence for a run condition whose last checks all failed, without a tooltip of its own. */
export function FailingCheckSentence({ failing }: { readonly failing: ScheduledTaskFailingCheck }) {
  const count = String(RUN_CONDITION_FAILING_STREAK);
  const reason = failedCheckReason(failing.check);
  const when = <ScheduledRelativeLabel value={failing.at} />;
  return reason === null
    ? tx("The last {count} checks failed, latest {when}", { count, when })
    : tx("The last {count} checks failed, latest {when}: {reason}", { count, when, reason });
}

/** A run condition that keeps failing. Each of those runs started anyway, so nothing else shows it. */
export function TaskFailingCheck({ task }: { readonly task: Pick<ScheduledTask, "failingCheck"> }) {
  const failing = task.failingCheck ?? null;
  if (failing === null) return null;
  const text = <FailingCheckSentence failing={failing} />;
  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-warning-foreground"
        />
      }
      side="top"
      label={text}
    >
      <TriangleAlertIcon aria-hidden className="size-3 shrink-0" />
      <span className="min-w-0 truncate">{text}</span>
    </SharedTooltipTrigger>
  );
}

export function TaskFailureRatio({ task }: { readonly task: ScheduledTask }) {
  const outcomes = task.recentRunCounts?.outcomes;
  if (outcomes === undefined) return null;
  const total = Object.values(outcomes).reduce((sum, count) => sum + count, 0);
  if (total === 0) return null;
  return (
    <span>
      {t("Last 7 days: {failed}/{total} failed", { failed: outcomes.failed ?? 0, total })}
    </span>
  );
}

export function RunStatusBadge({
  task,
}: {
  readonly task: Pick<
    ScheduledTask,
    "lastRunStatus" | "lastOccurrenceSkippedWithError" | "lastActualRunFailed"
  >;
}) {
  // The row's own "failed" can come from a held-occurrence skip, which is not a failed run.
  if (
    !isFailingScheduledTask(task) &&
    (task.lastOccurrenceSkippedWithError || task.lastRunStatus === "failed")
  ) {
    return <Badge variant="warning">{t("Skipped with an error")}</Badge>;
  }
  if (task.lastRunStatus === "never") return null;
  return (
    <Badge variant={statusVariant(task.lastRunStatus)}>{runStatusLabel(task.lastRunStatus)}</Badge>
  );
}

/** Run errors are full cause traces, so they keep two lines until asked for more. */
export function RunError({ error }: { readonly error: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <span className="flex basis-full flex-col items-start gap-1">
      <span
        className={cn(
          "whitespace-pre-wrap break-words text-destructive-foreground",
          !expanded && "line-clamp-2",
        )}
      >
        {error}
      </span>
      {error.length > 160 || error.includes("\n") ? (
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? t("Show less") : t("Show full error")}
        </Button>
      ) : null}
    </span>
  );
}

export function TaskWarnings({ warnings }: { readonly warnings: ReadonlyArray<string> }) {
  if (warnings.length === 0) return null;
  return (
    <ul className="flex basis-full flex-col gap-0.5 text-warning-foreground">
      {warnings.map((warning) => (
        <li key={warning} className="flex items-start gap-1.5">
          <TriangleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
          <span className="min-w-0 break-words">{warning}</span>
        </li>
      ))}
    </ul>
  );
}

/** The schedule and what holds or comes next: the policy blocking it, the next run, or paused. */
export function ScheduledTaskScheduleLine(props: { task: ScheduledTask }) {
  const { task } = props;
  const schedule = scheduleLabel(task.schedule);
  if (task.blockedByPolicy !== undefined) {
    return t("{schedule} · {policy}", { schedule, policy: task.blockedByPolicy });
  }
  if (task.enabled && task.nextRunAt !== null) {
    return tx("{schedule} · next {when} ({time})", {
      schedule,
      when: <ScheduledRelativeLabel value={task.nextRunAt} />,
      time: <UpcomingTime value={task.nextRunAt} />,
    });
  }
  return task.enabled ? schedule : t("{schedule} · paused", { schedule });
}

function runStatusLabel(status: ScheduledTask["lastRunStatus"]) {
  switch (status) {
    case "failed":
      return t("failed");
    case "succeeded":
      return t("succeeded");
    case "running":
      return t("running");
    default:
      return status;
  }
}

function statusVariant(status: ScheduledTask["lastRunStatus"]) {
  if (status === "failed") return "error";
  if (status === "succeeded") return "success";
  if (status === "running") return "info";
  return "outline";
}

export function TaskMachineLabel({
  kind,
  label,
}: {
  readonly kind: EnvironmentMachineKind;
  readonly label: string;
}) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1 font-medium text-foreground">
      <EnvironmentMachineIcon aria-hidden kind={kind} className="size-3.5 shrink-0" />
      <span className="sr-only">{t("Runs on {machine}", { machine: label })}</span>
      <span aria-hidden className="truncate">
        {label}
      </span>
    </span>
  );
}

export function TaskProjectLabel({ name }: { readonly name: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <FolderIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="sr-only">{t("Project: {value}", { value: name })}</span>
      <span aria-hidden className="truncate">
        {name}
      </span>
    </span>
  );
}
