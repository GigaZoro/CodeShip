import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import { deriveThreadActivityRun } from "@t3tools/client-runtime/state/thread-execution";
import { isOrchestrationV2TerminalRunStatus } from "@t3tools/contracts";

/**
 * The to-do list the agent keeps for the run it is on, as the server keeps it in full: the last
 * one not superseded. A queued follow-up does not hide it, and an earlier run's list would read
 * as current work, so none.
 */
export function resolveThreadTaskList(projection: ThreadStructure) {
  const run = deriveThreadActivityRun(projection);
  if (run === null) return null;
  const plan = projection.plans.findLast(
    (candidate) =>
      candidate.kind === "todo_list" &&
      candidate.status !== "superseded" &&
      candidate.runId === run.runId,
  );
  if (plan?.kind !== "todo_list" || plan.steps.length === 0) return null;
  const historical = isOrchestrationV2TerminalRunStatus(run.status);
  return {
    historical,
    steps: historical
      ? plan.steps.map((step) =>
          step.status === "running" ? { ...step, status: "unfinished" as const } : step,
        )
      : plan.steps,
    completed: plan.steps.filter((step) => step.status === "completed").length,
  };
}
