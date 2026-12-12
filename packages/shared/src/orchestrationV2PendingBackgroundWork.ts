import { RunId, TurnItemId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2TaskCommand,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";
import * as Predicate from "effect/Predicate";

import { resolveT3McpToolId } from "./t3McpToolPresentation.ts";

const BACKGROUND_TURN_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "command_execution",
  "dynamic_tool",
  "subagent",
]);

// Plans and text streams can stay open across tool calls without executing work.
const EXECUTION_TURN_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  ...BACKGROUND_TURN_ITEM_TYPES,
  "file_change",
  "file_search",
  "web_search",
  "compaction",
]);

/** Tool calls, subagents and compactions: the turn items that do work while they run. */
export const executionTurnItemTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  ...EXECUTION_TURN_ITEM_TYPES,
];

export function isExecutionTurnItemType(type: OrchestrationV2TurnItem["type"]): boolean {
  return EXECUTION_TURN_ITEM_TYPES.has(type);
}

// waiting is completed work awaiting checkpoints; exclude rolled_back entirely because provider threads are not run-tied.
const SETTLED_FOR_BACKGROUND_WAIT_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "cancelled",
  "completed",
  "failed",
  "interrupted",
  "waiting",
]);

export type PendingBackgroundWorkTask = OrchestrationV2PendingBackgroundTask;

export function turnItemUpdateCanEndBackgroundWork(
  item: Pick<OrchestrationV2TurnItem, "type" | "status">,
): boolean {
  return BACKGROUND_TURN_ITEM_TYPES.has(item.type) && !isOrchestrationV2WorkActive(item.status);
}

/**
 * A turn item as far as a thread wait reads it, so a client's structure items, which leave out
 * the streamed text, qualify too.
 */
type ThreadWaitTurnItem =
  | Pick<
      Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>,
      "runId" | "type" | "status" | "toolName" | "input"
    >
  | Pick<
      Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>,
      "runId" | "type" | "status" | "origin"
    >
  | Pick<
      Exclude<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" | "subagent" }>,
      "runId" | "type" | "status"
    >;

/**
 * A `t3_thread_wait`, or a `delegate_task` that blocks until its child finishes. The awaited
 * thread runs its own turns, so this call only waits; it is not work of its own.
 */
export function waitsOnAnotherThread(item: ThreadWaitTurnItem): boolean {
  if (item.type !== "dynamic_tool") return false;
  const tool = resolveT3McpToolId(item.toolName);
  return (
    tool === "t3_thread_wait" ||
    (tool === "delegate_task" &&
      Predicate.isObject(item.input) &&
      Reflect.get(item.input, "mode") === "wait")
  );
}

export function deriveBlockedOnThreadWait(input: {
  readonly activeRun: Pick<OrchestrationV2Run, "id" | "status"> | null;
  readonly turnItems: ReadonlyArray<ThreadWaitTurnItem>;
}): boolean {
  if (input.activeRun?.status !== "running") return false;
  let hasWait = false;
  for (const item of input.turnItems) {
    if (
      item.runId !== input.activeRun.id ||
      !EXECUTION_TURN_ITEM_TYPES.has(item.type) ||
      (item.status !== "running" && item.status !== "waiting") ||
      // App-owned rows track the child, including the child a blocking delegate is waiting for.
      (item.type === "subagent" && item.origin === "app_owned")
    ) {
      continue;
    }
    if (!waitsOnAnotherThread(item)) return false;
    hasWait = true;
  }
  return hasWait;
}

/** A provider instance's background subagent outlives its run and still calls tools. */
export function hasPendingBackgroundSubagent(
  tasks: ReadonlyArray<PendingBackgroundWorkTask> | undefined,
  providerInstanceId: OrchestrationV2ProviderThread["providerInstanceId"] | undefined,
): boolean {
  return (
    tasks?.some(
      (task) => task.kind === "subagent" && task.providerInstanceId === providerInstanceId,
    ) ?? false
  );
}

export function backgroundWorkHoldsCompletion(
  tasks: ReadonlyArray<Pick<PendingBackgroundWorkTask, "kind" | "awaited">>,
): boolean {
  return tasks.some((task) => backgroundTaskHoldsCompletion(task));
}

const CHILD_RUN_ACTIVE_STATUSES: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

