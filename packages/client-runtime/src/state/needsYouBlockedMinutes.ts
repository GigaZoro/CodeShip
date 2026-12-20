// @effect-diagnostics globalDate:off -- Blocked-minutes daily bucketing splits intervals on local or UTC calendar boundaries.
import type { EnvironmentThreadShell } from "./models.ts";
import {
  NEEDS_YOU_REASON_CLASSES,
  needsYouReasonClass,
  type NeedsYouReasonClass,
  type NeedsYouThreads,
} from "./threadInbox.ts";

/** Days of blocked agent-minutes history kept, today included, matching UI feedback counters. */
export const BLOCKED_MINUTES_RETENTION_DAYS = 60;

/** Cap on stored wait episodes before the oldest closed ones fold into `archivedMs`. */
const MAX_BLOCKED_EPISODES = 2_000;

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
  /** Key anchored on the thread's original wait start so concurrent tabs merge across clears. */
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
  /** Prior 7-day window total (`day -13` to `day -7`), or null without full prior-window coverage. */
  readonly previousTotal: number | null;
  /** `total - previousTotal`, or null without full prior-window coverage. */
  readonly deltaMinutes: number | null;
  /** Whole-percent change vs `previousTotal`, or null when `previousTotal` is null or 0. */
  readonly deltaPercent: number | null;
  readonly direction: BlockedMinutesTrendDirection;
}

export interface BlockedMinutesSummary {
  readonly today: DailyBlockedMinutes;
  readonly last7Days: BlockedMinutesTrend;
  /** Every day in the retention window with blocked minutes, newest first. */
  readonly days: ReadonlyArray<DailyBlockedMinutes>;
}

export interface BlockedMinutesLog {
  /** Calendar day (`YYYY-MM-DD`) when recording began in the current clear epoch, or null. */
  readonly recordedSince: string | null;
  /** Epoch ms when the user last cleared UI feedback; clamps waits so cleared history never revives. */
  readonly clearedAtMs: number | null;
  /** Observed wait episodes keyed by `blockedWaitEpisodeKey`, merged idempotently via max `until`. */
  readonly episodes: Readonly<Record<string, BlockedWaitInterval>>;
  /** Milliseconds per day for closed episodes evicted past the episode cap. */
  readonly archivedMs: Readonly<Record<string, BlockedDurationMsByClass>>;
}

export interface BlockedMinutesSelectorInput {
  /** Recorded or active wait intervals (from `needsYouBlockedEpisodes` or persisted history). */
  readonly intervals: ReadonlyArray<BlockedWaitInterval>;
  /** Pre-aggregated milliseconds per calendar day (`YYYY-MM-DD`) split by reason class. */
  readonly archivedMs?: Readonly<
    Record<string, Partial<Readonly<Record<NeedsYouReasonClass, number>>>>
  >;
  /** Reference time (ISO string or epoch ms) for today and the 7-day window. */
  readonly now: string | number;
  /** Calendar boundary timezone. Defaults to `"local"`. */
  readonly timeZone?: CalendarTimeZone;
  /**
   * Earliest day (`YYYY-MM-DD`) covered by the supplied history. The 7-day trend compares against
   * the prior 7 days only when coverage reaches day -13.
   */
  readonly recordedSince: string | null;
  /** Clamps interval starts so minutes before the user's last Clear are never counted. */
  readonly clearedAtMs?: number | null;
}

const DAY_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function mapReasonClasses(
  fn: (reasonClass: NeedsYouReasonClass) => number,
): Record<NeedsYouReasonClass, number> {
  const result = {} as Record<NeedsYouReasonClass, number>;
  for (const reasonClass of NEEDS_YOU_REASON_CLASSES) {
    result[reasonClass] = fn(reasonClass);
  }
  return result;
}

const ZERO_BY_CLASS: BlockedMinutesByClass = mapReasonClasses(() => 0);

