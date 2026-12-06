import type { ScheduledTask } from "@t3tools/contracts";

type TaskAttention = Pick<
  ScheduledTask,
  "enabled" | "lastRunStatus" | "lastOccurrenceSkippedWithError" | "nextRunAt"
>;

export function isFailingScheduledTask(
  task: Pick<TaskAttention, "lastRunStatus" | "lastOccurrenceSkippedWithError">,
): boolean {
  return task.lastRunStatus === "failed" && !task.lastOccurrenceSkippedWithError;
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