// A result is offered to its agent within moments; a bound keeps one that never arrives from
// holding its chat active for good.
const TASK_RESULT_DELIVERY_GRACE_MS = 10 * 60 * 1_000;

/**
 * A finished task's result lands before the run that hands it to the agent is requested, so in
 * between the chat looks idle, and settling it then reopens it a moment later.
 */
export function taskResultAwaitsDelivery(
  landedAt: DateTime.Utc | null | undefined,
  nowMs: number,
): boolean {
  return (
    landedAt != null && nowMs - DateTime.toEpochMillis(landedAt) < TASK_RESULT_DELIVERY_GRACE_MS
  );
}

export function isTerminalDelegatedTaskStatus(status: OrchestrationV2Subagent["status"]): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

/** A finished delegated task or command whose result its agent has not been handed yet. */
export function taskResultUndelivered(
  task: Pick<OrchestrationV2Subagent, "status" | "completionDelivery" | "updatedAt">,
  nowMs: number,
): boolean {
  const state = task.completionDelivery?.state;
  return (
    isTerminalDelegatedTaskStatus(task.status) &&
    (state === "pending" || state === "claimed") &&
    taskResultAwaitsDelivery(task.updatedAt, nowMs)
  );
}

/** What deciding whether a child chat still works reads from its shell, on the server or a client. */
export interface RunningChildThreadInput {
  readonly archivedAt: unknown;
  readonly deletedAt: unknown;
  readonly activityRunStatus?: OrchestrationV2ThreadShell["activityRunStatus"] | undefined;
  readonly status: OrchestrationV2ThreadShell["status"];
  readonly pendingRuntimeRequest: Pick<
    NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>,
    "kind" | "blocking"
  > | null;
  readonly pendingBackgroundTasks?:
    | ReadonlyArray<Pick<PendingBackgroundWorkTask, "kind" | "awaited">>
    | undefined;
}

/** A request the run stops for; auth refreshes resolve themselves and async questions do not block. */
function blocksOnRequest(thread: RunningChildThreadInput): boolean {
  const request = thread.pendingRuntimeRequest;
  return (
    request !== null &&
    thread.status !== "failed" &&
    request.kind !== "auth_refresh" &&
    request.blocking !== false
  );
}

/**
 * A child chat's work is still going: a run is active, it asks for an approval or an answer, or
 * it waits on background work it started. A subset of `isLiveSubagentShell`, so trimmed shells
 * keep it.
 */
export function isRunningChildThread(thread: RunningChildThreadInput): boolean {
  if (thread.archivedAt !== null || thread.deletedAt !== null) return false;
  return (
    (thread.activityRunStatus ?? null) !== null ||
    CHILD_RUN_ACTIVE_STATUSES.has(thread.status) ||
    blocksOnRequest(thread) ||
    (thread.status !== "failed" &&
      backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []))
  );
}

/** Whether the run waits on this task, as against work it started and left running. */
export function backgroundTaskHoldsCompletion(
  task: Pick<PendingBackgroundWorkTask, "kind" | "awaited">,
): boolean {
  return task.awaited === true || backgroundWorkKindHoldsCompletion(task.kind);
}

// Commands and monitors are as often a dev server or its watchdog as a wait, so they hold
// only when marked awaited, as a pull request watch and a `t3_command_run` command are.
function backgroundWorkKindHoldsCompletion(kind: PendingBackgroundWorkTask["kind"]): boolean {
  switch (kind) {
    case "command":
    case "monitor":
      return false;
    case "subagent":
    case "background_task":
      return true;
  }
}

const PULL_REQUEST_WATCH_TASK_ID = "pull-request-watch:";

/** A watched pull request survives provider session restarts. */
export const isPullRequestWatchTask = (task: Pick<PendingBackgroundWorkTask, "taskId">) =>
  task.taskId.startsWith(PULL_REQUEST_WATCH_TASK_ID);

/**
 * A monitor wakes the agent once per line, so a progress wake run's completion waits for the
 * monitor to end. A pull request watch wakes only on news and holds while its checks run.
 */
export function monitorHoldsWakeCompletion(
  thread: Pick<OrchestrationV2ThreadShell, "latestRunBackgroundWake" | "pendingBackgroundTasks">,
): boolean {
  return (
    thread.latestRunBackgroundWake === true &&
    (thread.pendingBackgroundTasks ?? []).some(
      (task) => task.kind === "monitor" && !isPullRequestWatchTask(task),
    )
  );
}

