import type { LinkedScheduledTask, ScheduledTask } from "@t3tools/contracts";

type TaskAttention = Pick<
  ScheduledTask,
  | "enabled"
  | "lastRunStatus"
  | "lastOccurrenceSkippedWithError"
  | "lastActualRunFailed"
  | "nextRunAt"
>;

/** A real run failed; a later skip, with or without its own error, does not hide it. */
export function isFailingScheduledTask(
  task: Pick<TaskAttention, "lastRunStatus" | "lastActualRunFailed">,
): boolean {
  // Older servers send only the row's status.
  return task.lastActualRunFailed ?? task.lastRunStatus === "failed";
}

export function scheduledTaskAttentionRank(task: TaskAttention): number {
  if (isFailingScheduledTask(task)) return 0;
  if (task.lastOccurrenceSkippedWithError) return 1;
  if (task.lastRunStatus === "running") return 2;
  return task.enabled ? 3 : 4;
}

/** The most urgent copy sets a shared row's position. Equal ranks keep their input order. */
export function sortTasksForAttention<T>(
  rows: ReadonlyArray<T>,
  tasksOf: (row: T) => ReadonlyArray<TaskAttention>,
): T[] {
  return rows
    .map((row) => {
      let rank = Infinity;
      let nextRun = Infinity;
      for (const task of tasksOf(row)) {
        const taskRank = scheduledTaskAttentionRank(task);
        if (taskRank < rank) {
          rank = taskRank;
          nextRun = Infinity;
        }
        if (taskRank === rank && taskRank === 3 && task.nextRunAt !== null) {
          nextRun = Math.min(nextRun, Date.parse(task.nextRunAt));
        }
      }
      return { row, rank, nextRun };
    })
    .sort((left, right) => left.rank - right.rank || left.nextRun - right.nextRun)
    .map(({ row }) => row);
}

/**
 * Orders containers (folders) by their most urgent task only. Unlike a task row, a folder has no
 * single next run, so equal ranks keep the input order and the folder order stays predictable.
 */
export function orderByMostUrgentTask<T>(
  rows: ReadonlyArray<T>,
  tasksOf: (row: T) => ReadonlyArray<TaskAttention>,
): T[] {
  return rows
    .map((row) => ({
      row,
      rank: Math.min(Infinity, ...tasksOf(row).map(scheduledTaskAttentionRank)),
    }))
    .sort((left, right) => (left.rank === right.rank ? 0 : left.rank < right.rank ? -1 : 1))
    .map(({ row }) => row);
}

const LATE_GRACE_MS = 60_000;
type HealthTask = Pick<
  ScheduledTask,
  | "enabled"
  | "schedule"
  | "lastRunAt"
  | "lastRunStatus"
  | "lastNoWorkSkip"
  | "runCheckStartedAt"
  | "lastActualRunFailed"
  | "failingCheck"
  | "runSummary"
> &
  Pick<LinkedScheduledTask, "createdAt"> &
  Partial<Pick<LinkedScheduledTask, "nextRunAt">> & {
    /** A linked machine's last successful read. Only live tasks age between updates. */
    readonly snapshotAt?: string | null;
  };

export function scheduledTaskHealth(task: HealthTask, nowMs: number) {
  const { schedule, runSummary } = task;
  // Older machines only report no-work skips. A held skip can leave "failed" on the task row.
  const skippedAt = task.lastNoWorkSkip?.at;
  const skipped =
    skippedAt != null && (!task.lastRunAt || Date.parse(skippedAt) > Date.parse(task.lastRunAt));
  const history = runSummary?.outcomes;
  // An older linked server can send the dispatch as successful after the same turn failed.
  // Only correct that occurrence. A newer skip or a recovered continuation has its own result.
  const staleDispatch =
    runSummary?.lastWorkedAt === undefined &&
    history?.[0] === "succeeded" &&
    task.lastRunAt != null &&
    runSummary?.latestAt === task.lastRunAt &&
    isFailingScheduledTask(task);
  const latest = staleDispatch
    ? "failed"
    : (history?.[0] ?? (skipped ? "skipped" : task.lastRunStatus));
  const heartbeat =
    runSummary?.latestAt ?? (skipped ? skippedAt : task.lastRunAt) ?? task.createdAt;
  const asOf = task.snapshotAt == null ? nowMs : Date.parse(task.snapshotAt);
  const inProgress =
    task.runCheckStartedAt != null || task.lastRunStatus === "running" || latest === "running";
  const overdue =
    schedule.type === "fixed_time" && task.nextRunAt != null
      ? // The scheduler already accounts for the machine's time zone, weekdays and DST.
        asOf - Date.parse(task.nextRunAt) > LATE_GRACE_MS
      : schedule.type === "interval" &&
        heartbeat != null &&
        asOf - Date.parse(heartbeat) > 2 * schedule.everyMs + LATE_GRACE_MS;
  const failed = runSummary?.outcomes.length
    ? latest === "failed"
    : !skipped && isFailingScheduledTask(task);
  const state = !task.enabled
    ? "paused"
    : task.failingCheck != null || failed
      ? "down"
      : overdue && !inProgress
        ? "late"
        : latest === "unknown" || (latest === "succeeded" && !inProgress)
          ? "unknown"
          : "up";
  return {
    state,
    lastWorkedAt: runSummary?.lastWorkedAt ?? null,
    outcomes: staleDispatch
      ? ["failed", ...history.slice(1)]
      : (history ?? (latest === "never" ? [] : [latest])),
  } as const;
}

export function allScheduledTasksUp(tasks: readonly HealthTask[], nowMs: number) {
  return tasks.length > 0 && tasks.every((task) => scheduledTaskHealth(task, nowMs).state === "up");
}
