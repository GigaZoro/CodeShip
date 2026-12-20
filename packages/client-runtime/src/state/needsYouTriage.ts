// @effect-diagnostics globalDate:off -- Blocked-minutes daily bucketing splits intervals on local or UTC calendar boundaries.
import { shouldNotifyThread } from "@t3tools/shared/threadNotifications";

import type { EnvironmentThreadShell } from "./models.ts";
import { effectiveSnoozed, type ThreadSnoozeShell } from "./threadSettled.ts";
import {
  collectNeedsYouThreads,
  NEEDS_YOU_REASON_CLASSES,
  needsYouReasonClass,
  type NeedsYouInput,
  type NeedsYouReasonClass,
  type NeedsYouThreads,
} from "./threadInbox.ts";
import {
  hasUnseenCompletion,
  resolveThreadStatus,
  type ThreadStatusInput,
} from "./threadStatus.ts";
import { toSortableTimestamp } from "./threadSort.ts";

/** How long the user must be gone before the box shows what changed while they were away. */
export const WHILE_AWAY_MIN_MS = 15 * 60_000;

/** Days of blocked agent-minutes history kept, today included, matching UI feedback counters. */
export const BLOCKED_MINUTES_RETENTION_DAYS = 60;

/** Cap on stored wait episodes before the oldest closed ones fold into `archivedMs`. */
const MAX_BLOCKED_EPISODES = 2_000;

/**
 * The app icon, dock, and taskbar count. Only what Needs you lists counts: finished results the
 * user has not seen, and failures in threads agents started (scheduled runs included), never do.
 */
export function countNeedsYouBadge(
  needsYou: readonly Pick<EnvironmentThreadShell, "notificationLevel">[],
): number {
  return needsYou.filter((thread) => shouldNotifyThread(true, thread.notificationLevel, "input"))
    .length;
}

export type FinishedNotSeenInput = ThreadStatusInput &
  ThreadSnoozeShell &
  Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "createdBy" | "archivedAt" | "deletedAt" | "settledOverride"
  > & {
    readonly latestRun: Pick<
      NonNullable<EnvironmentThreadShell["latestRun"]>,
      "status" | "completedAt"
    > | null;
    readonly lastVisitedAt?: string | null | undefined;
  };

/**
 * Threads the user started whose last turn finished after they last looked, newest first.
 * They wait on nobody, so they never join Needs you or its badge. `locallyUnread` covers
 * servers too old to record visits, which only the client tracks.
 */
export function collectFinishedNotSeen<T extends FinishedNotSeenInput>(
  threads: readonly T[],
  options: { readonly now: string; readonly locallyUnread?: (thread: T) => boolean },
): T[] {
  const finished = threads.filter(
    (thread) =>
      thread.createdBy === "user" &&
      thread.archivedAt === null &&
      thread.deletedAt === null &&
      thread.settledOverride !== "settled" &&
      resolveThreadStatus(thread) === "ready" &&
      !effectiveSnoozed(thread, options) &&
      (hasUnseenCompletion(thread) ||
        (thread.lastVisitedAt === undefined && options.locallyUnread?.(thread) === true)),
  );
  const completedAt = (thread: T) =>
    toSortableTimestamp(thread.latestRun?.completedAt ?? undefined) ?? 0;
  return finished.sort(
    (left, right) =>
      completedAt(right) - completedAt(left) ||
      left.id.localeCompare(right.id) ||
      left.environmentId.localeCompare(right.environmentId),
  );
}

export interface WhileAwaySummary {
  /** What waits on the user now. */
  readonly blocked: number;
  /** Finished, not seen, and finished while the user was away. */
  readonly finished: number;
  /** Threads the user started that hit a usage limit and continued by themselves while away. */
  readonly recovered: number;
}

type WhileAwayInput = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "createdBy" | "archivedAt" | "deletedAt" | "limitRecovery"
> & {
  readonly latestRun: Pick<
    NonNullable<EnvironmentThreadShell["latestRun"]>,
    "runId" | "requestedAt" | "completedAt"
  > | null;
};

const keyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  `${thread.environmentId}:${thread.id}`;