function createMutableClassRecord(): Record<NeedsYouReasonClass, number> {
  return mapReasonClasses(() => 0);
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

function validClearedAtMs(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function clampSince(since: number, clearedAtMs: number | null): number {
  return clearedAtMs !== null ? Math.max(since, clearedAtMs) : since;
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
  return mapReasonClasses((reasonClass) => msToMinutes(bucket[reasonClass]));
}

function sumByClass(byClass: BlockedMinutesByClass): number {
  let sum = 0;
  for (const reasonClass of NEEDS_YOU_REASON_CLASSES) sum += byClass[reasonClass];
  return roundTenths(sum);
}

export function emptyBlockedMinutesLog(clearedAtMs: number | null = null): BlockedMinutesLog {
  return {
    recordedSince: null,
    clearedAtMs: validClearedAtMs(clearedAtMs),
    episodes: {},
    archivedMs: {},
  };
}

function blockedWaitEpisodeKey(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id">,
  reasonClass: NeedsYouReasonClass,
  since: number,
): string {
  return `${thread.environmentId}:${thread.id}|${reasonClass}|${since}`;
}

/**
 * Extracts active wait episodes from a `collectNeedsYouThreads` result using each thread's
 * existing `since` time. Both active and "Decide later" threads remain waiting on the user.
 */
export function needsYouBlockedEpisodes<
  T extends Pick<EnvironmentThreadShell, "environmentId" | "id">,
>(needsYou: NeedsYouThreads<T>, nowMs: number): ReadonlyArray<BlockedWaitEpisode> {
  if (!Number.isFinite(nowMs)) return [];
  const waiting = [...needsYou.threads, ...needsYou.later];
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

/** Drops episodes and archived days older than the retention window or before `clearedAtMs`. */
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
  const clearedAtMs = validClearedAtMs(log.clearedAtMs);
  const clearedDayKey = clearedAtMs === null ? null : dayKeyOf(clearedAtMs, timeZone);
  const minArchivedDay =
    clearedDayKey !== null && clearedDayKey > windowStart.key ? clearedDayKey : windowStart.key;

  let changed = clearedAtMs !== log.clearedAtMs;
  const invalidRecordedSince =
    log.recordedSince !== null &&
    (!DAY_KEY_PATTERN.test(log.recordedSince) ||
      (clearedDayKey !== null && log.recordedSince < clearedDayKey));
  if (invalidRecordedSince) changed = true;

  const episodes: Record<string, BlockedWaitInterval> = {};
  for (const [key, ep] of Object.entries(log.episodes)) {
    if (
      !Number.isFinite(ep.since) ||
      !Number.isFinite(ep.until) ||
      ep.since <= 0 ||
      ep.until < windowStart.startMs ||
      (clearedAtMs !== null && ep.until <= clearedAtMs)
    ) {
      changed = true;
      continue;
    }
    const clampedSince = clampSince(ep.since, clearedAtMs);
    if (clampedSince !== ep.since) {
      changed = true;
      episodes[key] = { ...ep, since: clampedSince };
    } else {
      episodes[key] = ep;
    }
  }

  const archivedMs: Record<string, BlockedDurationMsByClass> = {};
  for (const [day, counts] of Object.entries(log.archivedMs)) {
    if (!DAY_KEY_PATTERN.test(day) || day < minArchivedDay) {
      changed = true;
      continue;
    }
    archivedMs[day] = counts;
  }

  if (!changed) return log;
  return {
    recordedSince: invalidRecordedSince
      ? Object.keys(episodes).length > 0 || Object.keys(archivedMs).length > 0
        ? clearedDayKey
        : null
      : log.recordedSince,
    clearedAtMs,
    episodes,
    archivedMs,
  };
}

function evictExcessEpisodes(
  episodes: Record<string, BlockedWaitInterval>,
  archivedMs: Record<string, BlockedDurationMsByClass>,
  activeKeys: ReadonlySet<string>,
  maxEpisodes: number,
  clipStartMs: number,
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
    accumulateInterval(folded, ep, clipStartMs, Math.min(ep.until, nowMs), timeZone);
    delete episodes[key];
  }
  for (const [day, added] of folded) {
    const existing = archivedMs[day] ?? ZERO_BY_CLASS;
    archivedMs[day] = mapReasonClasses((reasonClass) => existing[reasonClass] + added[reasonClass]);
  }
}

/**
 * Advances a blocked-minutes log from one Needs you snapshot to the next. Active episodes clamp
 * their start to `log.clearedAtMs` so cleared waits never revive, and an episode that leaves while
 * observed closes at `nowMs`.
 */
export function recordNeedsYouBlockedSnapshot(input: {
  readonly log: BlockedMinutesLog;
  readonly activeEpisodes: ReadonlyArray<BlockedWaitEpisode>;
  readonly previouslyActive: ReadonlyMap<string, Pick<BlockedWaitEpisode, "reasonClass" | "since">>;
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
    return { log: input.log, activeKeys: new Set(input.previouslyActive.keys()), changed: false };
  }
  const timeZone = input.timeZone ?? "local";
  const retentionDays = positiveInt(input.retentionDays, BLOCKED_MINUTES_RETENTION_DAYS);
  const maxEpisodes = positiveInt(input.maxEpisodes, MAX_BLOCKED_EPISODES);
  const [y, m, d] = dayPartsOf(input.nowMs, timeZone);
  const todayKey = formatDayKey(y, m, d);
  const windowStart = dayKeyOffset(y, m, d, -(retentionDays - 1), timeZone);

  const pruned = pruneBlockedMinutesLog(input.log, input.nowMs, { timeZone, retentionDays });
  const clearedAtMs = pruned.clearedAtMs;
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
    const effectiveSince = clampSince(episode.since, clearedAtMs);
    const effectiveUntil = Math.max(effectiveSince, episode.until);
    nextActiveKeys.add(episode.key);
    // Right at or before the clear timestamp, nothing post-clear has elapsed yet.
    if (clearedAtMs !== null && effectiveUntil <= clearedAtMs) continue;
    const current = (episodes ?? pruned.episodes)[episode.key];
    const nextUntil = Math.max(current?.until ?? effectiveSince, effectiveUntil);
    if (
      current === undefined ||
      current.until !== nextUntil ||
      current.since !== effectiveSince ||
      current.reasonClass !== episode.reasonClass
    ) {
      ensureEpisodes()[episode.key] = {
        reasonClass: episode.reasonClass,
        since: effectiveSince,
        until: nextUntil,
      };
      changed = true;
    }
  }

  for (const [previousKey, previous] of input.previouslyActive) {
    if (nextActiveKeys.has(previousKey)) continue;
    if (clearedAtMs !== null && input.nowMs <= clearedAtMs) continue;
    if (!Number.isFinite(previous.since) || previous.since <= 0) continue;
    const current = (episodes ?? pruned.episodes)[previousKey];
    const effectiveSince = clampSince(current?.since ?? previous.since, clearedAtMs);
    const nextUntil = Math.max(current?.until ?? effectiveSince, input.nowMs);
    if (nextUntil <= effectiveSince) continue;
    if (
      current === undefined ||
      current.until !== nextUntil ||
      current.since !== effectiveSince ||
      current.reasonClass !== previous.reasonClass
    ) {
      ensureEpisodes()[previousKey] = {
        reasonClass: previous.reasonClass,
        since: effectiveSince,
        until: nextUntil,
      };
      changed = true;
    }
  }

  if (!changed) {
    return { log: pruned, activeKeys: nextActiveKeys, changed: false };
  }

  const nextEpisodes = episodes ?? { ...pruned.episodes };
  const nextArchived = { ...pruned.archivedMs };
  const clipStartMs =
    clearedAtMs !== null ? Math.max(windowStart.startMs, clearedAtMs) : windowStart.startMs;
  evictExcessEpisodes(
    nextEpisodes,
    nextArchived,
    nextActiveKeys,
    maxEpisodes,
    clipStartMs,
    input.nowMs,
    timeZone,
  );
  return {
    log: { recordedSince, clearedAtMs, episodes: nextEpisodes, archivedMs: nextArchived },
    activeKeys: nextActiveKeys,
    changed: true,
  };
}

