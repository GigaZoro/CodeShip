// @effect-diagnostics globalDate:off preferSchemaOverJson:off - a synchronous pure aggregation over landing-record text.
/** Bump when a field of `LandingMetrics` changes meaning or goes away; the server and fleet reports parse this shape. */
export const METRICS_SCHEMA = 1;
// The record schemas landing-record.cjs has written; 2 names `failedStep` and measures a gate wait of zero.
export const isLandingRecordSchema = (value: unknown) => value === 1 || value === 2;

export const REPORTED_PHASES = [
  "waitForTurn",
  "preWaitCheck",
  "underTurnCheck",
  "windowsCheck",
  "leaseHold",
  "localSlotWait",
  "checkSlotWait",
  "turnSlotWait",
  "testCachePublish",
  "rebase",
  "preWaitWindowsCheck",
  "remoteProbe",
  "remoteLand",
] as const;
export type LandingPhase = (typeof REPORTED_PHASES)[number];

// Schema 1 wrote these only when a lander waited, so its values describe the waiters, not every landing.
const GATE_WAITS: ReadonlySet<string> = new Set(["localSlotWait", "checkSlotWait"]);

/** landing-record.cjs's FAILED_STEPS; scripts/landing-metrics.test.ts keeps the two lists equal. */
export const FAILED_STEPS = [
  "install",
  "release-notes",
  "patches",
  "license",
  "format",
  "lint",
  "doc-lines",
  "translations",
  "knip",
  "graphql",
  "server-loads",
  "typecheck",
  "test",
  "react-compiler",
  "render-budget",
  "web-scenarios",
  "timeout",
  "stopped",
  "windows-check",
  "rebase",
  "slot",
  "finalize",
  "push",
  "guard",
  "remote",
  "other",
] as const;
const FAILED_STEP_SET: ReadonlySet<string> = new Set(FAILED_STEPS);

/** The wait lengths the fleet's cap tuning decides on, in minutes: the one source for the tuner and the counts below. */
const WAIT_FOR_TURN_THRESHOLD_MINUTES = {
  fastRaise: 2,
  raise: 10,
  lower: 30,
  fastLower: 60,
} as const;

/**
 * Counts of waits by threshold, which add across machines where medians cannot: the pooled nearest-rank p50 is
 * below a threshold exactly when `below` reaches ceil(count / 2), and above it when `atMost` stays under that.
 */
export interface WaitForTurnCounts {
  readonly count: number;
  readonly below2Min: number;
  readonly below10Min: number;
  readonly atMost30Min: number;
  readonly atMost60Min: number;
}

export const countWaitForTurn = (waitsMs: ReadonlyArray<number>): WaitForTurnCounts => {
  const minutes = WAIT_FOR_TURN_THRESHOLD_MINUTES;
  const where = (test: (ms: number) => boolean) => waitsMs.filter(test).length;
  return {
    count: waitsMs.length,
    below2Min: where((ms) => ms < minutes.fastRaise * 60_000),
    below10Min: where((ms) => ms < minutes.raise * 60_000),
    atMost30Min: where((ms) => ms <= minutes.lower * 60_000),
    atMost60Min: where((ms) => ms <= minutes.fastLower * 60_000),
  };
};

// A check that failed before the wait or under the turn; the time spent on that attempt is lost.
const FAILED_CHECK_STATUSES = new Set(["check-failed", "windows-check-failed"]);

/**
 * Why an attempt did not land, from its record alone. `check-repeat` is a tree that already failed a step;
 * `*-infra` is a failure with no failed step or test line (timeout, install, lost runner).
 */
export const FAILURE_CLASSES = [
  "check-code",
  "check-repeat",
  "check-infra",
  "windows-test",
  "windows-infra",
  "conflict",
  "other",
] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

/** `beforeWait` failed before the attempt queued for the turn; `afterWait` while waiting or under the turn. */
export interface FailureCounts {
  readonly beforeWait: number;
  readonly afterWait: number;
}

export interface PhaseStats {
  /** Attempts that ran the phase. p50Ms and p90Ms are null when none did. */
  readonly count: number;
  readonly p50Ms: number | null;
  readonly p90Ms: number | null;
}

export interface TimeLost {
  readonly attempts: number;
  readonly minutes: number;
}