/** When the user left and when they came back, in epoch ms. */
export interface AwayWindow {
  readonly since: number;
  readonly until: number;
}

const timeOf = (iso: string | null | undefined) => toSortableTimestamp(iso ?? undefined) ?? 0;
const within = (at: number, away: AwayWindow) => at >= away.since && at <= away.until;

/**
 * What changed while the user was away. A limited run that resumed by itself counts once, as
 * recovered, even when it has finished since. The server keeps `limitRecovery` until the
 * thread is settled, so only a limit that reset while the user was away, followed by a newer
 * run, counts as recovered.
 */
export function summarizeWhileAway<T extends WhileAwayInput>(input: {
  readonly threads: readonly T[];
  readonly needsYou: readonly unknown[];
  readonly finishedNotSeen: readonly T[];
  readonly away: AwayWindow;
}): WhileAwaySummary {
  const recovered = new Set<string>();
  for (const thread of input.threads) {
    const recovery = thread.limitRecovery;
    const run = thread.latestRun;
    if (
      thread.createdBy !== "user" ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      recovery == null ||
      !recovery.autoResume ||
      run === null ||
      run.runId === recovery.runId
    )
      continue;
    const resetAt = timeOf(recovery.resetAt);
    const requestedAt = timeOf(run.requestedAt);
    if (within(resetAt, input.away) && within(requestedAt, input.away) && requestedAt >= resetAt) {
      recovered.add(keyOf(thread));
    }
  }
  const finished = input.finishedNotSeen.filter(
    (thread) =>
      !recovered.has(keyOf(thread)) && within(timeOf(thread.latestRun?.completedAt), input.away),
  ).length;
  return { blocked: input.needsYou.length, finished, recovered: recovered.size };
}

/**
 * Tracks when the user was last present, so the box can say what changed while they were
 * away. Input and the window coming back count as presence; hiding the window marks when the
 * user left. The times are wall-clock because they span sleep and restarts and are compared
 * with server completion times.
 */
export function createPresenceTracker(options: {
  readonly now: () => number;
  readonly load: () => number | null;
  readonly save: (presentAt: number) => void;
}) {
  let presentAt = options.load();
  let away: AwayWindow | null = null;
  let savedAt = Number.NEGATIVE_INFINITY;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const persist = (at: number) => {
    savedAt = at;
    options.save(at);
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** The last absence, while the box should show what changed during it; otherwise null. */
    getAway: () => away,
    /** The user did something, or the window came back. */
    present() {
      const at = options.now();
      if (presentAt !== null && at - presentAt >= WHILE_AWAY_MIN_MS) {
        // Until the user catches up, a second absence extends the first one.
        away = { since: away?.since ?? presentAt, until: at };
        notify();
      }
      presentAt = at;
      // Input arrives often; the stored time only needs to be fresh to the minute.
      if (at - savedAt >= 60_000) persist(at);
    },
    /** The window was hidden or closed: the user left now. */
    left() {
      const at = options.now();
      presentAt = at;
      persist(at);
    },
    /** "Caught up": the strip goes until the user is away again. */
    caughtUp() {
      if (away === null) return;
      away = null;
      notify();
    },
  };
}

export type CalendarTimeZone = "local" | "utc";

/** One period during which a thread waited on the user, from its existing `since` time. */
export interface BlockedWaitInterval {
  readonly reasonClass: NeedsYouReasonClass;
  /** When the thread started waiting, in epoch milliseconds. */
  readonly since: number;
  /** When the wait ended, or the observation time while still waiting, in epoch milliseconds. */
  readonly until: number;
}

export interface BlockedWaitEpisode extends BlockedWaitInterval {
  readonly key: string;
}

export type BlockedMinutesByClass = Readonly<Record<NeedsYouReasonClass, number>>;
export type BlockedDurationMsByClass = Readonly<Record<NeedsYouReasonClass, number>>;

/** Agent-minutes blocked on the human for one calendar day, split by reason class. */
export interface DailyBlockedMinutes {
  /** Calendar day (`YYYY-MM-DD`). */
  readonly day: string;
  /** Sum of `byClass`, in minutes (rounded to 0.1 min). */
  readonly total: number;
  readonly byClass: BlockedMinutesByClass;
}

