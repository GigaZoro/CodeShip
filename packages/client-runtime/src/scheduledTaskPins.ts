import {
  compareScheduledTaskSharedRevisions,
  type EnvironmentId,
  type ScheduledTask,
  type ScheduledTaskNoWorkSkip,
  type ScheduledTaskPlacement,
} from "@t3tools/contracts";

import { getFormattingLocale, msg, t, type Message } from "@t3tools/shared/i18n";
import { scheduledTaskHealth, sortTasksForAttention } from "./scheduledTaskAttention.ts";
import { noWorkSkipText, shownNoWorkSkip } from "./scheduledTaskRunCondition.ts";
import { planPinnedReorder } from "./state/threadSort.ts";
import {
  THREAD_STATUS_DISPLAY,
  type ThreadStatus,
  type ThreadStatusTone,
} from "./state/threadStatus.ts";

export type PinnedTaskStatus =
  | "starting"
  | "working"
  | "approval"
  | "input"
  | "request"
  | "failed"
  | "limited"
  | "blocked"
  | "check"
  | "paused"
  | "idle";

/** The run thread as each client's thread list already classifies it. */
export interface PinnedTaskRunThread {
  readonly status: ThreadStatus;
  readonly runtimeStatus: string | null;
}

/** What a pinned task is doing now: its dispatch first, then the thread its last run used. */
export function resolvePinnedTaskStatus(
  task: Pick<ScheduledTask, "enabled" | "lastRunStatus" | "blockedByPolicy" | "failingCheck">,
  runThread: PinnedTaskRunThread | null,
): PinnedTaskStatus {
  if (task.lastRunStatus === "running") return "starting";
  const threadStatus = runThread?.status ?? null;
  // "waiting" also covers a finished turn whose session idles; only a running one is still working.
  if (
    threadStatus === "working" ||
    (threadStatus === "waiting" && runThread?.runtimeStatus === "running")
  ) {
    return "working";
  }
  if (
    threadStatus === "approval" ||
    threadStatus === "input" ||
    threadStatus === "request" ||
    threadStatus === "limited"
  ) {
    return threadStatus;
  }
  if (task.lastRunStatus === "failed" || threadStatus === "failed") return "failed";
  if (!task.enabled) return "paused";
  if (task.blockedByPolicy !== undefined) return "blocked";
  return task.failingCheck != null ? "check" : "idle";
}

/** The most pressing first: what needs the person, then what broke, then what runs. */
const PINNED_STATUS_SEVERITY = [
  "approval",
  "input",
  "request",
  "failed",
  "blocked",
  "limited",
  "check",
  "starting",
  "working",
  "paused",
] as const satisfies ReadonlyArray<Exclude<PinnedTaskStatus, "idle">>;

const PINNED_ONLY_STATUS_DISPLAY = {
  blocked: { label: msg("Blocked"), tone: "attention" },
  check: { label: msg("Check failing"), tone: "attention" },
} as const satisfies Record<
  Exclude<PinnedTaskStatus, keyof typeof THREAD_STATUS_DISPLAY | "idle">,
  { readonly label: Message; readonly tone: ThreadStatusTone }
>;

function pinnedTaskStatusDisplay(status: Exclude<PinnedTaskStatus, "idle">) {
  return status === "blocked" || status === "check"
    ? PINNED_ONLY_STATUS_DISPLAY[status]
    : THREAD_STATUS_DISPLAY[status];
}

/** The short word a pinned task row shows for a status. */
function pinnedTaskStatusText(status: Exclude<PinnedTaskStatus, "idle">): string {
  return t(pinnedTaskStatusDisplay(status).label);
}

/** The colour family a pinned task row paints a status in. */
export function pinnedTaskStatusTone(status: Exclude<PinnedTaskStatus, "idle">): ThreadStatusTone {
  return pinnedTaskStatusDisplay(status).tone;
}

/** One logical task: a shared task's copies share its id, while a local task is its machine's own. */
export function scheduledTaskLogicalKey(
  environmentId: EnvironmentId,
  task: Pick<ScheduledTask, "id" | "shared">,
): string {
  return task.shared != null ? `shared:${task.id}` : `${environmentId}:${task.id}`;
}

