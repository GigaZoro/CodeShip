import * as Schema from "effect/Schema";

import {
  getLocalStorageItem,
  removeLocalStorageItem,
  setLocalStorageItem,
} from "../hooks/useLocalStorage";
import { randomUUID } from "../lib/utils";
import {
  LEGACY_USAGE_COUNTERS_STORAGE_KEY as LEGACY_STORAGE_KEY,
  USAGE_COUNTERS_STORAGE_KEY,
} from "./storageKeys";

export { USAGE_COUNTERS_STORAGE_KEY };
const STORAGE_KEY = USAGE_COUNTERS_STORAGE_KEY;
/** Bounds storage: a new key past this cap is dropped, existing keys keep counting. */
const MAX_USAGE_COUNTER_KEYS = 400;
/** Days kept, today included; older days are dropped when counters load or save. */
export const USAGE_RETENTION_DAYS = 60;
const FLUSH_DELAY_MS = 2_000;

const UsageCounts = Schema.Record(Schema.String, Schema.Number);
export type UsageCounts = typeof UsageCounts.Type;

const LegacyUsageCounters = Schema.Struct({ since: Schema.String, counts: UsageCounts });

const UsageCountersDocument = Schema.Struct({
  /** Random per browser profile, so exports from several devices can be added up without overlap. */
  device: Schema.String,
  /** Local calendar day (`YYYY-MM-DD`) to clicks per key. */
  days: Schema.Record(Schema.String, UsageCounts),
  /** Counts saved before counters were dated: one span, never split by day. */
  undated: Schema.optional(
    Schema.Struct({ since: Schema.String, until: Schema.String, counts: UsageCounts }),
  ),
});
export type UsageCounters = typeof UsageCountersDocument.Type;

/** The local calendar day of `date`, as `YYYY-MM-DD`. */
export function localDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/** The local day `days` days before `date`. */
export function dayBefore(date: Date, days: number): string {
  return localDay(new Date(date.getFullYear(), date.getMonth(), date.getDate() - days));
}

function countedKeys(counters: UsageCounters): Set<string> {
  const keys = new Set(Object.keys(counters.undated?.counts ?? {}));
  for (const counts of Object.values(counters.days)) {
    for (const key of Object.keys(counts)) keys.add(key);
  }
  return keys;
}

export function addUsage(
  counters: UsageCounters,
  day: string,
  key: string,
  clicks = 1,
  maxKeys = MAX_USAGE_COUNTER_KEYS,
): UsageCounters {
  const counts = counters.days[day] ?? {};
  const current = counts[key];
  if (current === undefined) {
    const keys = countedKeys(counters);
    if (!keys.has(key) && keys.size >= maxKeys) return counters;
  }
  return {
    ...counters,
    days: { ...counters.days, [day]: { ...counts, [key]: (current ?? 0) + clicks } },
  };
}

function undatedEndedBefore(undated: NonNullable<UsageCounters["undated"]>, day: string): boolean {
  const since = new Date(undated.since);
  const until = new Date(undated.until);
  // A span that cannot be placed in time would never age out and would print "Invalid Date".
  if (Number.isNaN(since.getTime()) || Number.isNaN(until.getTime())) return true;
  return localDay(until) < day;
}

/** Drops days, and the undated span, that ended before the retention window around `now`. */
export function pruneUsage(counters: UsageCounters, now: Date): UsageCounters {
  const oldestKept = dayBefore(now, USAGE_RETENTION_DAYS - 1);
  const staleDays = Object.keys(counters.days).filter((day) => day < oldestKept);
  const staleUndated =
    counters.undated !== undefined && undatedEndedBefore(counters.undated, oldestKept);
  if (staleDays.length === 0 && !staleUndated) return counters;
  const days = Object.fromEntries(
    Object.entries(counters.days).filter(([day]) => day >= oldestKept),
  );
  return staleUndated ? { device: counters.device, days } : { ...counters, days };
}

export function migrateLegacyCounters(
  legacy: typeof LegacyUsageCounters.Type,
  device: string,
  now: Date,
): UsageCounters {
  return Object.keys(legacy.counts).length === 0
    ? { device, days: {} }
    : {
        device,
        days: {},
        undated: { since: legacy.since, until: now.toISOString(), counts: legacy.counts },
      };
}

/** Clicks per key on `fromDay` and later; from every day and the undated span when omitted. */
export function totalUsage(counters: UsageCounters, fromDay?: string): UsageCounts {
  const totals: Record<string, number> = {};
  const add = (counts: UsageCounts) => {
    for (const [key, clicks] of Object.entries(counts)) totals[key] = (totals[key] ?? 0) + clicks;
  };
  if (fromDay === undefined && counters.undated) add(counters.undated.counts);
  for (const [day, counts] of Object.entries(counters.days)) {
    if (fromDay === undefined || day >= fromDay) add(counts);
  }
  return totals;
}