export type BlockedMinutesTrendDirection = "up" | "down" | "flat" | "insufficient-data";

export interface BlockedMinutesTrend {
  /** Start of the 7-day window (`YYYY-MM-DD`, 6 days before `to`). */
  readonly from: string;
  /** End of the 7-day window (`YYYY-MM-DD`, today). */
  readonly to: string;
  /** Total blocked agent-minutes across the 7-day window. */
  readonly total: number;
  /** Average blocked agent-minutes per day across the 7-day window. */
  readonly dailyAverage: number;
  readonly byClass: BlockedMinutesByClass;
  /** Prior 7-day window total (`day -13` to `day -7`), or null without prior-window history. */
  readonly previousTotal: number | null;
  /** `total - previousTotal`, or null without prior-window history. */
  readonly deltaMinutes: number | null;
  /** Whole-percent change vs `previousTotal`, or null when `previousTotal` is null or 0. */
  readonly deltaPercent: number | null;
  readonly direction: BlockedMinutesTrendDirection;
}

export interface BlockedMinutesSummary {
  readonly today: DailyBlockedMinutes;
  readonly last7Days: BlockedMinutesTrend;
  /** Every day in the window with blocked minutes, newest first. */
  readonly days: ReadonlyArray<DailyBlockedMinutes>;
}

export interface BlockedMinutesLog {
  /** Calendar day (`YYYY-MM-DD`) when recording began, or null before any observation. */
  readonly recordedSince: string | null;
  /** Observed wait episodes keyed by `blockedWaitEpisodeKey`, merged idempotently via max `until`. */
  readonly episodes: Readonly<Record<string, BlockedWaitInterval>>;
  /** Milliseconds per day for closed episodes evicted past the episode cap. */
  readonly archivedMs: Readonly<Record<string, BlockedDurationMsByClass>>;
}

export interface BlockedMinutesSelectorInput {
  /** Live threads whose waits are read from `collectNeedsYouThreads` and their existing `since` times. */
  readonly threads?: ReadonlyArray<
    NeedsYouInput & Pick<EnvironmentThreadShell, "id" | "environmentId">
  >;
  /** Recorded wait intervals (open or closed). Must not duplicate `threads` if both are supplied. */
  readonly intervals?: ReadonlyArray<BlockedWaitInterval>;
  /** Pre-aggregated milliseconds per calendar day (`YYYY-MM-DD`) split by reason class. */
  readonly archivedMs?: Readonly<
    Record<string, Partial<Readonly<Record<NeedsYouReasonClass, number>>>>
  >;
  /** Reference time (ISO string or epoch ms) for today, open thread waits, and the 7-day window. */
  readonly now: string | number;
  /** Calendar days kept in `days` (today included). Defaults to 60. */
  readonly windowDays?: number;
  /** Calendar boundary timezone. Defaults to `"local"`. */
  readonly timeZone?: CalendarTimeZone;
  /**
   * Earliest day (`YYYY-MM-DD`) covered by the supplied history. When given, the 7-day trend
   * compares against the prior 7 days only if coverage reaches the start of that prior week.
   */
  readonly recordedSince?: string | null;
  /** Whether threads deferred with "Decide later" count as blocked agent-minutes. Defaults to true. */
  readonly includeLater?: boolean;
}

const DAY_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ZERO_BY_CLASS: BlockedMinutesByClass = {
  blocked: 0,
  failed: 0,
  stalled: 0,
  review: 0,
};

function createMutableClassRecord(): Record<NeedsYouReasonClass, number> {
  return { blocked: 0, failed: 0, stalled: 0, review: 0 };
}

function positiveInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : fallback;
}

function roundTenths(value: number): number {
  return Math.round(value * 10) / 10;
}

function msToMinutes(ms: number): number {
  return Math.round(ms / 6_000) / 10;
}