/** The thread a pinned task opens: the one its last run used, else the one it is bound to. */
export function pinnedTaskRunThreadId(
  task: Pick<ScheduledTask, "lastRunThreadId" | "threadId">,
): ScheduledTask["threadId"] {
  return task.lastRunThreadId ?? task.threadId;
}

/**
 * The tasks a thread row marks as scheduled. A bound task marks its thread even after
 * a rebind leaves `lastRunThreadId` stale; a fresh-thread task marks only its latest
 * run. A one-time task stops marking once it has no run left.
 */
export function scheduledTasksForThread(
  tasks: ReadonlyArray<ScheduledTask>,
  threadId: string,
): ScheduledTask[] {
  return tasks.filter(
    (task) =>
      (task.threadId ?? task.lastRunThreadId) === threadId &&
      (task.schedule.type !== "once" || task.nextRunAt !== null),
  );
}

/** Seconds matter for short intervals, so under an hour reads as a m:ss countdown. */
function formatCountdown(
  nextRunAt: string,
  nowMs: number,
  phrase: (duration: string) => string,
): string {
  const remainingMs = Date.parse(nextRunAt) - nowMs;
  if (Number.isNaN(remainingMs)) return "";
  if (remainingMs <= 0) return t("due now");
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  return phrase(
    hours === 0
      ? `${minutes}:${String(totalSeconds % 60).padStart(2, "0")}`
      : hours >= 24
        ? t("{days}d", { days: Math.round(hours / 24) })
        : minutes === 0
          ? t("{hours}h", { hours })
          : t("{hours}h {minutes}m", { hours, minutes }),
  );
}

/** "next in 2h 30m", "due now", or empty for an unreadable time. */
export function formatNextRunCountdown(nextRunAt: string, nowMs: number): string {
  return formatCountdown(nextRunAt, nowMs, (duration) => t("next in {duration}", { duration }));
}

/** The short form for a one-line row: "in 2h 30m". */
export function formatNextRunIn(nextRunAt: string, nowMs: number): string {
  return formatCountdown(nextRunAt, nowMs, (duration) => t("in {duration}", { duration }));
}

/** How long ago `at` was, such as "5m ago". Empty for an unreadable time. */
export function formatTimeAgo(at: string, nowMs: number): string {
  const elapsedMs = nowMs - Date.parse(at);
  if (Number.isNaN(elapsedMs)) return "";
  const minutes = Math.floor(elapsedMs / 60_000);
  const hours = Math.floor(minutes / 60);
  return minutes < 1
    ? t("just now")
    : minutes < 60
      ? t("{minutes}m ago", { minutes })
      : hours < 24
        ? t("{hours}h ago", { hours })
        : t("{days}d ago", { days: Math.floor(hours / 24) });
}

export function formatLastRunAgo(lastRunAt: string, nowMs: number): string {
  const ago = formatTimeAgo(lastRunAt, nowMs);
  return ago === "" ? "" : t("last run {ago}", { ago });
}

/** How far an interval task is through its wait for the next run, from 0 to 1. */
export function intervalWaitProgress(
  task: Pick<ScheduledTask, "schedule" | "nextRunAt">,
  nowMs: number,
): number | null {
  if (task.schedule.type !== "interval" || task.nextRunAt === null) return null;
  const remainingMs = Date.parse(task.nextRunAt) - nowMs;
  if (Number.isNaN(remainingMs)) return null;
  return Math.min(1, Math.max(0, 1 - remainingMs / task.schedule.everyMs));
}