export interface DayMetrics {
  /** UTC date of the attempts' start, YYYY-MM-DD. */
  readonly date: string;
  readonly attempts: number;
  readonly landings: number;
  readonly attemptMinutes: number;
  readonly failedChecks: {
    readonly attempts: number;
    readonly minutes: number;
    /** Failed-check time over all attempt time, from unrounded durations, 0 to 1; null when no attempt took time. */
    readonly share: number | null;
  };
  /** Attempts that did not land, by why and at which step. */
  readonly failures: Readonly<Record<FailureClass, FailureCounts>>;
  /** The Linux check on the composed tree under the turn: attempts that ran it, how many failed, failed / ran. */
  readonly underTurnCheck: {
    readonly mainMovedBeforeRequest: number;
    readonly ran: number;
    readonly failed: number;
    readonly rate: number | null;
  };
  readonly speculative: {
    readonly skipped: Readonly<Record<string, number>>;
    readonly ran: number;
    readonly reused: number;
    /** reused / ran; null when none ran. */
    readonly rate: number | null;
  };
  /** Installs the checks ran and those they skipped because the checkout already held them; skipped / both. */
  readonly installs: {
    readonly ran: number;
    readonly skipped: number;
    readonly skipRate: number | null;
  };
  /** Test groups check:changed replayed from its cache (hits) and ran (misses); hits / both. */
  readonly testCache: {
    readonly hits: number;
    readonly misses: number;
    readonly hitRate: number | null;
  };
  /**
   * Landings offloaded to a landing host: attempts that ran there, attempts refused because its probe failed, the
   * share that ran (ran / (ran + refused)), and the refusals by reason. A broken SSH setup shows as a falling share.
   */
  readonly remote: {
    readonly ran: number;
    readonly refused: number;
    readonly share: number | null;
    readonly byReason: Readonly<Record<string, number>>;
  };
  /**
   * Every attempt that did not land: its count, minutes and share of all attempt time, by `status` and by the
   * `failedStep` it recorded (`unattributed` for a record without one). Keys with no attempts are left out.
   */
  readonly timeLost: TimeLost & {
    readonly share: number | null;
    readonly byStatus: Readonly<Record<string, TimeLost>>;
    readonly byStep: Readonly<Record<string, TimeLost>>;
  };
  /** localSlotWait plus checkSlotWait, and their share of the time of the attempts that measure them. */
  readonly queueing: { readonly minutes: number; readonly share: number | null };
  readonly phases: Readonly<Record<LandingPhase, PhaseStats>>;
  readonly underTurnCheckByScope: { readonly scoped: PhaseStats; readonly unscoped: PhaseStats };
  /** The day's waitForTurn samples as threshold counts, for pooling across machines. */
  readonly waitForTurnCounts: WaitForTurnCounts;
}

export interface LandingMetrics {
  readonly schema: typeof METRICS_SCHEMA;
  /** Lines that were not a landing record of a known schema. */
  readonly skippedLines: number;
  /** Oldest day first. */
  readonly days: ReadonlyArray<DayMetrics>;
}

interface LandingRecord {
  readonly schema: number;
  readonly startedMs: number;
  readonly date: string;
  readonly failedStep: string | undefined;
  readonly status: string;
  readonly durationMs: number;
  readonly mainMovedBeforeRequest: boolean;
  readonly speculativeReused: boolean;
  readonly speculativeChecks: Record<string, number>;
  readonly phases: Readonly<Record<string, number>>;
  readonly conflictFiles: ReadonlyArray<string>;
  readonly stage: string | undefined;
  readonly remote: boolean | undefined;
  readonly remoteFallback: string | undefined;
  readonly tree: string | undefined;
  readonly failedStepCount: number;
  readonly turnScoped: boolean | undefined;
  readonly windowsFailureCount: number;
  readonly installs: Counts<"ran" | "skipped">;
  readonly testCache: Counts<"hits" | "misses">;
}

type Counts<Key extends string> = Readonly<Record<Key, number>>;

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** A record's tally (landing-record.cjs TALLIES), all zero unless every key is a count. */
function countsOf<Key extends string>(value: unknown, keys: ReadonlyArray<Key>): Counts<Key> {
  const tally = value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
  const valid = keys.every((key) => isCount((tally as Record<string, unknown>)[key]));
  return Object.fromEntries(
    keys.map((key) => [key, valid ? (tally as Record<string, number>)[key] : 0]),
  ) as Counts<Key>;
}

// landing-record.cjs writes one of a fixed set of lowercase reasons and statuses; anything else is not one to report.
const STATUS_RE = /^[a-z]+(?:-[a-z]+)*$/;
const REMOTE_FALLBACK_RE = /^[a-z]+(?:-[a-z]+)*$/;

const isMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

function turnScope(loads: unknown): boolean | undefined {
  if (!loads || typeof loads !== "object" || !("turn" in loads)) return undefined;
  const { turn } = loads;
  if (!turn || typeof turn !== "object" || !("scoped" in turn) || !("arm" in turn))
    return undefined;
  if (turn.arm === "on" && turn.scoped === true) return true;
  if (turn.arm === "off" && turn.scoped === false) return false;
  return undefined;
}

