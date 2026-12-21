import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  BLOCKED_MINUTES_RETENTION_DAYS,
  emptyBlockedMinutesLog,
  mergeBlockedMinutesLogs,
  needsYouBlockedEpisodes,
  pruneBlockedMinutesLog,
  recordNeedsYouBlockedSnapshot,
  type BlockedMinutesLog,
  type BlockedWaitEpisode,
  type BlockedWaitInterval,
} from "@t3tools/client-runtime/state/needs-you-blocked-minutes";
import {
  NEEDS_YOU_REASON_CLASSES,
  type NeedsYouReasonClass,
  type NeedsYouThreads,
} from "@t3tools/client-runtime/state/thread-inbox";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { BLOCKED_MINUTES_STORAGE_KEY } from "./storageKeys";

export { BLOCKED_MINUTES_STORAGE_KEY };
const FLUSH_DELAY_MS = 2_000;

const BlockedReasonClassSchema = Schema.Literals(NEEDS_YOU_REASON_CLASSES);
const BlockedWaitIntervalSchema = Schema.Struct({
  reasonClass: BlockedReasonClassSchema,
  since: Schema.Number,
  until: Schema.Number,
});
const BlockedDurationMsByClassSchema = Schema.Struct(
  Object.fromEntries(
    NEEDS_YOU_REASON_CLASSES.map((reasonClass) => [reasonClass, Schema.Number]),
  ) as Record<NeedsYouReasonClass, typeof Schema.Number>,
);
const BlockedMinutesLogSchema = Schema.Struct({
  recordedSince: Schema.NullOr(Schema.String),
  clearedAtMs: Schema.NullOr(Schema.Number),
  episodes: Schema.Record(Schema.String, BlockedWaitIntervalSchema),
  archivedMs: Schema.Record(Schema.String, BlockedDurationMsByClassSchema),
});

let state: BlockedMinutesLog | null = null;
/** Active waits observed in this tab's latest Needs you snapshot, keyed by episode key. */
let activeByKey = new Map<string, Pick<BlockedWaitEpisode, "reasonClass" | "since">>();
/** Deltas observed by this tab since the last flush, tagged with the clear epoch they came from. */
let pending: {
  clearedAtMs: number | null;
  recordedSince: string | null;
  episodes: Record<string, BlockedWaitInterval>;
} | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function readStored(now = new Date()): BlockedMinutesLog | null {
  let stored: BlockedMinutesLog | null;
  try {
    stored = getLocalStorageItem(BLOCKED_MINUTES_STORAGE_KEY, BlockedMinutesLogSchema);
  } catch (cause) {
    console.warn("Could not read Needs you blocked minutes; starting over.", cause);
    return null;
  }
  if (stored === null) return null;
  return pruneBlockedMinutesLog(stored, now.getTime(), {
    timeZone: "local",
    retentionDays: BLOCKED_MINUTES_RETENTION_DAYS,
  });
}

function save(log: BlockedMinutesLog): boolean {
  try {
    setLocalStorageItem(BLOCKED_MINUTES_STORAGE_KEY, log, BlockedMinutesLogSchema);
    return true;
  } catch (cause) {
    console.warn("Could not save Needs you blocked minutes.", cause);
    return false;
  }
}

function load(now = new Date()): BlockedMinutesLog {
  state ??= readStored(now) ?? emptyBlockedMinutesLog();
  return state;
}

function publish(next: BlockedMinutesLog): void {
  state = next;
  for (const listener of listeners) listener();
}

function isNewerClear(
  candidateClearedAtMs: number | null,
  currentClearedAtMs: number | null,
): boolean {
  return (
    candidateClearedAtMs !== null &&
    (currentClearedAtMs === null || candidateClearedAtMs > currentClearedAtMs)
  );
}

function recordPending(
  clearedAtMs: number | null,
  recordedSince: string | null,
  key: string,
  interval: BlockedWaitInterval,
): void {
  if (pending === null || isNewerClear(clearedAtMs, pending.clearedAtMs)) {
    pending = { clearedAtMs, recordedSince, episodes: {} };
  }
  if (
    recordedSince !== null &&
    clearedAtMs === pending.clearedAtMs &&
    (pending.recordedSince === null || recordedSince < pending.recordedSince)
  ) {
    pending.recordedSince = recordedSince;
  }
  const existing = pending.episodes[key];
  pending.episodes[key] =
    existing === undefined
      ? interval
      : {
          reasonClass: interval.reasonClass,
          since: Math.min(existing.since, interval.since),
          until: Math.max(existing.until, interval.until),
        };
}