/** A run's start, with the year only when it is not this year's. */
export function formatScheduledTaskRunTime(iso: string): string {
  // @effect-diagnostics-next-line globalDate:off - Clients format during render, outside an Effect runtime.
  const value = new Date(iso);
  // @effect-diagnostics-next-line globalDate:off - Compared with the viewer's current year.
  const currentYear = new Date().getFullYear();
  return value.toLocaleString(getFormattingLocale(), {
    month: "short",
    day: "numeric",
    ...(value.getFullYear() !== currentYear ? { year: "numeric" as const } : {}),
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * Every part of its state a pinned task row shows. Each part carries the words a screen
 * reader speaks for it, with absolute times, so a label built once never goes stale; the
 * visible relative times come from `pinnedTaskTimingText` and `pinnedTaskSkippedText`.
 * A new part needs `spoken` too: `pinnedTaskStatusLabel` speaks every field.
 */
export type PinnedTaskRowStatus = {
  readonly run: {
    readonly status: Exclude<PinnedTaskStatus, "idle">;
    readonly text: string;
    readonly spoken: string;
  } | null;
  /** The next run while the task is on and has one, else the last run. */
  readonly timing: {
    readonly kind: "next" | "last";
    readonly at: string;
    readonly spoken: string;
  } | null;
  readonly skipped: { readonly skip: ScheduledTaskNoWorkSkip; readonly spoken: string } | null;
};

function pinnedTaskRunPart(
  status: Exclude<PinnedTaskStatus, "idle">,
): NonNullable<PinnedTaskRowStatus["run"]> {
  const text = pinnedTaskStatusText(status);
  return { status, text, spoken: text };
}

export function pinnedTaskRowStatus(
  task: Pick<ScheduledTask, "enabled" | "nextRunAt" | "lastRunAt" | "lastNoWorkSkip">,
  status: PinnedTaskStatus,
): PinnedTaskRowStatus {
  const skip = shownNoWorkSkip(task);
  return {
    run: status === "idle" ? null : pinnedTaskRunPart(status),
    timing:
      task.enabled && task.nextRunAt !== null
        ? {
            kind: "next",
            at: task.nextRunAt,
            spoken: t("Next run {when}", { when: formatScheduledTaskRunTime(task.nextRunAt) }),
          }
        : task.lastRunAt !== null
          ? {
              kind: "last",
              at: task.lastRunAt,
              spoken: t("Last run {when}", { when: formatScheduledTaskRunTime(task.lastRunAt) }),
            }
          : null,
    skipped:
      skip === null
        ? null
        : { skip, spoken: noWorkSkipText(skip, formatScheduledTaskRunTime(skip.at)) },
  };
}

/** The row's screen-reader status: the spoken words of every part it shows, or null for none. */
export function pinnedTaskStatusLabel(status: PinnedTaskRowStatus): string | null {
  const parts: ReadonlyArray<{ readonly spoken: string } | null> = Object.values(status);
  const spoken = parts.flatMap((part) => (part === null ? [] : [part.spoken]));
  return spoken.length === 0 ? null : spoken.join(", ");
}

/** The timing part as the row shows it: "next in 2h" or "last run 5m ago", or "in 2h" or "5m ago" when short. */
export function pinnedTaskTimingText(
  timing: NonNullable<PinnedTaskRowStatus["timing"]>,
  nowMs: number,
  form: "long" | "short",
): string {
  if (timing.kind === "next") {
    return form === "long"
      ? formatNextRunCountdown(timing.at, nowMs)
      : formatNextRunIn(timing.at, nowMs);
  }
  return form === "long" ? formatLastRunAgo(timing.at, nowMs) : formatTimeAgo(timing.at, nowMs);
}

/** The skipped part as the row shows it: "Skipped 5m ago: No open PRs". */
export function pinnedTaskSkippedText(
  skipped: NonNullable<PinnedTaskRowStatus["skipped"]>,
  nowMs: number,
): string {
  return noWorkSkipText(skipped.skip, formatTimeAgo(skipped.skip.at, nowMs));
}

const SCHEDULED_TASK_PLACEMENTS = [
  { value: "none", label: msg("None") },
  { value: "chat", label: msg("Regular chat") },
  { value: "pinned", label: msg("Scheduled section") },
] as const satisfies ReadonlyArray<{
  readonly value: ScheduledTaskPlacement;
  readonly label: Message;
}>;

/** The placement choices, labelled in the active language. */
export function scheduledTaskPlacementOptions(): ReadonlyArray<{
  readonly value: ScheduledTaskPlacement;
  readonly label: string;
}> {
  return SCHEDULED_TASK_PLACEMENTS.map(({ value, label }) => ({ value, label: t(label) }));
}

export function scheduledTaskPlacementLabel(placement: ScheduledTaskPlacement): string {
  return t(SCHEDULED_TASK_PLACEMENTS.find((option) => option.value === placement)!.label);
}

/** Servers that predate placements only know pinned tasks. */
export function resolveScheduledTaskPlacement(
  task: Pick<ScheduledTask, "placement" | "pinnedAt">,
): ScheduledTaskPlacement {
  return task.placement ?? (task.pinnedAt != null ? "pinned" : "chat");
}

/** The placement every copy agrees on, or null when machines differ. */
export function sharedScheduledTaskPlacement(
  tasks: ReadonlyArray<Pick<ScheduledTask, "placement" | "pinnedAt">>,
): ScheduledTaskPlacement | null {
  const placements = new Set(tasks.map(resolveScheduledTaskPlacement));
  return placements.size === 1 ? [...placements][0]! : null;
}

export interface PinnedTaskEntry {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
}

export function pinnedTaskKey(entry: {
  readonly environmentId: EnvironmentId;
  readonly task: Pick<ScheduledTask, "id">;
}): string {
  return `${entry.environmentId}:${entry.task.id}`;
}

/** The pinned tasks across these environments, each machine's copy separately. */
export function collectPinnedTasks(
  environmentIds: ReadonlyArray<EnvironmentId>,
  tasksFor: (environmentId: EnvironmentId) => ReadonlyArray<ScheduledTask>,
): PinnedTaskEntry[] {
  return environmentIds.flatMap((environmentId) =>
    tasksFor(environmentId)
      .filter((task) => resolveScheduledTaskPlacement(task) === "pinned")
      .map((task) => ({ environmentId, task })),
  );
}

/** One sidebar row: every pinned copy of one logical task, in the order the machines were listed. */
export interface PinnedTaskGroup {
  readonly key: string;
  readonly copies: ReadonlyArray<PinnedTaskEntry>;
}

/**
 * A row's place is the key its most recently moved copy has, so a machine that was offline
 * during a move, or that this client cannot write, does not hold the row where it was.
 */
function pinnedTaskGroupOrderKey(group: PinnedTaskGroup): string | null {
  let latest: ScheduledTask | null = null;
  for (const { task } of group.copies) {
    if (task.pinOrderKey == null) continue;
    const at = task.pinOrderedAt ?? "";
    const latestAt = latest?.pinOrderedAt ?? "";
    if (
      latest === null ||
      at > latestAt ||
      (at === latestAt && task.pinOrderKey < latest.pinOrderKey!)
    ) {
      latest = task;
    }
  }
  return latest?.pinOrderKey ?? null;
}

/** The copy with the newest shared revision: a change sent there reaches every machine. */
export function pinnedTaskGroupPrimary<T extends PinnedTaskEntry>(copies: ReadonlyArray<T>): T {
  return copies.reduce((primary, copy) =>
    primary.task.shared &&
    copy.task.shared &&
    compareScheduledTaskSharedRevisions(copy.task.shared.revision, primary.task.shared.revision) > 0
      ? copy
      : primary,
  );
}

function earliestPinnedAt(group: PinnedTaskGroup): string {
  return group.copies.reduce<string | null>((earliest, { task }) => {
    const at = task.pinnedAt ?? "";
    return earliest === null || at < earliest ? at : earliest;
  }, null)!;
}

/**
 * One row per logical task. Explicit pin order comes first, then attention order.
 * Among equally urgent tasks, the oldest pin comes first.
 */
export function groupPinnedTasks(entries: ReadonlyArray<PinnedTaskEntry>): PinnedTaskGroup[] {
  const copiesByKey = new Map<string, PinnedTaskEntry[]>();
  for (const entry of entries) {
    const key = scheduledTaskLogicalKey(entry.environmentId, entry.task);
    const copies = copiesByKey.get(key);
    if (copies === undefined) copiesByKey.set(key, [entry]);
    else copies.push(entry);
  }
  const ordered = [...copiesByKey]
    .map(([key, copies]) => {
      const group = { key, copies };
      return { group, orderKey: pinnedTaskGroupOrderKey(group), pinnedAt: earliestPinnedAt(group) };
    })
    .sort((left, right) => {
      if (left.orderKey !== right.orderKey) {
        if (left.orderKey === null) return 1;
        if (right.orderKey === null) return -1;
        return left.orderKey < right.orderKey ? -1 : 1;
      }
      return (
        left.pinnedAt.localeCompare(right.pinnedAt) || left.group.key.localeCompare(right.group.key)
      );
    });
  const manual = ordered.filter(({ orderKey }) => orderKey !== null).map(({ group }) => group);
  const automatic = ordered.filter(({ orderKey }) => orderKey === null).map(({ group }) => group);
  return [
    ...manual,
    ...sortTasksForAttention(automatic, (group) => group.copies.map(({ task }) => task)),
  ];
}

export interface PinnedTaskOrderAssignment {
  readonly environmentId: EnvironmentId;
  readonly id: ScheduledTask["id"];
  readonly orderKey: string;
}

/**
 * The order keys that put `movedKey` where `visibleOrder` (group keys) has it, for every copy
 * of each row whose key changes. Rows a project filter hides keep their keys and are never written.
 */
export function planPinnedTaskGroupMove(input: {
  readonly groups: ReadonlyArray<PinnedTaskGroup>;
  readonly visibleOrder: readonly string[];
  readonly movedKey: string;
}): PinnedTaskOrderAssignment[] {
  const byKey = new Map(input.groups.map((group) => [group.key, group]));
  // Every copy, even one already holding the key: the write restamps when it was ordered, so a
  // newer key a stale machine kept stops placing the row.
  return planPinnedReorder({
    orderedIds: input.visibleOrder,
    keysById: new Map(input.groups.map((group) => [group.key, pinnedTaskGroupOrderKey(group)])),
    movedId: input.movedKey,
  }).flatMap(({ id, orderKey }) =>
    (byKey.get(id)?.copies ?? []).map(({ environmentId, task }) => ({
      environmentId,
      id: task.id,
      orderKey,
    })),
  );
}

interface HeldPinOrderKey {
  readonly orderKey: string;
  /** When this client sent it, so the row sorts by it as the server's copy will. */
  readonly orderedAt: string;
  /** Server keys this client has written over; the held key shows while the server has one. */
  readonly replaces: ReadonlyArray<string | null>;
  readonly pinnedAt: string | null | undefined;
}

/** Keys this client sent, by `pinnedTaskKey`, shown until the server's list catches up. */
export type HeldPinOrder = ReadonlyMap<string, HeldPinOrderKey>;

function isHeldKeyPending(task: ScheduledTask, hold: HeldPinOrderKey): boolean {
  // A re-pin or another client's move replaces the key, so the server's wins.
  return task.pinnedAt === hold.pinnedAt && hold.replaces.includes(task.pinOrderKey ?? null);
}

export function holdPinOrder(
  pinned: ReadonlyArray<PinnedTaskEntry>,
  held: HeldPinOrder | null,
  assignments: ReadonlyArray<PinnedTaskOrderAssignment>,
  orderedAt: string,
): HeldPinOrder {
  const byKey = new Map(pinned.map((entry) => [pinnedTaskKey(entry), entry]));
  const next = new Map<string, HeldPinOrderKey>();
  for (const [key, hold] of held ?? []) {
    const entry = byKey.get(key);
    if (entry !== undefined && isHeldKeyPending(entry.task, hold)) next.set(key, hold);
  }
  for (const assignment of assignments) {
    const key = pinnedTaskKey({
      environmentId: assignment.environmentId,
      task: { id: assignment.id },
    });
    const entry = byKey.get(key);
    if (entry === undefined) continue;
    const earlier = next.get(key);
    next.set(key, {
      orderKey: assignment.orderKey,
      orderedAt,
      replaces:
        earlier === undefined
          ? [entry.task.pinOrderKey ?? null]
          : [...earlier.replaces, earlier.orderKey],
      pinnedAt: entry.task.pinnedAt,
    });
  }
  return next;
}

/** `pinned` from the server, with the keys this client is still waiting on. */
export function applyHeldPinOrder(
  pinned: ReadonlyArray<PinnedTaskEntry>,
  held: HeldPinOrder,
): PinnedTaskEntry[] {
  return pinned.map((entry) => {
    const hold = held.get(pinnedTaskKey(entry));
    return hold !== undefined && isHeldKeyPending(entry.task, hold)
      ? {
          ...entry,
          task: { ...entry.task, pinOrderKey: hold.orderKey, pinOrderedAt: hold.orderedAt },
        }
      : entry;
  });
}

/** One copy of a row as its client sees it. */
export interface PinnedTaskCopyState {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly status: PinnedTaskStatus;
  readonly machineLabel: string;
}

function latestAt<T>(items: ReadonlyArray<T>, at: (item: T) => string | null): T | null {
  let latest: T | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    const ms = Date.parse(at(item) ?? "");
    if (ms > latestMs) {
      latest = item;
      latestMs = ms;
    }
  }
  return latest;
}

/** The copy a row opens: the most pressing one, else the one that ran last. */
export function pinnedTaskGroupLead<T extends PinnedTaskCopyState>(copies: ReadonlyArray<T>): T {
  for (const status of PINNED_STATUS_SEVERITY) {
    if (status === "paused") break;
    const copy = copies.find((candidate) => candidate.status === status);
    if (copy !== undefined) return copy;
  }
  return latestAt(copies, ({ task }) => task.lastRunAt) ?? copies[0]!;
}

/** The enabled copy that runs soonest, which a row's countdown and wait bar follow. */
export function pinnedTaskGroupNextCopy<T extends PinnedTaskEntry>(
  copies: ReadonlyArray<T>,
): T | null {
  return copies.reduce<T | null>(
    (soonest, copy) =>
      copy.task.enabled &&
      copy.task.nextRunAt !== null &&
      (soonest === null || Date.parse(copy.task.nextRunAt) < Date.parse(soonest.task.nextRunAt!))
        ? copy
        : soonest,
    null,
  );
}

/**
 * A row's state across its copies. A bare word only when every copy agrees; otherwise the most
 * pressing state with the machines it is on, so a failure on one machine never reads as healthy.
 */
export function pinnedTaskGroupRowStatus(
  copies: ReadonlyArray<PinnedTaskCopyState>,
): PinnedTaskRowStatus {
  if (copies.length === 1) return pinnedTaskRowStatus(copies[0]!.task, copies[0]!.status);
  const worst = PINNED_STATUS_SEVERITY.find((status) =>
    copies.some((copy) => copy.status === status),
  );
  let run: PinnedTaskRowStatus["run"] = null;
  if (worst !== undefined) {
    const label = pinnedTaskStatusText(worst);
    const machines = copies
      .filter((copy) => copy.status === worst)
      .map((copy) => copy.machineLabel);
    run =
      machines.length === copies.length
        ? { status: worst, text: label, spoken: label }
        : {
            status: worst,
            text:
              machines.length === 1
                ? t("{status} on {machine}", { status: label, machine: machines[0]! })
                : t("{status} {count}/{total}", {
                    status: label,
                    count: String(machines.length),
                    total: String(copies.length),
                  }),
            spoken: t("{status} on {machines}", { status: label, machines: machines.join(", ") }),
          };
  }
  const next = pinnedTaskGroupNextCopy(copies)?.task.nextRunAt ?? null;
  const lastRun = latestAt(copies, ({ task }) => task.lastRunAt);
  const lastRunAt = lastRun?.task.lastRunAt ?? null;
  // A run on any machine answers a skip: a one-machine task skipped here ran elsewhere.
  const skip = latestAt(
    copies.flatMap(({ task }) => {
      const shown = shownNoWorkSkip(task);
      return shown === null ? [] : [shown];
    }),
    (shown) => shown.at,
  );
  return {
    run,
    timing:
      next !== null
        ? {
            kind: "next",
            at: next,
            spoken: t("Next run {when}", { when: formatScheduledTaskRunTime(next) }),
          }
        : lastRun !== null && lastRunAt !== null
          ? {
              kind: "last",
              at: lastRunAt,
              spoken: t("Last run {when} on {machine}", {
                when: formatScheduledTaskRunTime(lastRunAt),
                machine: lastRun.machineLabel,
              }),
            }
          : null,
    skipped:
      skip === null || (lastRunAt !== null && Date.parse(lastRunAt) >= Date.parse(skip.at))
        ? null
        : { skip, spoken: noWorkSkipText(skip, formatScheduledTaskRunTime(skip.at)) },
  };
}

/**
 * `environmentId:threadId` keys of the threads that tasks placed nowhere own: the bound thread,
 * else the latest run. Returns `previous` when nothing changed, so thread lists keep their memo.
 */
export function scheduledTaskHiddenThreadKeys(
  environmentIds: ReadonlyArray<EnvironmentId>,
  tasksFor: (environmentId: EnvironmentId) => ReadonlyArray<ScheduledTask>,
  previous: ReadonlySet<string>,
): ReadonlySet<string> {
  const next = new Set<string>();
  for (const environmentId of environmentIds) {
    for (const task of tasksFor(environmentId)) {
      const threadId = task.threadId ?? task.lastRunThreadId;
      if (threadId != null && resolveScheduledTaskPlacement(task) === "none") {
        next.add(`${environmentId}:${threadId}`);
      }
    }
  }
  return next.size === previous.size && [...next].every((key) => previous.has(key))
    ? previous
    : next;
}

function outcomeDisplay(outcome: string) {
  switch (outcome) {
    case "completed":
      return { symbol: "✓", label: t("completed"), tone: "success-foreground" as const };
    case "no_work":
      return { symbol: "–", label: t("No work"), tone: "muted-foreground" as const };
    case "unknown":
      return { symbol: "?", label: t("Unknown"), tone: "muted-foreground" as const };
    case "succeeded":
      return { symbol: "·", label: t("started"), tone: "muted-foreground" as const };
    case "skipped":
      return { symbol: "–", label: t("skipped"), tone: "muted-foreground" as const };
    case "failed":
      return { symbol: "×", label: t("failed"), tone: "destructive" as const };
    case "running":
      return { symbol: "●", label: t("running"), tone: "info-foreground" as const };
    default:
      return { symbol: "?", label: outcome, tone: "muted-foreground" as const };
  }
}

const severity = { down: 4, late: 3, unknown: 2, paused: 1, up: 0 };

/** Show the most urgent copy and describe each symbol in chronological order. */
export function taskHealthSummary(
  tasks: readonly Parameters<typeof scheduledTaskHealth>[0][],
  nowMs: number,
) {
  const health = tasks
    .map((task) => scheduledTaskHealth(task, nowMs))
    .reduce((a, b) => (severity[b.state] > severity[a.state] ? b : a));
  const state = {
    up: t("Up"),
    unknown: t("Unknown"),
    late: t("Late"),
    down: t("Down"),
    paused: t("Paused"),
  }[health.state];
  const outcomes = health.outcomes.slice(0, 10).reverse().map(outcomeDisplay);
  const history = t("Recent runs, oldest first: {runs}", {
    runs: outcomes.map((item) => item.label).join(", "),
  });
  const worked =
    health.lastWorkedAt === null && outcomes.length === 0
      ? t("Not run yet")
      : health.lastWorkedAt === null
        ? t("No confirmed work")
        : t("Worked {ago}", { ago: formatTimeAgo(health.lastWorkedAt, nowMs) });
  return {
    health,
    state,
    worked,
    outcomes,
    history,
    accessibilityLabel: [state, worked, outcomes.length ? history : null]
      .filter(Boolean)
      .join(". "),
  };
}
