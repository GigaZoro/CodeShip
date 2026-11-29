// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off - a synchronous read-only report over local files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { GIT_OUTPUT_MAX_BYTES } from "../.github/scripts/git-history.cjs";
import { nonBlankPath, parseCommandLine, positiveInteger } from "./lib/command-line.ts";

/** Bump when a field of `LandingMetrics` changes meaning or goes away; later tasks parse this shape. */
export const METRICS_SCHEMA = 1;
const RECORD_SCHEMA = 1;

const HELP = `Usage:
  node scripts/landing-metrics.ts [--json] [--days <n>] [--file <landings.jsonl>]

Reads the landing records that .github/scripts/landing-record.cjs appends to
<git-common-dir>/t3-landing/landings.jsonl (and the rotated landings.1.jsonl) and prints,
per UTC day: attempts, landings, failed-check minutes and their share of all landing time,
speculative pre-check reuse, and p50/p90 of waitForTurn, preWaitCheck, underTurnCheck,
windowsCheck and leaseHold. It never writes anything.

--json   Prints the report as one JSON object (schema ${METRICS_SCHEMA}); it holds no branch, commit,
         path or machine name, so it can be posted as is.
--days   Keeps only the newest <n> days.
--file   Reads this file instead of the clone's records.`;

export const REPORTED_PHASES = [
  "waitForTurn",
  "preWaitCheck",
  "underTurnCheck",
  "windowsCheck",
  "leaseHold",
] as const;
type Phase = (typeof REPORTED_PHASES)[number];

// A check that failed before the wait or under the turn; the time spent on that attempt is lost.
const FAILED_CHECK_STATUSES = new Set(["check-failed", "windows-check-failed"]);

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
  readonly speculative: {
    /** Attempts that started a speculative pre-check. */
    readonly ran: number;
    readonly reused: number;
    /** reused / ran; null when none ran. */
    readonly rate: number | null;
  };
  readonly phases: Readonly<Record<Phase, PhaseStats>>;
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
}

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
  };
}

