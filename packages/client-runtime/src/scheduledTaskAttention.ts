import type { ScheduledTask } from "@t3tools/contracts";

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
