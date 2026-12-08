import type { NodeId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

/**
 * A delegation's work key is its parent thread and `scopeKey`. The parent's newest task for a key
 * is the work's current epoch: while it runs, delegating the key again hands it back, and a task
 * that starts once it stopped replaces every earlier one, so no recovery resumes them.
 */
type KeyedTask = Pick<
  OrchestrationV2Subagent,
  "id" | "origin" | "scopeKey" | "status" | "replacedByTaskId"
>;

type SupersessionTask = KeyedTask & Pick<OrchestrationV2Subagent, "startedAt">;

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

/**
 * The later task for `task`'s `scopeKey` that superseded it, from its stored `replacedByTaskId`
 * or, for pre-upgrade records created before that field existed, from the parent's same-key
 * history.
 */
export function supersedingTaskId<Task extends SupersessionTask>(
  tasks: ReadonlyArray<Task>,
  task: Task,
): NodeId | undefined {
  if (task.replacedByTaskId !== undefined) return task.replacedByTaskId;
  if (task.origin !== "app_owned" || task.scopeKey === undefined) return undefined;
  const taskStartedAt = task.startedAt === null ? null : DateTime.toEpochMillis(task.startedAt);
  const taskActive = isOrchestrationV2WorkActive(task.status);
  return tasks.find((other) => {
    if (
      other.id === task.id ||
      other.origin !== "app_owned" ||
      other.scopeKey !== task.scopeKey ||
      other.replacedByTaskId === task.id
    ) {
      return false;
    }
    if (!taskActive && isOrchestrationV2WorkActive(other.status)) return true;
    if (other.startedAt === null) return false;
    return taskStartedAt === null || DateTime.toEpochMillis(other.startedAt) > taskStartedAt;
  })?.id;
}
