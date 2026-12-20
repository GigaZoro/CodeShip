import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  BLOCKED_MINUTES_RETENTION_DAYS,
  emptyBlockedMinutesLog,
  mergeBlockedMinutesLogs,
  needsYouBlockedEpisodes,
  pruneBlockedMinutesLog,
  recordNeedsYouBlockedSnapshot,
  type BlockedMinutesLog,
  type BlockedWaitInterval,
} from "@t3tools/client-runtime/state/needs-you-triage";
import {
  NEEDS_YOU_REASON_CLASSES,
  type NeedsYouThreads,
} from "@t3tools/client-runtime/state/thread-inbox";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";

export const BLOCKED_MINUTES_STORAGE_KEY = "t3code:ui-feedback:blocked-minutes:v1";
const FLUSH_DELAY_MS = 2_000;

const BlockedReasonClassSchema = Schema.Literals(NEEDS_YOU_REASON_CLASSES);
const BlockedWaitIntervalSchema = Schema.Struct({
  reasonClass: BlockedReasonClassSchema,
  since: Schema.Number,
  until: Schema.Number,
});
const BlockedDurationMsByClassSchema = Schema.Struct({
  blocked: Schema.Number,
  failed: Schema.Number,
  stalled: Schema.Number,
  review: Schema.Number,
});
const BlockedMinutesLogSchema = Schema.Struct({
  recordedSince: Schema.NullOr(Schema.String),
  episodes: Schema.Record(Schema.String, BlockedWaitIntervalSchema),
  archivedMs: Schema.Record(Schema.String, BlockedDurationMsByClassSchema),
});

let state: BlockedMinutesLog | null = null;
/** Episode keys currently active in this tab's Needs you snapshot. */
let activeKeys: ReadonlySet<string> = new Set();
/** Deltas observed by this tab since the last flush, so flushing never revives cleared history. */
let pending: {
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

function isEmptyLog(log: BlockedMinutesLog): boolean {
  return (
    log.recordedSince === null &&
    Object.keys(log.episodes).length === 0 &&
    Object.keys(log.archivedMs).length === 0
  );
}

function recordPending(
  recordedSince: string | null,
  key: string,
  interval: BlockedWaitInterval,
): void {
  pending ??= { recordedSince, episodes: {} };
  if (
    recordedSince !== null &&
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
  if (activeKeys.size === 0) return;
  const current = load(new Date(nowMs));
  let episodes: Record<string, BlockedWaitInterval> | null = null;
  for (const key of activeKeys) {
    const existing = current.episodes[key];
    if (existing === undefined) continue;
    const nextUntil = Math.max(existing.until, nowMs);
    if (nextUntil === existing.until) continue;
    const updated: BlockedWaitInterval = { ...existing, until: nextUntil };
    episodes ??= { ...current.episodes };
    episodes[key] = updated;
    recordPending(current.recordedSince, key, updated);
  }
  if (episodes !== null) {
    publish({ ...current, episodes });
  }
}

function flush(now = new Date()): void {
  flushTimer = null;
  const nowMs = now.getTime();
  const stored = readStored(now);
  // Another tab explicitly cleared storage: keep only waits observed in `pending` after the clear.
  if (stored !== null && isEmptyLog(stored)) {
    activeKeys = new Set(pending ? Object.keys(pending.episodes) : []);
  }
  touchActiveEpisodes(nowMs);
  if (pending === null) {
    if (stored !== null && isEmptyLog(stored)) publish(stored);
    return;
  }
  const incoming: BlockedMinutesLog = {
    recordedSince: pending.recordedSince,
    episodes: pending.episodes,
    archivedMs: {},
  };
  pending = null;
  const merged = mergeBlockedMinutesLogs(stored ?? emptyBlockedMinutesLog(), incoming, nowMs, {
    timeZone: "local",
    retentionDays: BLOCKED_MINUTES_RETENTION_DAYS,
    activeKeys,
  });
  save(merged);
  publish(merged);
}

/** Records the current Needs you threads into the blocked-minutes log. */
export function observeNeedsYouBlocked<
  T extends Pick<EnvironmentThreadShell, "environmentId" | "id">,
>(needsYou: NeedsYouThreads<T>, now = new Date()): void {
  const nowMs = now.getTime();
  const current = load(now);
  const previousActive = activeKeys;
  const activeEpisodes = needsYouBlockedEpisodes(needsYou, nowMs);
  const next = recordNeedsYouBlockedSnapshot({
    log: current,
    activeEpisodes,
    previouslyActiveKeys: previousActive,
    nowMs,
    timeZone: "local",
    retentionDays: BLOCKED_MINUTES_RETENTION_DAYS,
  });
  activeKeys = next.activeKeys;
  if (!next.changed) return;

  if (next.log.recordedSince !== null && next.log.recordedSince !== current.recordedSince) {
    pending ??= { recordedSince: next.log.recordedSince, episodes: {} };
    if (pending.recordedSince === null || next.log.recordedSince < pending.recordedSince) {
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
      recordPending(next.log.recordedSince, episode.key, updated);
    }
  }
  for (const previousKey of previousActive) {
    if (next.activeKeys.has(previousKey)) continue;
    const closed = next.log.episodes[previousKey];
    if (closed !== undefined) recordPending(next.log.recordedSince, previousKey, closed);
  }

  publish(next.log);
  flushTimer ??= setTimeout(() => flush(), FLUSH_DELAY_MS);
}

/** Touches active waits and flushes pending updates now; call when hiding or leaving the page. */
export function flushBlockedMinutes(now = new Date()): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  flush(now);
}

/**
 * Flushes this tab's waits (extending active ones to `now`) and returns the merged log from
 * storage. Used for exports and cross-tab `storage` updates.
 */
export function syncBlockedMinutes(now = new Date()): BlockedMinutesLog {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (pending !== null || activeKeys.size > 0) {
    flush(now);
  }
  const stored = readStored(now) ?? emptyBlockedMinutesLog();
  if (isEmptyLog(stored)) activeKeys = new Set();
  publish(stored);
  return stored;
}

export function readBlockedMinutesLog(): BlockedMinutesLog {
  return load();
}

export function hasBlockedMinutesData(log: BlockedMinutesLog): boolean {
  return Object.keys(log.episodes).length > 0 || Object.keys(log.archivedMs).length > 0;
}

export function clearBlockedMinutes(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  pending = null;
  activeKeys = new Set();
  const cleared = emptyBlockedMinutesLog();
  save(cleared);
  publish(cleared);
}

export function subscribeBlockedMinutes(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