type PendingBackgroundWorkRun = Pick<OrchestrationV2Run, "id" | "ordinal" | "status">;

type PendingBackgroundWorkPullRequest = Pick<
  ThreadPullRequestLink,
  "host" | "repository" | "number" | "url" | "source" | "watch"
> & {
  readonly snapshot: Pick<NonNullable<ThreadPullRequestLink["snapshot"]>, "state"> | null;
};

type PendingBackgroundWorkProviderThread = Pick<
  OrchestrationV2ProviderThread,
  "id" | "pendingBackgroundTasks"
> &
  Partial<Pick<OrchestrationV2ProviderThread, "providerInstanceId" | "appThreadId">>;

type PendingBackgroundWorkTurnItem = {
  readonly threadId?: ThreadId;
  readonly id: OrchestrationV2TurnItem["id"] | string;
  readonly type: OrchestrationV2TurnItem["type"];
  readonly status: OrchestrationV2TurnItem["status"];
  readonly title: string | null;
  /** Shell readers join the owner, even when its provider thread belongs to a child app thread. */
  readonly owningProviderInstanceId?: OrchestrationV2ProviderThread["providerInstanceId"];
  readonly runId?: OrchestrationV2Run["id"] | string | null;
  readonly nativeItemRef?: {
    readonly nativeId: string | null;
  } | null;
  readonly input?: unknown;
  readonly monitor?: boolean | undefined;
  readonly prompt?: string | undefined;
  readonly childThreadId?: ThreadId | null | undefined;
  readonly remoteChild?:
    | Pick<OrchestrationV2RemoteTaskChild, "environmentId" | "threadId" | "label">
    | undefined;
  readonly command?: OrchestrationV2TaskCommand | undefined;
  readonly startedAt?: OrchestrationV2TurnItem["startedAt"];
};

function isLatestRunSettledForBackgroundWait(
  latestRun: PendingBackgroundWorkRun | null | undefined,
): boolean {
  if (latestRun === undefined || latestRun === null) {
    return false;
  }
  return SETTLED_FOR_BACKGROUND_WAIT_RUN_STATUSES.has(latestRun.status);
}

function isPersistentDynamicToolInput(input: unknown): boolean {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return false;
  }
  return Reflect.get(input, "persistent") === true;
}

function descriptionFromTurnItem(item: PendingBackgroundWorkTurnItem): string | undefined {
  if (typeof item.title === "string" && item.title.trim().length > 0) {
    return item.title.trim();
  }
  if (item.type === "command_execution" && typeof item.input === "string") {
    const command = item.input.trim();
    return command.length > 0 ? command : undefined;
  }
  if (item.type === "dynamic_tool") {
    const toolName = Reflect.get(item, "toolName");
    if (typeof toolName === "string" && toolName.trim().length > 0) {
      return toolName.trim();
    }
  }
  if (item.type === "subagent" && typeof item.prompt === "string") {
    const prompt = item.prompt.trim();
    return prompt.length > 0 ? prompt : undefined;
  }
  return undefined;
}

function pendingTaskFromTurnItem(
  taskId: string,
  item: PendingBackgroundWorkTurnItem,
): PendingBackgroundWorkTask {
  const description = descriptionFromTurnItem(item);
  const named = {
    taskId,
    ...backgroundItemIdentity(item),
    ...(description === undefined ? {} : { description }),
  };
  switch (item.type) {
    case "subagent":
      // The chat waits on a `t3_command_run` command; CodeShip runs it, not a subagent.
      if (item.command !== undefined)
        return {
          ...named,
          kind: "command",
          awaited: true,
        };
      return {
        ...named,
        kind: "subagent",
        ...(item.owningProviderInstanceId === undefined
          ? {}
          : { providerInstanceId: item.owningProviderInstanceId }),
        ...(item.childThreadId == null ? {} : { childThreadId: item.childThreadId }),
        ...(item.remoteChild === undefined
          ? {}
          : {
              remoteChild: {
                environmentId: item.remoteChild.environmentId,
                threadId: item.remoteChild.threadId,
                label: item.remoteChild.label,
              },
            }),
      };
    case "command_execution":
      return { ...named, kind: item.monitor === true ? "monitor" : "command" };
    default:
      return { ...named, kind: "background_task" };
  }
}

