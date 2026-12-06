import type { ScheduledTask } from "@t3tools/contracts";
import { isFailingScheduledTask } from "@t3tools/client-runtime/scheduled-task-attention";

export type ScheduledTaskRowStatus = "failing" | "running" | "paused" | "active";

/**
 * The one state a table row shows for a task and all its copies. Failing wins so a shared task
 * with a single failed copy is never hidden behind a healthy one, matching the Failing preset.
 */
export function scheduledTaskRowStatus(
  copies: ReadonlyArray<Pick<ScheduledTask, "enabled" | "lastRunStatus" | "lastActualRunFailed">>,
): ScheduledTaskRowStatus {
  if (copies.some(isFailingScheduledTask)) return "failing";
  if (copies.some((copy) => copy.lastRunStatus === "running")) return "running";
  if (copies.every((copy) => !copy.enabled)) return "paused";
  return "active";
}
