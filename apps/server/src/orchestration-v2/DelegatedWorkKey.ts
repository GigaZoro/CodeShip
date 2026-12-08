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
  "id" | "origin" | "scopeKey" | "status" | "replacedByTaskId" | "startedAt"
> & {
  readonly childThreadId?: OrchestrationV2Subagent["childThreadId"];
};

function compareStartedAt(a: DateTime.Utc | null, b: DateTime.Utc | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return DateTime.toEpochMillis(a) - DateTime.toEpochMillis(b);
}

/**
 * Genuine keyed delegations for `scopeKey`. Pre-upgrade follow-ups spread `...original` and
 * inherited `scopeKey` onto a later row sharing the original's non-null `childThreadId`; keeping
 * only the earliest row per `childThreadId` excludes those follow-ups from keyed epochs.
 */
function keyedDelegations<Task extends KeyedTask>(
  tasks: ReadonlyArray<Task>,
  scopeKey: string,
): ReadonlyArray<Task> {
  const candidates = tasks.filter(
    (task) => task.origin === "app_owned" && task.scopeKey === scopeKey,
  );
  const earliestForChild = new Map<string, Task>();
  for (const task of candidates) {
    const childId = task.childThreadId;
    if (childId === undefined || childId === null) continue;
    const current = earliestForChild.get(childId);
    const order = current === undefined ? -1 : compareStartedAt(task.startedAt, current.startedAt);
    if (current === undefined || order < 0 || (order === 0 && task.id < current.id)) {
      earliestForChild.set(childId, task);
    }
  }
  return candidates.filter((task) => {
    const childId = task.childThreadId;
    return (
      childId === undefined || childId === null || earliestForChild.get(childId)?.id === task.id
    );
  });
}

/** The task already doing the work `scopeKey` names, which a new delegation of it gets back. */
export function runningTaskForScopeKey<Task extends KeyedTask>(
  tasks: ReadonlyArray<Task>,
  scopeKey: string,
): Task | undefined {
  return keyedDelegations(tasks, scopeKey).find((task) => isOrchestrationV2WorkActive(task.status));
}

/** The parent's earlier tasks for `scopeKey` that the new task `taskId` replaces. */
export function tasksReplacedBy<Task extends KeyedTask>(
  tasks: ReadonlyArray<Task>,
  scopeKey: string,
  taskId: NodeId,
): ReadonlyArray<Task> {
  return keyedDelegations(tasks, scopeKey).filter(
    (task) =>
      task.id !== taskId &&
      task.replacedByTaskId === undefined &&
      !isOrchestrationV2WorkActive(task.status),
  );
}

/**
 * The later task for `task`'s `scopeKey` that superseded it, from its stored `replacedByTaskId`
 * or, for pre-upgrade records created before that field existed, from the parent's same-key
 * history ordered strictly by `(isActive, startedAt)`.
 */
export function supersedingTaskId<Task extends KeyedTask>(
  tasks: ReadonlyArray<Task>,
  task: Task,
): NodeId | undefined {
  if (task.replacedByTaskId !== undefined) return task.replacedByTaskId;
  if (task.origin !== "app_owned" || task.scopeKey === undefined) return undefined;
  const delegations = keyedDelegations(tasks, task.scopeKey);
  if (
    tasks.some((entry) => entry.id === task.id) &&
    !delegations.some((entry) => entry.id === task.id)
  ) {
    return undefined;
  }
  const taskActive = isOrchestrationV2WorkActive(task.status);
  return delegations.find((other) => {
    if (other.id === task.id || other.replacedByTaskId === task.id) return false;
    const otherActive = isOrchestrationV2WorkActive(other.status);
    if (taskActive !== otherActive) return otherActive;
    return compareStartedAt(other.startedAt, task.startedAt) > 0;
  })?.id;
}