function nativeTaskIdFromTurnItem(item: PendingBackgroundWorkTurnItem): string {
  const nativeId = item.nativeItemRef?.nativeId;
  if (typeof nativeId === "string" && nativeId.length > 0) {
    return nativeId;
  }
  return String(item.id);
}

function backgroundItemIdentity(item: PendingBackgroundWorkTurnItem) {
  return {
    itemId: TurnItemId.make(item.id),
    ...(item.threadId === undefined ? {} : { sourceThreadId: item.threadId }),
    ...(item.runId == null ? {} : { runId: RunId.make(item.runId) }),
    ...(item.startedAt == null ? {} : { startedAt: item.startedAt }),
  };
}

function childKey(task: Pick<PendingBackgroundWorkTurnItem, "remoteChild" | "childThreadId">) {
  const remote = task.remoteChild;
  return remote
    ? JSON.stringify([remote.environmentId, remote.threadId])
    : task.childThreadId == null
      ? undefined
      : JSON.stringify([null, task.childThreadId]);
}

export function backgroundWorkTaskKey(task: PendingBackgroundWorkTask) {
  return JSON.stringify([
    task.kind,
    task.sourceThreadId,
    task.runId,
    task.itemId,
    task.itemId === undefined ? (task.nativeItemId ?? task.taskId) : undefined,
    task.kind === "subagent" ? childKey(task) : undefined,
  ]);
}

function matchesTaskKind(task: PendingBackgroundWorkTask, item: PendingBackgroundWorkTurnItem) {
  switch (task.kind) {
    case "command":
      return (
        (item.type === "command_execution" && !item.monitor) ||
        (item.type === "subagent" && item.command !== undefined)
      );
    case "monitor":
      return item.type === "command_execution" && item.monitor === true;
    case "subagent":
      return (
        item.type === "subagent" &&
        item.command === undefined &&
        (childKey(task) === undefined || childKey(task) === childKey(item))
      );
    case "background_task":
      // Older provider rosters predate the distinction between generic tools and agents.
      return item.type === "dynamic_tool" || (item.type === "subagent" && !item.command);
  }
}

/** Search one environment's projection. A stale explicit reference must never fall through
 * to an unrelated native ID, which a provider can reuse in a different run or thread. */
export function resolvePendingBackgroundItem<Item extends PendingBackgroundWorkTurnItem>(
  task: PendingBackgroundWorkTask,
  items: ReadonlyArray<Item>,
  ownerThreadId: ThreadId | undefined,
): Item | undefined {
  if (isPullRequestWatchTask(task)) return undefined;
  const source = task.sourceThreadId ?? ownerThreadId;
  let match: Item | undefined;
  for (const item of items) {
    if (source !== undefined && item.threadId !== source) continue;
    if (task.runId !== undefined && item.runId !== task.runId) continue;
    const sameId =
      task.itemId !== undefined
        ? item.id === task.itemId
        : task.nativeItemId !== undefined
          ? item.nativeItemRef?.nativeId === task.nativeItemId
          : nativeTaskIdFromTurnItem(item) === task.taskId;
    if (!sameId || !matchesTaskKind(task, item)) continue;
    if (match !== undefined) return undefined;
    match = item;
  }
  return match;
}

/** Items Stop ends, without the pending list's settled-run gate. */
export function pendingBackgroundTurnItems<Item extends PendingBackgroundWorkTurnItem>(input: {
  readonly turnItems: ReadonlyArray<Item>;
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
}): ReadonlyArray<Item> {
  const rolledBackRunIds = new Set(
    (input.runs ?? []).filter((run) => run.status === "rolled_back").map((run) => String(run.id)),
  );
  return input.turnItems.filter(
    (item) =>
      BACKGROUND_TURN_ITEM_TYPES.has(item.type) &&
      isOrchestrationV2WorkActive(item.status) &&
      !(item.type === "dynamic_tool" && isPersistentDynamicToolInput(item.input)) &&
      (item.runId === undefined ||
        item.runId === null ||
        !rolledBackRunIds.has(String(item.runId))),
  );
}