function touchActiveEpisodes(nowMs: number): void {
  if (activeByKey.size === 0) return;
  const current = load(new Date(nowMs));
  const clearedAtMs = current.clearedAtMs;
  if (clearedAtMs !== null && nowMs <= clearedAtMs) return;
  let episodes: Record<string, BlockedWaitInterval> | null = null;
  for (const [key, active] of activeByKey) {
    const existing = current.episodes[key];
    const effectiveSince =
      clearedAtMs !== null ? Math.max(active.since, clearedAtMs) : active.since;
    if (nowMs <= effectiveSince) continue;
    const nextUntil = Math.max(existing?.until ?? effectiveSince, nowMs);
    if (
      existing !== undefined &&
      existing.until === nextUntil &&
      existing.since === effectiveSince
    ) {
      continue;
    }
    const updated: BlockedWaitInterval = {
      reasonClass: active.reasonClass,
      since: effectiveSince,
      until: nextUntil,
    };
    episodes ??= { ...current.episodes };
    episodes[key] = updated;
    // Never pass a stale in-memory recordedSince here: mergeBlockedMinutesLogs derives it per clear epoch.
    recordPending(clearedAtMs, null, key, updated);
  }
  if (episodes !== null) {
    publish({ ...current, episodes });
  }
}

function adoptClearFromStorage(stored: BlockedMinutesLog): void {
  if (!isNewerClear(stored.clearedAtMs, state?.clearedAtMs ?? null)) return;
  const clearCutoff = stored.clearedAtMs!;
  if (pending !== null) {
    const postClearEpisodes = Object.fromEntries(
      Object.entries(pending.episodes)
        .filter(([, ep]) => ep.until > clearCutoff)
        .map(([key, ep]) => [key, { ...ep, since: Math.max(ep.since, clearCutoff) }]),
    );
    pending =
      Object.keys(postClearEpisodes).length > 0
        ? { clearedAtMs: clearCutoff, recordedSince: null, episodes: postClearEpisodes }
        : null;
  }
  // Keep `activeByKey` intact so waits still open across the Clear keep accumulating post-clear time.
  publish(stored);
}

function flushPending(now = new Date(), storedOverride?: BlockedMinutesLog | null): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const nowMs = now.getTime();
  const stored = storedOverride === undefined ? readStored(now) : storedOverride;
  if (stored !== null) adoptClearFromStorage(stored);
  if (pending === null) return;
  const incoming: BlockedMinutesLog = {
    recordedSince: pending.recordedSince,
    clearedAtMs: pending.clearedAtMs,
    episodes: pending.episodes,
    archivedMs: {},
  };
  pending = null;
  const merged = mergeBlockedMinutesLogs(stored ?? emptyBlockedMinutesLog(), incoming, nowMs, {
    timeZone: "local",
    retentionDays: BLOCKED_MINUTES_RETENTION_DAYS,
    activeKeys: new Set(activeByKey.keys()),
  });
  save(merged);
  publish(merged);
}

function touchAndFlush(now = new Date()): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const stored = readStored(now);
  if (stored !== null) adoptClearFromStorage(stored);
  touchActiveEpisodes(now.getTime());
  flushPending(now, stored);
}

/** Records the current Needs you threads into the blocked-minutes log. */
export function observeNeedsYouBlocked<
  T extends Pick<EnvironmentThreadShell, "environmentId" | "id">,