function speculativeCounts(record: Record<string, unknown>): Record<string, number> {
  const counts = record.speculativeChecks;
  if (counts && typeof counts === "object") {
    return Object.fromEntries(
      Object.entries(counts).filter(([name, count]) => STATUS_RE.test(name) && isCount(count)),
    );
  }
  const skip = record.speculativeSkipped;
  if (typeof skip === "string" && STATUS_RE.test(skip) && skip !== "ran") return { [skip]: 1 };
  return { ran: Number(typeof record.speculativeReused === "boolean") };
}

function parseRecord(line: string): LandingRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const started = typeof record.startedAt === "string" ? Date.parse(record.startedAt) : NaN;
  if (!isLandingRecordSchema(record.schema) || !Number.isFinite(started)) return null;
  if (typeof record.status !== "string" || !isMs(record.durationMs)) return null;
  const phases =
    record.phases !== null && typeof record.phases === "object"
      ? Object.fromEntries(
          Object.entries(record.phases as Record<string, unknown>).filter(
            (entry): entry is [string, number] => isMs(entry[1]),
          ),
        )
      : {};
  return {
    schema: record.schema,
    startedMs: started,
    date: new Date(started).toISOString().slice(0, 10),
    status: STATUS_RE.test(record.status) ? record.status : "other",
    failedStep:
      typeof record.failedStep === "string" && FAILED_STEP_SET.has(record.failedStep)
        ? record.failedStep
        : undefined,
    durationMs: record.durationMs,
    mainMovedBeforeRequest: record.mainMovedBeforeRequest === true,
    speculativeReused: record.speculativeReused === true,
    speculativeChecks: speculativeCounts(record),
    phases:
      record.schema === 1
        ? Object.fromEntries(Object.entries(phases).filter(([name]) => !GATE_WAITS.has(name)))
        : phases,
    stage: typeof record.stage === "string" ? record.stage : undefined,
    remote: typeof record.remote === "boolean" ? record.remote : undefined,
    remoteFallback:
      typeof record.remoteFallback === "string" && REMOTE_FALLBACK_RE.test(record.remoteFallback)
        ? record.remoteFallback
        : undefined,
    tree: typeof record.tree === "string" ? record.tree : undefined,
    failedStepCount: Array.isArray(record.failedSteps)
      ? record.failedSteps.filter(
          (step) => (step as { outcome?: unknown } | null)?.outcome === "FAIL",
        ).length
      : 0,
    turnScoped: turnScope(record.checkLoads),
    windowsFailureCount: Array.isArray(record.windowsFailures) ? record.windowsFailures.length : 0,
    installs: countsOf(record.installs, ["ran", "skipped"]),
    testCache: countsOf(record.testCache, ["hits", "misses"]),
    conflictFiles:
      record.status === "conflict" && Array.isArray(record.conflictFiles)
        ? record.conflictFiles.filter(
            (file): file is string => typeof file === "string" && file.length > 0,
          )
        : [],
  };
}

/** Nearest-rank percentile of an ascending list: an observed value, never an interpolation. */
function percentile(sorted: ReadonlyArray<number>, p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

export const roundMinutes = (ms: number) => Math.round((ms / 60_000) * 10) / 10;
const ratio = (part: number, whole: number) =>
  whole > 0 ? Math.round((part / whole) * 1000) / 1000 : null;

/** Attempts and minutes per key, keys sorted so the JSON is stable. */
function timeLostBy(
  records: ReadonlyArray<LandingRecord>,
  keyOf: (record: LandingRecord) => string,
): Record<string, TimeLost> {
  const totals = new Map<string, { attempts: number; ms: number }>();
  for (const record of records) {
    const key = keyOf(record);
    const total = totals.get(key) ?? { attempts: 0, ms: 0 };
    totals.set(key, { attempts: total.attempts + 1, ms: total.ms + record.durationMs });
  }
  return Object.fromEntries(
    [...totals]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, { attempts, ms }]) => [key, { attempts, minutes: roundMinutes(ms) }]),
  );
}