/** Nearest-rank percentile of an ascending list: an observed value, never an interpolation. */
function percentile(sorted: ReadonlyArray<number>, p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

const minutes = (ms: number) => Math.round((ms / 60_000) * 10) / 10;
const ratio = (part: number, whole: number) =>
  whole > 0 ? Math.round((part / whole) * 1000) / 1000 : null;

function summarizeDay(date: string, records: ReadonlyArray<LandingRecord>): DayMetrics {
  const totalMs = records.reduce((sum, record) => sum + record.durationMs, 0);
  const failed = records.filter((record) => FAILED_CHECK_STATUSES.has(record.status));
  const failedMs = failed.reduce((sum, record) => sum + record.durationMs, 0);
  const speculated = records.filter((record) => record.speculativeReused !== undefined);
  const reused = speculated.filter((record) => record.speculativeReused).length;
  const phases = Object.fromEntries(
    REPORTED_PHASES.map((phase) => {
      const values = records
        .map((record) => record.phases[phase])
        .filter((ms): ms is number => ms !== undefined)
        .toSorted((a, b) => a - b);
      return [
        phase,
        { count: values.length, p50Ms: percentile(values, 50), p90Ms: percentile(values, 90) },
      ];
    }),
  ) as Record<Phase, PhaseStats>;
  return {
    date,
    attempts: records.length,
    landings: records.filter((record) => record.status === "landed").length,
    attemptMinutes: minutes(totalMs),
    failedChecks: {
      attempts: failed.length,
      minutes: minutes(failedMs),
      share: ratio(failedMs, totalMs),
    },
    speculative: { ran: speculated.length, reused, rate: ratio(reused, speculated.length) },
    phases,
  };
}

/** Aggregates landings.jsonl text, oldest file first, into per-day metrics. */
export function aggregateLandings(
  texts: ReadonlyArray<string>,
  { days }: { readonly days?: number } = {},
): LandingMetrics {
  const byDay = new Map<string, LandingRecord[]>();
  let skippedLines = 0;
  for (const line of texts.flatMap((text) => text.split("\n"))) {
    if (line.trim() === "") continue;
    const record = parseRecord(line);
    if (!record) {
      skippedLines += 1;
      continue;
    }
    byDay.set(record.date, [...(byDay.get(record.date) ?? []), record]);
  }
  const dates = [...byDay.keys()].toSorted();
  const kept = days === undefined ? dates : dates.slice(Math.max(0, dates.length - days));
  return {
    schema: METRICS_SCHEMA,
    skippedLines,
    days: kept.map((date) => summarizeDay(date, byDay.get(date)!)),
  };
}

const duration = (ms: number | null) =>
  ms === null ? "-" : ms < 120_000 ? `${Math.round(ms / 1000)}s` : `${minutes(ms)}m`;
const percent = (share: number | null) => (share === null ? "-" : `${Math.round(share * 100)}%`);

export function renderLandingMetrics(metrics: LandingMetrics): string {
  const skipped =
    metrics.skippedLines > 0 ? [`${metrics.skippedLines} unreadable line(s) skipped.`] : [];
  if (metrics.days.length === 0) return ["No landing records.", ...skipped].join("\n");
  const lines = [
    `| day | attempts | landed | failed-check min (share) | speculative reused | ${REPORTED_PHASES.map((phase) => `${phase} p50/p90`).join(" | ")} |`,
    `| :-- | --: | --: | --: | --: | ${REPORTED_PHASES.map(() => "--:").join(" | ")} |`,
  ];
  for (const day of metrics.days) {
    const phases = REPORTED_PHASES.map((phase) => {
      const stats = day.phases[phase];
      return stats.count === 0
        ? "-"
        : `${duration(stats.p50Ms)}/${duration(stats.p90Ms)} (${stats.count})`;
    });
    lines.push(
      `| ${day.date} | ${day.attempts} | ${day.landings} | ${day.failedChecks.minutes} (${percent(day.failedChecks.share)}) | ${day.speculative.reused}/${day.speculative.ran} (${percent(day.speculative.rate)}) | ${phases.join(" | ")} |`,
    );
  }
  if (skipped.length > 0) lines.push("", ...skipped);
  return lines.join("\n");
}

export function parseLandingMetricsArguments(argv: ReadonlyArray<string>) {
  const { values } = parseCommandLine({
    args: [...argv],
    options: {
      json: { type: "boolean", default: false },
      days: { type: "string" },
      file: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    if (argv.length > 1) throw new Error("--help must be used alone.");
    return { command: "help" } as const;
  }
  return {
    command: "report",
    json: values.json,
    days: values.days === undefined ? undefined : positiveInteger(values.days, "--days"),
    file: values.file === undefined ? undefined : nonBlankPath(values.file, "--file"),
  } as const;
}

/** The clone's record files, rotated one first; missing files are left out. */
function defaultFiles(): string[] {
  const commonDir = NodeChildProcess.execFileSync("git", ["rev-parse", "--git-common-dir"], {
    encoding: "utf8",
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
  }).trim();
  const folder = NodePath.join(NodePath.resolve(commonDir), "t3-landing");
  return ["landings.1.jsonl", "landings.jsonl"]
    .map((name) => NodePath.join(folder, name))
    .filter((file) => NodeFS.existsSync(file));
}

if (import.meta.main) {
  const options = parseLandingMetricsArguments(process.argv.slice(2));
  if (options.command === "help") {
    console.log(HELP);
  } else {
    const files = options.file ? [options.file] : defaultFiles();
    const texts = files.map((file) => NodeFS.readFileSync(file, "utf8"));
    const metrics = aggregateLandings(
      texts,
      options.days === undefined ? {} : { days: options.days },
    );
    console.log(options.json ? JSON.stringify(metrics, null, 2) : renderLandingMetrics(metrics));
  }
}