>(needsYou: NeedsYouThreads<T>, now = new Date()): void {
  const nowMs = now.getTime();
  const current = load(now);
  const previousActive = activeByKey;
  const activeEpisodes = needsYouBlockedEpisodes(needsYou, nowMs);
  const next = recordNeedsYouBlockedSnapshot({
    log: current,
    activeEpisodes,
    previouslyActive: previousActive,
    nowMs,
    timeZone: "local",
    retentionDays: BLOCKED_MINUTES_RETENTION_DAYS,
  });
  activeByKey = new Map(
    activeEpisodes
      .filter((episode) => next.activeKeys.has(episode.key))
      .map((episode) => [episode.key, { reasonClass: episode.reasonClass, since: episode.since }]),
  );
  if (!next.changed) return;

  if (next.log.recordedSince !== null && next.log.recordedSince !== current.recordedSince) {
    if (pending === null || isNewerClear(next.log.clearedAtMs, pending.clearedAtMs)) {
      pending = {
        clearedAtMs: next.log.clearedAtMs,
        recordedSince: next.log.recordedSince,
        episodes: {},
      };
    } else if (pending.recordedSince === null || next.log.recordedSince < pending.recordedSince) {
      pending.recordedSince = next.log.recordedSince;
    }
  }
  for (const episode of activeEpisodes) {
    const previous = current.episodes[episode.key];
    const updated = next.log.episodes[episode.key];
    if (
      updated !== undefined &&
      (previous === undefined ||
        previous.until !== updated.until ||
        previous.since !== updated.since ||
        previous.reasonClass !== updated.reasonClass)
    ) {
      recordPending(next.log.clearedAtMs, next.log.recordedSince, episode.key, updated);
    }
  }
  for (const previousKey of previousActive.keys()) {
    if (next.activeKeys.has(previousKey)) continue;
    const closed = next.log.episodes[previousKey];
    if (closed !== undefined) {
      recordPending(next.log.clearedAtMs, next.log.recordedSince, previousKey, closed);
    }
  }

  publish(next.log);
  flushTimer ??= setTimeout(() => flushPending(), FLUSH_DELAY_MS);
}

/** Touches active waits and flushes pending updates now; call when hiding or leaving the page. */
export function flushBlockedMinutes(now = new Date()): void {
  touchAndFlush(now);
}

/**
 * Reconciles in-memory state after a cross-tab `storage` event. Never extends open waits and never
 * writes to `localStorage`, so two open tabs cannot ping-pong writes to each other.
 */
export function reconcileBlockedMinutesFromStorage(now = new Date()): BlockedMinutesLog {
  const stored = readStored(now) ?? emptyBlockedMinutesLog();
  adoptClearFromStorage(stored);
  if (pending === null) {
    publish(stored);
    return stored;
  }
  const merged = mergeBlockedMinutesLogs(
    stored,
    {
      recordedSince: pending.recordedSince,
      clearedAtMs: pending.clearedAtMs,
      episodes: pending.episodes,
      archivedMs: {},
    },
    now.getTime(),
    {
      timeZone: "local",
      retentionDays: BLOCKED_MINUTES_RETENTION_DAYS,
      activeKeys: new Set(activeByKey.keys()),
    },
  );
  publish(merged);
  return merged;
}

/**
 * Extends active waits to `now`, flushes pending changes, and returns the merged log for exports.
 */
export function syncBlockedMinutesForExport(now = new Date()): BlockedMinutesLog {
  touchAndFlush(now);
  const stored = readStored(now) ?? load(now);
  publish(stored);
  return stored;
}

export function readBlockedMinutesLog(): BlockedMinutesLog {
  return load();
}

export function hasBlockedMinutesData(log: BlockedMinutesLog): boolean {
  let totalMs = 0;
  for (const ep of Object.values(log.episodes)) {
    if (ep.until > ep.since) totalMs += ep.until - ep.since;
    if (totalMs >= 3_000) return true;
  }
  for (const day of Object.values(log.archivedMs)) {
    for (const reasonClass of NEEDS_YOU_REASON_CLASSES) {
      totalMs += day[reasonClass];
      if (totalMs >= 3_000) return true;
    }
  }
  return false;
}

export function clearBlockedMinutes(now = new Date()): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  pending = null;
  // Keep `activeByKey` so threads still waiting after Clear begin accumulating post-clear time.
  const cleared = emptyBlockedMinutesLog(now.getTime());
  save(cleared);
  publish(cleared);
}

export function subscribeBlockedMinutes(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resetBlockedMinutesForTests(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  state = null;
  activeByKey = new Map();
  pending = null;
  try {
    localStorage.removeItem(BLOCKED_MINUTES_STORAGE_KEY);
  } catch {
    // Tests without a writable localStorage still reset in-memory state.
  }
}