/** Classifies each non-landing attempt; `failedTrees` carries the trees that failed a check earlier, oldest record first. */
function classifyFailures(records: ReadonlyArray<LandingRecord>, failedTrees: Set<string>) {
  const classes = new Map<LandingRecord, FailureClass>();
  for (const record of records) {
    if (record.status === "landed") continue;
    let failureClass: FailureClass = "other";
    if (record.status === "conflict") failureClass = "conflict";
    else if (record.status === "windows-check-failed") {
      failureClass = record.windowsFailureCount > 0 ? "windows-test" : "windows-infra";
    } else if (record.status === "check-failed") {
      const { tree } = record;
      if (record.failedStepCount === 0) failureClass = "check-infra";
      else
        failureClass = tree !== undefined && failedTrees.has(tree) ? "check-repeat" : "check-code";
      if (tree !== undefined && record.failedStepCount > 0) failedTrees.add(tree);
    }
    classes.set(record, failureClass);
  }
  return classes;
}

function summarizeDay(
  date: string,
  records: ReadonlyArray<LandingRecord>,
  classes: ReadonlyMap<LandingRecord, FailureClass>,
): DayMetrics {
  const totalMs = records.reduce((sum, record) => sum + record.durationMs, 0);
  const failed = records.filter((record) => FAILED_CHECK_STATUSES.has(record.status));
  const failedMs = failed.reduce((sum, record) => sum + record.durationMs, 0);
  const failures = Object.fromEntries(
    FAILURE_CLASSES.map((name) => {
      const mine = records.filter((record) => classes.get(record) === name);
      const beforeWait = mine.filter((record) => record.stage === "before-wait").length;
      return [name, { beforeWait, afterWait: mine.length - beforeWait }];
    }),
  ) as Record<FailureClass, FailureCounts>;
  const lost = records.filter((record) => record.status !== "landed");
  const lostMs = lost.reduce((sum, record) => sum + record.durationMs, 0);
  const measuring = records.filter((record) => record.schema >= 2);
  const queuedMs = measuring.reduce(
    (sum, { phases: { localSlotWait = 0, checkSlotWait = 0 } }) =>
      sum + localSlotWait + checkSlotWait,
    0,
  );
  const measuringMs = measuring.reduce((sum, record) => sum + record.durationMs, 0);
  const underTurnRan = records.filter((record) => record.phases.underTurnCheck !== undefined);
  const underTurnFailed = underTurnRan.filter((record) => record.status === "check-failed").length;
  const skipped = new Map<string, number>();
  let ran = 0;
  let reused = 0;
  for (const { speculativeChecks, speculativeReused } of records) {
    const { ran: starts = 0, ...reasons } = speculativeChecks;
    ran += starts;
    if (starts && speculativeReused) reused++;
    for (const [reason, count] of Object.entries(reasons)) {
      if (count) skipped.set(reason, (skipped.get(reason) ?? 0) + count);
    }
  }
  const remoteRan = records.filter((record) => record.remote === true).length;
  const sum = (count: (record: LandingRecord) => number) =>
    records.reduce((total, record) => total + count(record), 0);
  const installsRan = sum((record) => record.installs.ran);
  const installsSkipped = sum((record) => record.installs.skipped);
  const cacheHits = sum((record) => record.testCache.hits);
  const cacheMisses = sum((record) => record.testCache.misses);
  const reasons = new Map<string, number>();
  for (const { remoteFallback } of records) {
    if (remoteFallback !== undefined)
      reasons.set(remoteFallback, (reasons.get(remoteFallback) ?? 0) + 1);
  }
  const byReason = Object.fromEntries(reasons);
  const remoteRefused = [...reasons.values()].reduce((sum, count) => sum + count, 0);
  const stats = (phase: LandingPhase, samples: ReadonlyArray<LandingRecord>) => {
    const values = samples
      .map((record) => record.phases[phase])
      .filter((ms): ms is number => ms !== undefined)
      .sort((a, b) => a - b);
    return { count: values.length, p50Ms: percentile(values, 50), p90Ms: percentile(values, 90) };
  };
  const phases = Object.fromEntries(
    REPORTED_PHASES.map((phase) => [phase, stats(phase, records)]),
  ) as Record<LandingPhase, PhaseStats>;
  return {
    date,
    attempts: records.length,
    landings: records.filter((record) => record.status === "landed").length,
    attemptMinutes: roundMinutes(totalMs),
    failedChecks: {
      attempts: failed.length,
      minutes: roundMinutes(failedMs),
      share: ratio(failedMs, totalMs),
    },
    failures,
    timeLost: {
      attempts: lost.length,
      minutes: roundMinutes(lostMs),
      share: ratio(lostMs, totalMs),
      byStatus: timeLostBy(lost, (record) => record.status),
      byStep: timeLostBy(lost, (record) => record.failedStep ?? "unattributed"),
    },
    queueing: { minutes: roundMinutes(queuedMs), share: ratio(queuedMs, measuringMs) },
    underTurnCheck: {
      mainMovedBeforeRequest: underTurnRan.filter((record) => record.mainMovedBeforeRequest).length,
      ran: underTurnRan.length,
      failed: underTurnFailed,
      rate: ratio(underTurnFailed, underTurnRan.length),
    },
    speculative: { ran, reused, rate: ratio(reused, ran), skipped: Object.fromEntries(skipped) },
    installs: {
      ran: installsRan,
      skipped: installsSkipped,
      skipRate: ratio(installsSkipped, installsRan + installsSkipped),
    },
    testCache: {
      hits: cacheHits,
      misses: cacheMisses,
      hitRate: ratio(cacheHits, cacheHits + cacheMisses),
    },
    remote: {
      ran: remoteRan,
      refused: remoteRefused,
      share: ratio(remoteRan, remoteRan + remoteRefused),
      byReason,
    },
    phases,
    underTurnCheckByScope: {
      scoped: stats(
        "underTurnCheck",
        records.filter((record) => record.turnScoped === true),
      ),
      unscoped: stats(
        "underTurnCheck",
        records.filter((record) => record.turnScoped === false),
      ),
    },
    waitForTurnCounts: countWaitForTurn(
      records.flatMap((record) =>
        record.phases.waitForTurn === undefined ? [] : [record.phases.waitForTurn],
      ),
    ),
  };
}

