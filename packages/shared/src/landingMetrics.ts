// @effect-diagnostics globalDate:off preferSchemaOverJson:off - a synchronous pure aggregation over landing-record text.
/** Bump when a field of `LandingMetrics` changes meaning or goes away; the server and fleet reports parse this shape. */
export const METRICS_SCHEMA = 1;
const RECORD_SCHEMA = 1;

export const REPORTED_PHASES = [
  "waitForTurn",
  "preWaitCheck",
  "underTurnCheck",
  "windowsCheck",
  "leaseHold",
] as const;
export type LandingPhase = (typeof REPORTED_PHASES)[number];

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
    readonly ran: number;
    readonly failed: number;
    readonly rate: number | null;
  };
  readonly speculative: {
    /** Attempts that started a speculative pre-check. */
    readonly ran: number;
    readonly reused: number;
    /** reused / ran; null when none ran. */
    readonly rate: number | null;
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
  readonly phases: Readonly<Record<LandingPhase, PhaseStats>>;
  /** The day's waitForTurn samples as threshold counts, for pooling across machines. */
  readonly waitForTurnCounts: WaitForTurnCounts;
}

export interface LandingMetrics {
  readonly schema: typeof METRICS_SCHEMA;
  /** Lines that were not a schema-1 landing record. */
  readonly skippedLines: number;
  /** Oldest day first. */
  readonly days: ReadonlyArray<DayMetrics>;
}

interface LandingRecord {
  readonly date: string;
  readonly status: string;
  readonly durationMs: number;
  readonly speculativeReused: boolean | undefined;
  readonly phases: Readonly<Record<string, number>>;
  readonly conflictFiles: ReadonlyArray<string>;
  readonly stage: string | undefined;
  readonly remote: boolean | undefined;
  readonly remoteFallback: string | undefined;
  readonly tree: string | undefined;
  readonly failedStepCount: number;
  readonly windowsFailureCount: number;
}

// landing-record.cjs writes one of a fixed set of lowercase reasons; anything else is not a reason to report.
const REMOTE_FALLBACK_RE = /^[a-z]+(?:-[a-z]+)*$/;

const isMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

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
  if (record.schema !== RECORD_SCHEMA || !Number.isFinite(started)) return null;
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
    date: new Date(started).toISOString().slice(0, 10),
    status: record.status,
    durationMs: record.durationMs,
    speculativeReused:
      typeof record.speculativeReused === "boolean" ? record.speculativeReused : undefined,
    phases,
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
    windowsFailureCount: Array.isArray(record.windowsFailures) ? record.windowsFailures.length : 0,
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
  const underTurnRan = records.filter((record) => record.phases.underTurnCheck !== undefined);
  const underTurnFailed = underTurnRan.filter((record) => record.status === "check-failed").length;
  const speculated = records.filter((record) => record.speculativeReused !== undefined);
  const reused = speculated.filter((record) => record.speculativeReused).length;
  const remoteRan = records.filter((record) => record.remote === true).length;
  const reasons = new Map<string, number>();
  for (const { remoteFallback } of records) {
    if (remoteFallback !== undefined)
      reasons.set(remoteFallback, (reasons.get(remoteFallback) ?? 0) + 1);
  }
  const byReason = Object.fromEntries(reasons);
  const remoteRefused = [...reasons.values()].reduce((sum, count) => sum + count, 0);
  const phases = Object.fromEntries(
    REPORTED_PHASES.map((phase) => {
      const values = records
        .map((record) => record.phases[phase])
        .filter((ms): ms is number => ms !== undefined)
        .sort((a, b) => a - b);
      return [
        phase,
        { count: values.length, p50Ms: percentile(values, 50), p90Ms: percentile(values, 90) },
      ];
    }),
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
    underTurnCheck: {
      ran: underTurnRan.length,
      failed: underTurnFailed,
      rate: ratio(underTurnFailed, underTurnRan.length),
    },
    speculative: { ran: speculated.length, reused, rate: ratio(reused, speculated.length) },
    remote: {
      ran: remoteRan,
      refused: remoteRefused,
      share: ratio(remoteRan, remoteRan + remoteRefused),
      byReason,
    },
    phases,
    waitForTurnCounts: countWaitForTurn(
      records.flatMap((record) =>
        record.phases.waitForTurn === undefined ? [] : [record.phases.waitForTurn],
      ),
    ),
  };
}

/** Aggregates landings.jsonl text, oldest file first, into per-day metrics. */
export function aggregateLandings(
  texts: ReadonlyArray<string>,
  { days }: { readonly days?: number } = {},
): LandingMetrics {
  const byDay = new Map<string, LandingRecord[]>();
  const classes = new Map<LandingRecord, FailureClass>();
  const failedTrees = new Set<string>();
  let skippedLines = 0;
  for (const line of texts.flatMap((text) => text.split("\n"))) {
    if (line.trim() === "") continue;
    const record = parseRecord(line);
    if (!record) {
      skippedLines += 1;
      continue;
    }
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