export function derivePendingBackgroundWork(input: {
  readonly latestRun: PendingBackgroundWorkRun | null | undefined;
  readonly providerThreads: ReadonlyArray<PendingBackgroundWorkProviderThread>;
  readonly turnItems: ReadonlyArray<PendingBackgroundWorkTurnItem>;
  readonly activeProviderThreadId?: string | null;
  readonly hasActiveRun?: boolean;
  /**
   * Without a latest run, count what the thread still runs as background work, as for a finished
   * provider-native subagent, whose turns ran on its parent's run.
   */
  readonly holdsWorkWithoutRun?: boolean;
  /** Excludes rolled-back runs; optional only when the caller already filtered them, as SQL shell reads do. */
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
  readonly pullRequests?: ReadonlyArray<PendingBackgroundWorkPullRequest> | undefined;
}): ReadonlyArray<PendingBackgroundWorkTask> {
  const hasActiveRun =
    input.hasActiveRun ??
    input.runs?.some(
      (run) => run.status === "preparing" || run.status === "starting" || run.status === "running",
    ) ??
    false;
  if (hasActiveRun) {
    return [];
  }
  if (input.latestRun == null) {
    if (input.holdsWorkWithoutRun !== true) return pullRequestWatchTasks(input.pullRequests);
  } else if (!isLatestRunSettledForBackgroundWait(input.latestRun)) {
    return [];
  }

  const pending = new Map<string, PendingBackgroundWorkTask>();
  const items = pendingBackgroundTurnItems(input);
  const represented = new Set<PendingBackgroundWorkTurnItem>();

  const providerThreads =
    input.activeProviderThreadId === undefined || input.activeProviderThreadId === null
      ? input.providerThreads
      : input.providerThreads.filter((thread) => thread.id === input.activeProviderThreadId);

  for (const providerThread of providerThreads) {
    for (const task of providerThread.pendingBackgroundTasks ?? []) {
      if (!task.taskId) continue;
      const item = resolvePendingBackgroundItem(
        task,
        items,
        providerThread.appThreadId ?? undefined,
      );
      if (item && represented.has(item)) continue;
      if (item) represented.add(item);
      const { description: rawDescription, ...named } = task;
      const description = rawDescription?.trim();
      const enriched = {
        ...(item ? backgroundItemIdentity(item) : {}),
        ...named,
        ...(task.kind === "subagent"
          ? { providerInstanceId: providerThread.providerInstanceId }
          : {}),
        ...(description ? { description } : {}),
      };
      const key = backgroundWorkTaskKey(enriched);
      if (!pending.has(key)) pending.set(key, enriched);
    }
  }

  for (const item of items) {
    if (represented.has(item)) continue;
    const task = pendingTaskFromTurnItem(nativeTaskIdFromTurnItem(item), item);
    pending.set(backgroundWorkTaskKey(task), task);
  }

  for (const task of pullRequestWatchTasks(input.pullRequests))
    pending.set(backgroundWorkTaskKey(task), task);

  // Follow-up tasks can share a child thread; the pending list counts agents, not messages.
  const children = new Set<string>();
  return Array.from(pending.values()).filter((task) => {
    const key = task.kind === "subagent" ? childKey(task) : undefined;
    if (key === undefined) return true;
    if (children.has(key)) return false;
    children.add(key);
    return true;
  });
}

function pullRequestWatchTasks(
  pullRequests: ReadonlyArray<PendingBackgroundWorkPullRequest> | undefined,
): Array<PendingBackgroundWorkTask> {
  return (pullRequests ?? []).flatMap((link) =>
    link.watch === undefined || link.source === "stack-dismissed"
      ? []
      : [
          {
            // Links store their normalized identity, and this id only has to be unique within the
            // thread, so it reads those fields instead of parsing the URL.
            taskId: `${PULL_REQUEST_WATCH_TASK_ID}${link.host.toLowerCase()}/${link.repository.toLowerCase()}#${link.number}`,
            description: `Watching pull request #${link.number}`,
            kind: "monitor" as const,
            // Once every check finished, a person moves the PR next: the watch stays on but holds
            // nothing, unless the agent said it acts on the PR itself. A merged PR's watch holds
            // until its read wakes the agent, so settling on merge waits.
            ...(link.watch.checksPending === false &&
            link.watch.until !== "merged" &&
            link.snapshot?.state !== "merged"
              ? {}
              : { awaited: true as const }),
          },
        ],
  );
}