/** When the oldest kept count started, or null when nothing is counted. */
export function usageStart(counters: UsageCounters): Date | null {
  if (counters.undated) return new Date(counters.undated.since);
  const first = Object.keys(counters.days).toSorted()[0];
  // A date-time string without an offset is read in local time, as the day keys are.
  return first === undefined ? null : new Date(`${first}T00:00:00`);
}

let state: UsageCounters | null = null;
/** Clicks not yet saved, by day. Added to what is stored at flush time, so tabs do not overwrite each other. */
let unsaved = new Map<string, Map<string, number>>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function emptyCounters(device = state?.device ?? randomUUID()): UsageCounters {
  return { device, days: {} };
}

function save(counters: UsageCounters): boolean {
  try {
    setLocalStorageItem(STORAGE_KEY, counters, UsageCountersDocument);
    return true;
  } catch (cause) {
    console.warn("Could not save UI usage counters.", cause);
    return false;
  }
}

function readLegacy(): typeof LegacyUsageCounters.Type | null {
  try {
    return getLocalStorageItem(LEGACY_STORAGE_KEY, LegacyUsageCounters);
  } catch (cause) {
    console.warn("Could not read old UI usage counters; dropping them.", cause);
    return null;
  }
}

function readStored(now = new Date()): UsageCounters | null {
  let stored: UsageCounters | null;
  try {
    stored = getLocalStorageItem(STORAGE_KEY, UsageCountersDocument);
  } catch (cause) {
    console.warn("Could not read UI usage counters; starting over.", cause);
    return null;
  }
  if (stored === null) {
    const legacy = readLegacy();
    if (legacy === null) return null;
    // Pruned first, so a span that cannot be placed in time is never stored.
    stored = pruneUsage(migrateLegacyCounters(legacy, emptyCounters().device, now), now);
    // Until the dated copy is stored, the old record is the only one.
    if (save(stored)) {
      try {
        removeLocalStorageItem(LEGACY_STORAGE_KEY);
      } catch (cause) {
        console.warn("Could not remove old UI usage counters.", cause);
      }
    }
  }
  return pruneUsage(stored, now);
}

function load(): UsageCounters {
  state ??= readStored() ?? emptyCounters();
  return state;
}

function publish(next: UsageCounters): void {
  state = next;
  for (const listener of listeners) listener();
}

function flush(): void {
  flushTimer = null;
  if (unsaved.size === 0) return;
  // Another tab's clear left an empty document, so this tab's older counts go too.
  let merged = readStored() ?? emptyCounters();
  for (const [day, counts] of unsaved) {
    for (const [key, clicks] of counts) merged = addUsage(merged, day, key, clicks);
  }
  unsaved = new Map();
  save(merged);
  publish(merged);
}

export function recordUsage(key: string, now = new Date()): void {
  // A tab left open for days would otherwise keep, and count toward the cap, days it no longer shows.
  const current = pruneUsage(load(), now);
  const day = localDay(now);
  const next = addUsage(current, day, key);
  if (next === current) return;
  const counts = unsaved.get(day) ?? new Map<string, number>();
  counts.set(key, (counts.get(key) ?? 0) + 1);
  unsaved.set(day, counts);
  publish(next);
  flushTimer ??= setTimeout(flush, FLUSH_DELAY_MS);
}

/** Writes pending counts now; call when the page is hidden so a quit keeps them. */
export function flushUsageCounters(): void {
  if (flushTimer === null) return;
  clearTimeout(flushTimer);
  flush();
}

/**
 * Saves this tab's clicks, then returns the counts every tab saved; for exports, not rendering.
 * Saves an empty document too, so the device id an export names stays the same.
 */
export function syncUsageCounters(): UsageCounters {
  if (flushTimer !== null) clearTimeout(flushTimer);
  flush();
  const stored = readStored();
  const saved = stored ?? emptyCounters();
  if (stored === null) save(saved);
  publish(saved);
  return saved;
}

export function readUsageCounters(): UsageCounters {
  return load();
}

/** Resets every count and keeps the device id, the stored one when another tab saved it first. */
export function clearUsageCounters(): void {
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = null;
  unsaved = new Map();
  const cleared = emptyCounters(readStored()?.device ?? load().device);
  save(cleared);
  publish(cleared);
}

export function subscribeUsageCounters(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resetUsageCountersForTests(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  state = null;
  unsaved = new Map();
  try {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    // Tests without a writable localStorage still reset in-memory state.
  }
}