function formatDayKey(year: number, monthIndex: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(monthIndex + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function dayPartsOf(
  epochMs: number,
  timeZone: CalendarTimeZone,
): readonly [number, number, number] {
  const date = new Date(epochMs);
  return timeZone === "utc"
    ? [date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()]
    : [date.getFullYear(), date.getMonth(), date.getDate()];
}

function dayStartMs(
  year: number,
  monthIndex: number,
  day: number,
  timeZone: CalendarTimeZone,
): number {
  return timeZone === "utc"
    ? Date.UTC(year, monthIndex, day)
    : new Date(year, monthIndex, day).getTime();
}

function dayKeyOffset(
  year: number,
  monthIndex: number,
  day: number,
  deltaDays: number,
  timeZone: CalendarTimeZone,
): { readonly key: string; readonly startMs: number } {
  const startMs = dayStartMs(year, monthIndex, day + deltaDays, timeZone);
  const [y, m, d] = dayPartsOf(startMs, timeZone);
  return { key: formatDayKey(y, m, d), startMs };
}

function dayKeyOf(epochMs: number, timeZone: CalendarTimeZone): string {
  const [y, m, d] = dayPartsOf(epochMs, timeZone);
  return formatDayKey(y, m, d);
}

function addBucketMs(
  buckets: Map<string, Record<NeedsYouReasonClass, number>>,
  dayKey: string,
  reasonClass: NeedsYouReasonClass,
  ms: number,
): void {
  if (!Number.isFinite(ms) || ms <= 0) return;
  let bucket = buckets.get(dayKey);
  if (bucket === undefined) {
    bucket = createMutableClassRecord();
    buckets.set(dayKey, bucket);
  }
  bucket[reasonClass] += ms;
}

function accumulateInterval(
  buckets: Map<string, Record<NeedsYouReasonClass, number>>,
  interval: BlockedWaitInterval,
  clipStartMs: number,
  clipEndMs: number,
  timeZone: CalendarTimeZone,
): void {
  if (
    !Number.isFinite(interval.since) ||
    !Number.isFinite(interval.until) ||
    interval.since <= 0 ||
    interval.until <= interval.since
  ) {
    return;
  }
  let cursor = Math.max(interval.since, clipStartMs);
  const end = Math.min(interval.until, clipEndMs);
  while (cursor < end) {
    const [y, m, d] = dayPartsOf(cursor, timeZone);
    const dayKey = formatDayKey(y, m, d);
    const nextStart = dayStartMs(y, m, d + 1, timeZone);
    const segmentEnd = nextStart > cursor ? Math.min(end, nextStart) : end;
    addBucketMs(buckets, dayKey, interval.reasonClass, segmentEnd - cursor);
    cursor = segmentEnd;
  }
}

function bucketToByClass(
  bucket: Readonly<Record<NeedsYouReasonClass, number>>,
): BlockedMinutesByClass {
  return {
    blocked: msToMinutes(bucket.blocked),
    failed: msToMinutes(bucket.failed),
    stalled: msToMinutes(bucket.stalled),
    review: msToMinutes(bucket.review),
  };
}

function sumByClass(byClass: BlockedMinutesByClass): number {
  return roundTenths(byClass.blocked + byClass.failed + byClass.stalled + byClass.review);
}

export function emptyBlockedMinutesLog(): BlockedMinutesLog {
  return { recordedSince: null, episodes: {}, archivedMs: {} };
}

function blockedWaitEpisodeKey(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id">,
  reasonClass: NeedsYouReasonClass,
  since: number,
): string {
  return `${keyOf(thread)}|${reasonClass}|${since}`;
}

/**
 * Extracts active wait episodes from a `collectNeedsYouThreads` result using each thread's
 * existing `since` time.
 */
export function needsYouBlockedEpisodes<
  T extends Pick<EnvironmentThreadShell, "environmentId" | "id">,
>(
  needsYou: NeedsYouThreads<T>,
  nowMs: number,
  options: { readonly includeLater?: boolean } = {},
): ReadonlyArray<BlockedWaitEpisode> {
  if (!Number.isFinite(nowMs)) return [];
  const waiting =
    options.includeLater === false ? needsYou.threads : [...needsYou.threads, ...needsYou.later];
  const episodes: BlockedWaitEpisode[] = [];
  for (const thread of waiting) {
    const reason = needsYou.reasonOf(thread);
    const since = needsYou.sinceOf(thread);
    if (reason === null || !Number.isFinite(since) || since <= 0) continue;
    const reasonClass = needsYouReasonClass(reason);
    episodes.push({
      key: blockedWaitEpisodeKey(thread, reasonClass, since),
      reasonClass,
      since,
      until: Math.max(since, nowMs),
    });
  }
  return episodes;
}

/** Drops episodes and archived days older than the retention window around `nowMs`. */
export function pruneBlockedMinutesLog(
  log: BlockedMinutesLog,
  nowMs: number,
  options: { readonly timeZone?: CalendarTimeZone; readonly retentionDays?: number } = {},
): BlockedMinutesLog {
  if (!Number.isFinite(nowMs)) return log;
  const timeZone = options.timeZone ?? "local";
  const retentionDays = positiveInt(options.retentionDays, BLOCKED_MINUTES_RETENTION_DAYS);
  const [y, m, d] = dayPartsOf(nowMs, timeZone);
  const windowStart = dayKeyOffset(y, m, d, -(retentionDays - 1), timeZone);

  const staleEpisodeKeys = Object.entries(log.episodes).filter(
    ([, ep]) =>
      !Number.isFinite(ep.since) ||
      !Number.isFinite(ep.until) ||
      ep.since <= 0 ||
      ep.until < windowStart.startMs,
  );
  const staleArchivedDays = Object.keys(log.archivedMs).filter(
    (day) => !DAY_KEY_PATTERN.test(day) || day < windowStart.key,
  );
  const invalidRecordedSince =
    log.recordedSince !== null && !DAY_KEY_PATTERN.test(log.recordedSince);

  if (staleEpisodeKeys.length === 0 && staleArchivedDays.length === 0 && !invalidRecordedSince) {
    return log;
  }

  const episodes = Object.fromEntries(
    Object.entries(log.episodes).filter(
      ([, ep]) =>
        Number.isFinite(ep.since) &&
        Number.isFinite(ep.until) &&
        ep.since > 0 &&
        ep.until >= windowStart.startMs,
    ),
  );
  const archivedMs = Object.fromEntries(
    Object.entries(log.archivedMs).filter(
      ([day]) => DAY_KEY_PATTERN.test(day) && day >= windowStart.key,
    ),
  );
  return {
    recordedSince: invalidRecordedSince ? null : log.recordedSince,
    episodes,
    archivedMs,
  };
}

function evictExcessEpisodes(
  episodes: Record<string, BlockedWaitInterval>,
  archivedMs: Record<string, BlockedDurationMsByClass>,
  activeKeys: ReadonlySet<string>,
  maxEpisodes: number,
  windowStartMs: number,
  nowMs: number,
  timeZone: CalendarTimeZone,
): void {
  const keys = Object.keys(episodes);
  if (keys.length <= maxEpisodes) return;
  const evictable = keys
    .filter((key) => !activeKeys.has(key))
    .sort(
      (left, right) => episodes[left]!.until - episodes[right]!.until || left.localeCompare(right),
    );
  const toEvict = evictable.slice(0, keys.length - maxEpisodes);
  if (toEvict.length === 0) return;

  const folded = new Map<string, Record<NeedsYouReasonClass, number>>();
  for (const key of toEvict) {
    const ep = episodes[key]!;
    accumulateInterval(folded, ep, windowStartMs, Math.min(ep.until, nowMs), timeZone);
    delete episodes[key];
  }
  for (const [day, added] of folded) {
    const existing = archivedMs[day] ?? ZERO_BY_CLASS;
    archivedMs[day] = {
      blocked: existing.blocked + added.blocked,
      failed: existing.failed + added.failed,
      stalled: existing.stalled + added.stalled,
      review: existing.review + added.review,
    };
  }
}

/**
 * Advances a blocked-minutes log from one Needs you snapshot to the next. Active episodes extend
 * monotonically; an episode that leaves while observed closes at `nowMs`.
 */
export function recordNeedsYouBlockedSnapshot(input: {
  readonly log: BlockedMinutesLog;
  readonly activeEpisodes: ReadonlyArray<BlockedWaitEpisode>;
  readonly previouslyActiveKeys: ReadonlySet<string>;
  readonly nowMs: number;
  readonly timeZone?: CalendarTimeZone;
  readonly retentionDays?: number;
  readonly maxEpisodes?: number;
}): {
  readonly log: BlockedMinutesLog;
  readonly activeKeys: ReadonlySet<string>;
  readonly changed: boolean;
} {
  if (!Number.isFinite(input.nowMs)) {
    return { log: input.log, activeKeys: input.previouslyActiveKeys, changed: false };
  }
  const timeZone = input.timeZone ?? "local";
  const retentionDays = positiveInt(input.retentionDays, BLOCKED_MINUTES_RETENTION_DAYS);
  const maxEpisodes = positiveInt(input.maxEpisodes, MAX_BLOCKED_EPISODES);
  const [y, m, d] = dayPartsOf(input.nowMs, timeZone);
  const todayKey = formatDayKey(y, m, d);
  const windowStart = dayKeyOffset(y, m, d, -(retentionDays - 1), timeZone);

  const pruned = pruneBlockedMinutesLog(input.log, input.nowMs, { timeZone, retentionDays });
  let changed = pruned !== input.log;
  const recordedSince = pruned.recordedSince ?? todayKey;
  if (recordedSince !== pruned.recordedSince) changed = true;

  const nextActiveKeys = new Set<string>();
  let episodes: Record<string, BlockedWaitInterval> | null = null;
  const ensureEpisodes = () => {
    episodes ??= { ...pruned.episodes };
    return episodes;
  };

  for (const episode of input.activeEpisodes) {
    if (!Number.isFinite(episode.since) || episode.since <= 0) continue;
    nextActiveKeys.add(episode.key);
    const current = (episodes ?? pruned.episodes)[episode.key];
    const nextUntil = Math.max(current?.until ?? episode.since, episode.until, episode.since);
    if (
      current === undefined ||
      current.until !== nextUntil ||
      current.since !== episode.since ||
      current.reasonClass !== episode.reasonClass
    ) {
      ensureEpisodes()[episode.key] = {
        reasonClass: episode.reasonClass,
        since: episode.since,
        until: nextUntil,
      };
      changed = true;
    }
  }

  for (const previousKey of input.previouslyActiveKeys) {
    if (nextActiveKeys.has(previousKey)) continue;
    const current = (episodes ?? pruned.episodes)[previousKey];
    if (current === undefined) continue;
    const nextUntil = Math.max(current.until, input.nowMs);
    if (nextUntil !== current.until) {
      ensureEpisodes()[previousKey] = { ...current, until: nextUntil };
      changed = true;
    }
  }

  if (!changed) {
    return { log: pruned, activeKeys: nextActiveKeys, changed: false };
  }

  const nextEpisodes = episodes ?? { ...pruned.episodes };
  const nextArchived = { ...pruned.archivedMs };
  evictExcessEpisodes(
    nextEpisodes,
    nextArchived,
    nextActiveKeys,
    maxEpisodes,
    windowStart.startMs,
    input.nowMs,
    timeZone,
  );
  return {
    log: { recordedSince, episodes: nextEpisodes, archivedMs: nextArchived },
    activeKeys: nextActiveKeys,
    changed: true,
  };
}

/**
 * Idempotently merges two blocked-minutes logs (e.g. from concurrent tabs). Episodes merge by max
 * `until` so overlapping observations never double-count.
 */
export function mergeBlockedMinutesLogs(
  base: BlockedMinutesLog,
  incoming: BlockedMinutesLog,
  nowMs: number,
  options: {
    readonly timeZone?: CalendarTimeZone;
    readonly retentionDays?: number;
    readonly maxEpisodes?: number;
    readonly activeKeys?: ReadonlySet<string>;
  } = {},
): BlockedMinutesLog {
  const timeZone = options.timeZone ?? "local";
  const retentionDays = positiveInt(options.retentionDays, BLOCKED_MINUTES_RETENTION_DAYS);
  const maxEpisodes = positiveInt(options.maxEpisodes, MAX_BLOCKED_EPISODES);
  const left = pruneBlockedMinutesLog(base, nowMs, { timeZone, retentionDays });
  const right = pruneBlockedMinutesLog(incoming, nowMs, { timeZone, retentionDays });

  const recordedSince =
    left.recordedSince === null
      ? right.recordedSince
      : right.recordedSince === null
        ? left.recordedSince
        : left.recordedSince < right.recordedSince
          ? left.recordedSince
          : right.recordedSince;

  const episodes: Record<string, BlockedWaitInterval> = { ...left.episodes };
  for (const [key, ep] of Object.entries(right.episodes)) {
    const existing = episodes[key];
    episodes[key] =
      existing === undefined
        ? ep
        : {
            reasonClass: ep.reasonClass,
            since: Math.min(existing.since, ep.since),
            until: Math.max(existing.until, ep.until),
          };
  }

  const archivedMs: Record<string, BlockedDurationMsByClass> = { ...left.archivedMs };
  for (const [day, rightCounts] of Object.entries(right.archivedMs)) {
    const existing = archivedMs[day];
    archivedMs[day] =
      existing === undefined
        ? rightCounts
        : {
            blocked: Math.max(existing.blocked, rightCounts.blocked),
            failed: Math.max(existing.failed, rightCounts.failed),
            stalled: Math.max(existing.stalled, rightCounts.stalled),
            review: Math.max(existing.review, rightCounts.review),
          };
  }

  if (Number.isFinite(nowMs)) {
    const [y, m, d] = dayPartsOf(nowMs, timeZone);
    const windowStart = dayKeyOffset(y, m, d, -(retentionDays - 1), timeZone);
    evictExcessEpisodes(
      episodes,
      archivedMs,
      options.activeKeys ?? new Set(),
      maxEpisodes,
      windowStart.startMs,
      nowMs,
      timeZone,
    );
  }
  return { recordedSince, episodes, archivedMs };
}

/**
 * Computes agent-minutes blocked on the human per calendar day from existing `since` times, split
 * by reason class (`blocked`, `failed`, `stalled`, `review`), together with today's figure and
 * the 7-day trend.
 */
export function selectBlockedMinutesByDay(
  input: BlockedMinutesSelectorInput,
): BlockedMinutesSummary {
  const nowMs = typeof input.now === "number" ? input.now : Date.parse(input.now);
  const timeZone = input.timeZone ?? "local";
  if (!Number.isFinite(nowMs)) {
    return {
      today: { day: "", total: 0, byClass: ZERO_BY_CLASS },
      last7Days: {
        from: "",
        to: "",
        total: 0,
        dailyAverage: 0,
        byClass: ZERO_BY_CLASS,
        previousTotal: null,
        deltaMinutes: null,
        deltaPercent: null,
        direction: "insufficient-data",
      },
      days: [],
    };
  }

  const [y, m, d] = dayPartsOf(nowMs, timeZone);
  const todayKey = formatDayKey(y, m, d);
  const windowDays = positiveInt(input.windowDays, BLOCKED_MINUTES_RETENTION_DAYS);
  const windowStart = dayKeyOffset(y, m, d, -(windowDays - 1), timeZone);
  const currentWeekStart = dayKeyOffset(y, m, d, -6, timeZone);
  const previousWeekStart = dayKeyOffset(y, m, d, -13, timeZone);
  const previousWeekEnd = dayKeyOffset(y, m, d, -7, timeZone);
  // Keep at least 14 days during accumulation so the 7-day trend stays accurate even for shorter display windows.
  const clipStartMs = Math.min(windowStart.startMs, previousWeekStart.startMs);
  const clipStartKey =
    windowStart.key < previousWeekStart.key ? windowStart.key : previousWeekStart.key;

  const buckets = new Map<string, Record<NeedsYouReasonClass, number>>();

  if (input.archivedMs !== undefined) {
    for (const [day, counts] of Object.entries(input.archivedMs)) {
      if (!DAY_KEY_PATTERN.test(day) || day < clipStartKey || day > todayKey) continue;
      for (const reasonClass of NEEDS_YOU_REASON_CLASSES) {
        const ms = counts[reasonClass];
        if (ms !== undefined) addBucketMs(buckets, day, reasonClass, ms);
      }
    }
  }

  const minDay = (current: string | null, candidate: string) =>
    current === null || candidate < current ? candidate : current;
  let earliestIntervalDay: string | null = null;

  if (input.intervals !== undefined) {
    for (const interval of input.intervals) {
      if (
        Number.isFinite(interval.since) &&
        Number.isFinite(interval.until) &&
        interval.since > 0 &&
        interval.until > interval.since
      ) {
        earliestIntervalDay = minDay(earliestIntervalDay, dayKeyOf(interval.since, timeZone));
      }
      accumulateInterval(buckets, interval, clipStartMs, nowMs, timeZone);
    }
  }

  if (input.threads !== undefined) {
    const needsYou = collectNeedsYouThreads(input.threads, { now: new Date(nowMs).toISOString() });
    const episodeOptions =
      input.includeLater === undefined ? undefined : { includeLater: input.includeLater };
    for (const episode of needsYouBlockedEpisodes(needsYou, nowMs, episodeOptions)) {
      if (episode.until > episode.since) {
        earliestIntervalDay = minDay(earliestIntervalDay, dayKeyOf(episode.since, timeZone));
      }
      accumulateInterval(buckets, episode, clipStartMs, nowMs, timeZone);
    }
  }

  for (const day of buckets.keys()) earliestIntervalDay = minDay(earliestIntervalDay, day);

  const days: DailyBlockedMinutes[] = [];
  const currentWeekMs = createMutableClassRecord();
  const previousWeekMs = createMutableClassRecord();

  for (const [day, bucket] of buckets) {
    if (day >= currentWeekStart.key && day <= todayKey) {
      for (const reasonClass of NEEDS_YOU_REASON_CLASSES) {
        currentWeekMs[reasonClass] += bucket[reasonClass];
      }
    } else if (day >= previousWeekStart.key && day <= previousWeekEnd.key) {
      for (const reasonClass of NEEDS_YOU_REASON_CLASSES) {
        previousWeekMs[reasonClass] += bucket[reasonClass];
      }
    }
    if (day < windowStart.key || day > todayKey) continue;
    const byClass = bucketToByClass(bucket);
    const total = sumByClass(byClass);
    if (total > 0) days.push({ day, total, byClass });
  }
  days.sort((left, right) => right.day.localeCompare(left.day));

  const today = days.find((entry) => entry.day === todayKey) ?? {
    day: todayKey,
    total: 0,
    byClass: ZERO_BY_CLASS,
  };

  const weekByClass = bucketToByClass(currentWeekMs);
  const weekTotal = sumByClass(weekByClass);
  const dailyAverage = roundTenths(weekTotal / 7);

  const hasPriorWindow =
    input.recordedSince !== undefined
      ? input.recordedSince !== null &&
        DAY_KEY_PATTERN.test(input.recordedSince) &&
        input.recordedSince <= previousWeekStart.key
      : earliestIntervalDay !== null && earliestIntervalDay <= previousWeekEnd.key;

  let previousTotal: number | null = null;
  let deltaMinutes: number | null = null;
  let deltaPercent: number | null = null;
  let direction: BlockedMinutesTrendDirection = "insufficient-data";

  if (hasPriorWindow) {
    previousTotal = sumByClass(bucketToByClass(previousWeekMs));
    deltaMinutes = roundTenths(weekTotal - previousTotal);
    deltaPercent =
      previousTotal > 0 ? Math.round(((weekTotal - previousTotal) / previousTotal) * 100) : null;
    if (
      Math.abs(deltaMinutes) < 0.5 ||
      (previousTotal > 0 && Math.abs(deltaMinutes) / previousTotal < 0.05)
    ) {
      direction = "flat";
    } else {
      direction = deltaMinutes > 0 ? "up" : "down";
    }
  }

  return {
    today,
    last7Days: {
      from: currentWeekStart.key,
      to: todayKey,
      total: weekTotal,
      dailyAverage,
      byClass: weekByClass,
      previousTotal,
      deltaMinutes,
      deltaPercent,
      direction,
    },
    days,
  };
}
