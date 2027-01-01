import type { EnvironmentId, ScheduledTask } from "@t3tools/contracts";
import { isFailingScheduledTask } from "@t3tools/client-runtime/scheduled-task-attention";
import { getFormattingLocale, t } from "~/i18n";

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

/** What the copy on `environmentId` did with the task's last occurrence, for a one-machine task. */
export function lastOneMachineDecisionLabel(
  view: {
    readonly oneMachine: boolean;
    readonly labelOf: (environmentId: EnvironmentId) => string;
  },
  environmentId: EnvironmentId,
  task: Pick<ScheduledTask, "lastOneMachineDecision">,
): string | null {
  const decision = view.oneMachine ? task.lastOneMachineDecision : null;
  if (!decision) return null;
  const time = new Date(decision.at).toLocaleString(getFormattingLocale());
  if (decision.unconfirmed === true) {
    return t("Skipped {time}: too few machines answered to confirm it", { time });
  }
  if (decision.ranOn === null) {
    return t("{machine} ran it last, at {time}", { machine: view.labelOf(environmentId), time });
  }
  const machine = view.labelOf(decision.ranOn);
  if (decision.otherVersion === true) {
    return t(
      "Skipped {time}: {machine} runs another version of T3.CodeShip. Update both machines.",
      { time, machine },
    );
  }
  switch (decision.outcome) {
    case "unknown":
      return t("Skipped {time}: {machine} took it, but was not seen running it", { time, machine });
    case "no_work":
      return t("Skipped {time}: {machine} found no work", { time, machine });
    case "ran":
    case undefined:
      return t("Skipped {time}: {machine} ran it", { time, machine });
  }
}
