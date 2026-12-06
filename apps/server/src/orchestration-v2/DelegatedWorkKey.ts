import type { NodeId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";

/**
 * A delegation's work key is its parent thread and `scopeKey`. The parent's newest task for a key
 * is the work's current epoch: while it runs, delegating the key again hands it back, and a task
 * that starts once it stopped replaces every earlier one, so no recovery resumes them.
 */
type KeyedTask = Pick<
  OrchestrationV2Subagent,
  "id" | "origin" | "scopeKey" | "status" | "replacedByTaskId"
>;

/** The task already doing the work `scopeKey` names, which a new delegation of it gets back. */
export function runningTaskForScopeKey<Task extends KeyedTask>(
  tasks: ReadonlyArray<Task>,
  scopeKey: string,
): Task | undefined {
  return tasks.find(
    (task) =>
      task.origin === "app_owned" &&
      task.scopeKey === scopeKey &&
      isOrchestrationV2WorkActive(task.status),
  );
}

/** The parent's earlier tasks for `scopeKey` that the new task `taskId` replaces. */
export function tasksReplacedBy<Task extends KeyedTask>(
  tasks: ReadonlyArray<Task>,
  scopeKey: string,
  taskId: NodeId,
): ReadonlyArray<Task> {
  return tasks.filter(
    (task) =>
      task.id !== taskId &&
      task.origin === "app_owned" &&
      task.scopeKey === scopeKey &&
      task.replacedByTaskId === undefined &&
      !isOrchestrationV2WorkActive(task.status),
  );
}
