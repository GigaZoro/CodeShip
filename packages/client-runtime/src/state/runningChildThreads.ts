import type {
  EnvironmentId,
  OrchestrationV2ThreadShell,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import {
  backgroundTaskHoldsCompletion,
  backgroundWorkHoldsCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import { t, tn } from "@t3tools/shared/i18n";

import { chatParentRef } from "../chatOrigin.ts";

import { threadKey } from "./entities.ts";
import { formatSubagentDisplayTitle } from "./subagentDisplay.ts";

/** A child chat that still has work going, as its parent's row lists it. */
export interface RunningChildThread {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
}

/** Running children by their parent's `threadKey`. */
export type RunningChildIndex = ReadonlyMap<string, ReadonlyArray<RunningChildThread>>;

export const EMPTY_RUNNING_CHILD_INDEX: RunningChildIndex = new Map();
export const EMPTY_RUNNING_CHILDREN: ReadonlyArray<RunningChildThread> = Object.freeze([]);
export const EMPTY_HELD_CHILD_KEYS: ReadonlySet<string> = new Set();

const ACTIVE_RUN_STATUSES: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/**
 * The chat a thread was started from: its origin parent (delegator, launcher or forked run),
 * else its lineage parent or root, which is how subagents and side chats point back.
 */
function childThreadParentRef(
  environmentId: EnvironmentId,
  thread: Pick<
    OrchestrationV2ThreadShell,
    "id" | "delegatedFrom" | "launchedFrom" | "lineage" | "forkedFrom"
  >,
): ScopedThreadRef | null {
  const origin = chatParentRef({
    environmentId,
    id: thread.id,
    delegatedFrom: thread.delegatedFrom ?? null,
    launchedFrom: thread.launchedFrom ?? null,
    forkedFrom: thread.forkedFrom,
  });
  if (origin !== null) return origin;
  const lineageParent = thread.lineage.parentThreadId ?? thread.lineage.rootThreadId;
  return lineageParent === thread.id ? null : { environmentId, threadId: lineageParent };
}

/** A request the run stops for; auth refreshes resolve themselves and async questions do not block. */
function blocksOnRequest(
  thread: Pick<OrchestrationV2ThreadShell, "status" | "pendingRuntimeRequest">,
): boolean {
  const request = thread.pendingRuntimeRequest;
  return (
    request !== null &&
    thread.status !== "failed" &&
    request.kind !== "auth_refresh" &&
    request.blocking !== false
  );
}

/**
 * Work is still going: a run is active, it asks for an approval or an answer, or it waits on
 * background work it started. A subset of `isLiveSubagentShell`, so trimmed shells keep it.
 */
function isRunningChildThread(
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "archivedAt"
    | "deletedAt"
    | "activityRunStatus"
    | "status"
    | "pendingRuntimeRequest"
    | "pendingBackgroundTasks"
  >,
): boolean {
  if (thread.archivedAt !== null || thread.deletedAt !== null) return false;
  return (
    (thread.activityRunStatus ?? null) !== null ||
    ACTIVE_RUN_STATUSES.has(thread.status) ||
    blocksOnRequest(thread) ||
    (thread.status !== "failed" &&
      backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []))
  );
}

/** One environment's running children, keyed by their parent, which may live elsewhere. */
export function collectRunningChildThreads(
  environmentId: EnvironmentId,
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): RunningChildIndex {
  let byParent: Map<string, RunningChildThread[]> | undefined;
  for (const thread of threads) {
    if (!isRunningChildThread(thread)) continue;
    const parent = childThreadParentRef(environmentId, thread);
    if (parent === null) continue;
    byParent ??= new Map();
    const title =
      thread.lineage.relationshipToParent === "subagent"
        ? formatSubagentDisplayTitle(thread.title)
        : thread.title;
    const child = { environmentId, threadId: thread.id, title };
    const key = threadKey(parent);
    const siblings = byParent.get(key);
    if (siblings) siblings.push(child);
    else byParent.set(key, [child]);
  }
  return byParent ?? EMPTY_RUNNING_CHILD_INDEX;
}

/**
 * Children their parent's run waits on, by the child's `threadKey`. "Waiting on N" already counts
 * them, so the running-children cue leaves them out.
 */
export function collectHeldChildKeys(
  environmentId: EnvironmentId,
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlySet<string> {
  let held: Set<string> | undefined;
  for (const thread of threads) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    for (const task of thread.pendingBackgroundTasks ?? []) {
      if (task.kind !== "subagent" || !backgroundTaskHoldsCompletion(task)) continue;
      const child =
        task.remoteChild ??
        (task.childThreadId === undefined
          ? undefined
          : { environmentId, threadId: task.childThreadId });
      if (child === undefined) continue;
      held ??= new Set();
      held.add(threadKey(child));
    }
  }
  return held ?? EMPTY_HELD_CHILD_KEYS;
}

/** Every environment's running children by parent, minus those a parent already holds. */
export function mergeRunningChildIndexes(
  indexes: Iterable<RunningChildIndex>,
  heldChildKeys: Iterable<ReadonlySet<string>>,
): RunningChildIndex {
  const held = [...heldChildKeys].filter((keys) => keys.size > 0);
  const isHeld = (child: RunningChildThread) => held.some((keys) => keys.has(threadKey(child)));
  let merged: Map<string, RunningChildThread[]> | undefined;
  for (const index of indexes) {
    for (const [parentKey, children] of index) {
      const running = held.length === 0 ? children : children.filter((child) => !isHeld(child));
      if (running.length === 0) continue;
      merged ??= new Map();
      const siblings = merged.get(parentKey);
      if (siblings) siblings.push(...running);
      else merged.set(parentKey, [...running]);
    }
  }
  return merged ?? EMPTY_RUNNING_CHILD_INDEX;
}

export function runningChildThreadsEqual(
  left: ReadonlyArray<RunningChildThread>,
  right: ReadonlyArray<RunningChildThread>,
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (child, index) =>
        child.environmentId === right[index]!.environmentId &&
        child.threadId === right[index]!.threadId &&
        child.title === right[index]!.title,
    )
  );
}

export function runningChildIndexesEqual(
  left: RunningChildIndex,
  right: RunningChildIndex,
): boolean {
  if (left.size !== right.size) return false;
  for (const [parentKey, children] of left) {
    const other = right.get(parentKey);
    if (other === undefined || !runningChildThreadsEqual(children, other)) return false;
  }
  return true;
}

export function heldChildKeysEqual(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((key) => right.has(key));
}

/** The row chip's words, after its "↳" glyph. */
export function runningChildrenChipLabel(count: number): string {
  return t("{count} running", { count });
}

/** What screen readers and the hover card say about the chip. */
export function runningChildrenSummary(count: number): string {
  return tn(count, "{count} child chat running", "{count} child chats running");
}