/** Aggregates landings.jsonl texts, from one clone or several, into per-day metrics. */
export function aggregateLandings(
  texts: ReadonlyArray<string>,
  { days }: { readonly days?: number } = {},
): LandingMetrics {
  const byDay = new Map<string, LandingRecord[]>();
  const classes = new Map<LandingRecord, FailureClass>();
  const failedTrees = new Set<string>();
  let skippedLines = 0;
  const records: LandingRecord[] = [];
  for (const line of texts.flatMap((text) => text.split("\n"))) {
    if (line.trim() === "") continue;
    const record = parseRecord(line);
    if (record) records.push(record);
    else skippedLines += 1;
  }
  // Several clones' files interleave in time, and a repeated failure is the later one, whichever file it is in.
  records.sort((a, b) => a.startedMs - b.startedMs);
  for (const record of records) {
    for (const [attempt, failureClass] of classifyFailures([record], failedTrees)) {
      classes.set(attempt, failureClass);
    }
    byDay.set(record.date, [...(byDay.get(record.date) ?? []), record]);
  }
  const dates = [...byDay.keys()].sort();
  const kept = days === undefined ? dates : dates.slice(Math.max(0, dates.length - days));
  return {
    schema: METRICS_SCHEMA,
    skippedLines,
    days: kept.map((date) => summarizeDay(date, byDay.get(date)!, classes)),
  };
}

/** Counts each path once per conflict attempt in the selected UTC dates. Keep paths out of fleet metrics. */
export function summarizeLandingConflicts(
  texts: ReadonlyArray<string>,
  dates: ReadonlySet<string>,
) {
  const counts = new Map<string, number>();
  let withoutPaths = 0;
  for (const text of texts) {
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      const record = parseRecord(line);
      if (!record || record.status !== "conflict" || !dates.has(record.date)) continue;
      if (record.conflictFiles.length === 0) withoutPaths += 1;
      for (const file of new Set(record.conflictFiles)) {
        counts.set(file, (counts.get(file) ?? 0) + 1);
      }
    }
  }
  return {
    files: [...counts].sort(([a, aCount], [b, bCount]) => bCount - aCount || a.localeCompare(b)),
    withoutPaths,
  };
}

const REGRESSION_FACTOR = 1.3;
const REGRESSION_MIN_BASELINE_DAYS = 3;
const REGRESSION_MIN_CHECKS = 3;

/**
 * The days whose underTurnCheck p50 is over 1.3 times the median of the p50s of all earlier days, once at least three
 * earlier days and three checks that day exist. A CPU-weight or load change that slows the check under the turn shows
 * here before it shows in the wait for the turn.
 */
export function underTurnCheckRegressions(metrics: LandingMetrics): ReadonlyArray<string> {
  const earlier: number[] = [];
  const flagged: string[] = [];
  for (const day of metrics.days) {
    const { count, p50Ms } = day.phases.underTurnCheck;
    if (p50Ms === null || count === 0) continue;
    if (earlier.length >= REGRESSION_MIN_BASELINE_DAYS && count >= REGRESSION_MIN_CHECKS) {
      const baseline = percentile(
        [...earlier].sort((a, b) => a - b),
        50,
      )!;
      if (p50Ms > baseline * REGRESSION_FACTOR) flagged.push(day.date);
    }
    earlier.push(p50Ms);
  }
  return flagged;
}