/**
 * Idempotently merges two blocked-minutes logs (e.g. from concurrent tabs). `clearedAtMs` acts as
 * a causal clear-epoch barrier: a newer clear discards the older log's `recordedSince`, archived
 * history, and pre-clear waits, clamping any post-clear waits to start no earlier than `clearedAtMs`.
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

  const clearedAtMs =
    left.clearedAtMs === null
      ? right.clearedAtMs
      : right.clearedAtMs === null
        ? left.clearedAtMs
        : Math.max(left.clearedAtMs, right.clearedAtMs);

  const leftCurrentEpoch = left.clearedAtMs === clearedAtMs;
  const rightCurrentEpoch = right.clearedAtMs === clearedAtMs;

  const episodes: Record<string, BlockedWaitInterval> = {};
  const addEpisodes = (source: Readonly<Record<string, BlockedWaitInterval>>) => {
    for (const [key, ep] of Object.entries(source)) {
      if (clearedAtMs !== null && ep.until <= clearedAtMs) continue;
      const clampedSince = clampSince(ep.since, clearedAtMs);
      const existing = episodes[key];
      episodes[key] =
        existing === undefined
          ? { reasonClass: ep.reasonClass, since: clampedSince, until: ep.until }
          : {
              reasonClass: ep.reasonClass,
              since: clampSince(Math.min(existing.since, clampedSince), clearedAtMs),
              until: Math.max(existing.until, ep.until),
            };
    }
  };
  addEpisodes(left.episodes);
  addEpisodes(right.episodes);

  const archivedMs: Record<string, BlockedDurationMsByClass> = {};
  const addArchived = (source: Readonly<Record<string, BlockedDurationMsByClass>>) => {
    for (const [day, counts] of Object.entries(source)) {
      const existing = archivedMs[day];
      archivedMs[day] =
        existing === undefined
          ? counts
          : mapReasonClasses((reasonClass) => Math.max(existing[reasonClass], counts[reasonClass]));
    }
  };
  if (leftCurrentEpoch) addArchived(left.archivedMs);
  if (rightCurrentEpoch) addArchived(right.archivedMs);

  const leftRecorded = leftCurrentEpoch ? left.recordedSince : null;
  const rightRecorded = rightCurrentEpoch ? right.recordedSince : null;
  let recordedSince =
    leftRecorded === null
      ? rightRecorded
      : rightRecorded === null
        ? leftRecorded
        : leftRecorded < rightRecorded
          ? leftRecorded
          : rightRecorded;
  if (
    recordedSince === null &&
    clearedAtMs !== null &&
    (Object.keys(episodes).length > 0 || Object.keys(archivedMs).length > 0)
  ) {
    recordedSince = dayKeyOf(clearedAtMs, timeZone);
  }

  if (Number.isFinite(nowMs)) {
    const [y, m, d] = dayPartsOf(nowMs, timeZone);
    const windowStart = dayKeyOffset(y, m, d, -(retentionDays - 1), timeZone);
    const clipStartMs =
      clearedAtMs !== null ? Math.max(windowStart.startMs, clearedAtMs) : windowStart.startMs;
    evictExcessEpisodes(
      episodes,
      archivedMs,
      options.activeKeys ?? new Set(),
      maxEpisodes,
      clipStartMs,
      nowMs,
      timeZone,
    );
  }
  return { recordedSince, clearedAtMs, episodes, archivedMs };
}

/**
 * Computes agent-minutes blocked on the human per calendar day from wait intervals derived from
 * existing `since` times, split by reason class (`blocked`, `failed`, `stalled`, `review`),
 * together with today's figure and the 7-day trend.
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
  const windowStart = dayKeyOffset(y, m, d, -(BLOCKED_MINUTES_RETENTION_DAYS - 1), timeZone);
  const currentWeekStart = dayKeyOffset(y, m, d, -6, timeZone);
  const previousWeekStart = dayKeyOffset(y, m, d, -13, timeZone);
  const previousWeekEnd = dayKeyOffset(y, m, d, -7, timeZone);
  const clearedAtMs = validClearedAtMs(input.clearedAtMs);
  const clipStartMs =
    clearedAtMs !== null ? Math.max(windowStart.startMs, clearedAtMs) : windowStart.startMs;
  const clearedDayKey = clearedAtMs === null ? null : dayKeyOf(clearedAtMs, timeZone);
  const minArchivedDay =
    clearedDayKey !== null && clearedDayKey > windowStart.key ? clearedDayKey : windowStart.key;

  const buckets = new Map<string, Record<NeedsYouReasonClass, number>>();

  if (input.archivedMs !== undefined) {
    for (const [day, counts] of Object.entries(input.archivedMs)) {
      if (!DAY_KEY_PATTERN.test(day) || day < minArchivedDay || day > todayKey) continue;
      for (const reasonClass of NEEDS_YOU_REASON_CLASSES) {
        const ms = counts[reasonClass];
        if (ms !== undefined) addBucketMs(buckets, day, reasonClass, ms);
      }
    }
  }

  for (const interval of input.intervals) {
    accumulateInterval(buckets, interval, clipStartMs, nowMs, timeZone);
  }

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
    input.recordedSince !== null &&
    DAY_KEY_PATTERN.test(input.recordedSince) &&
    input.recordedSince <= previousWeekStart.key;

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
