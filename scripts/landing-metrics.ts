// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - a synchronous read-only report over local files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { GIT_OUTPUT_MAX_BYTES } from "../.github/scripts/git-limits.cjs";
import {
  aggregateLandings,
  FAILURE_CLASSES,
  METRICS_SCHEMA,
  REPORTED_PHASES,
  roundMinutes,
  summarizeLandingConflicts,
  underTurnCheckRegressions,
  type LandingMetrics,
} from "@t3tools/shared/landingMetrics";
import { reportApprovals, renderApprovalMetrics } from "./approval-metrics.ts";
import { nonBlankPath, parseCommandLine, positiveInteger } from "./lib/command-line.ts";

const HELP = `Usage:
  node scripts/landing-metrics.ts [--json] [--days <n>] [--file <landings.jsonl>]... [--approvals <db>]

Reads the landing records that .github/scripts/landing-record.cjs appends to
<git-common-dir>/t3-landing/landings.jsonl (and the rotated landings.1.jsonl) and prints,
per UTC day: attempts, landings, failed-check minutes and their share of all landing time,
the time lost to every attempt that did not land and the queueing share, speculative
pre-check reuse, the installs skipped as unchanged, the test groups the check cache replayed, the share that ran on the landing host and why the rest were refused,
p50/p90 of each phase (${REPORTED_PHASES.join(", ")}),
the failed attempts by class (code, repeat, infra, Windows, conflict) and the time lost by
status and by failed step. The text report also ranks the most frequently conflicted paths.
It never writes anything.

--json   Prints the report as one JSON object (schema ${METRICS_SCHEMA}); it holds no branch, commit,
         path or machine name, so it can be posted as is.
--days   Keeps only the newest <n> days.
--file   Reads this file instead of the clone's records. Repeat it to report the fleet from each
         machine's copied files: records merge before the percentiles are taken.
--approvals
         Adds the approval metrics (see scripts/approval-metrics.ts) of this statev2.sqlite copy,
         over --days days (14 without it).`;

const duration = (ms: number | null) =>
  ms === null ? "-" : ms < 120_000 ? `${Math.round(ms / 1000)}s` : `${roundMinutes(ms)}m`;
const percent = (share: number | null) => (share === null ? "-" : `${Math.round(share * 100)}%`);
const DISPLAYED_CONFLICT_FILES = 10;

export function renderLandingConflicts(
  texts: ReadonlyArray<string>,
  metrics: LandingMetrics,
): string {
  const dates = new Set(metrics.days.map((day) => day.date));
  const { files, withoutPaths } = summarizeLandingConflicts(texts, dates);
  if (files.length === 0 && withoutPaths === 0) return "";
  const lines = files.length > 0 ? ["Most frequent landing conflicts (attempts per file)"] : [];
  for (const [file, count] of files.slice(0, DISPLAYED_CONFLICT_FILES)) {
    lines.push(`  ${count}  ${JSON.stringify(file)}`);
  }
  if (files.length > DISPLAYED_CONFLICT_FILES) {
    lines.push(`  ${files.length - DISPLAYED_CONFLICT_FILES} more file(s)`);
  }
  if (withoutPaths > 0) lines.push(`${withoutPaths} conflict attempt(s) with no recorded paths.`);
  return lines.join("\n");
}

function remoteCell(remote: LandingMetrics["days"][number]["remote"]): string {
  const reasons = Object.entries(remote.byReason)
    .map(([reason, count]) => `${reason} ${count}`)
    .join(", ");
  const summary = `${remote.ran}/${remote.refused} (${percent(remote.share)})`;
  return reasons ? `${summary}: ${reasons}` : summary;
}

export function renderLandingMetrics(metrics: LandingMetrics): string {
  const skipped =
    metrics.skippedLines > 0 ? [`${metrics.skippedLines} unreadable line(s) skipped.`] : [];
  if (metrics.days.length === 0) return ["No landing records.", ...skipped].join("\n");
  const lines = [
    "| day | attempts | landed | failed-check min (share) | lost min (share) | queueing min (share) | speculative reused | install skipped | test cache hits | remote ran/refused (share) |",
    "| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |",
  ];
  for (const day of metrics.days) {
    lines.push(
      `| ${day.date} | ${day.attempts} | ${day.landings} | ${day.failedChecks.minutes} (${percent(day.failedChecks.share)}) | ${day.timeLost.minutes} (${percent(day.timeLost.share)}) | ${day.queueing.minutes} (${percent(day.queueing.share)}) | ${day.speculative.reused}/${day.speculative.ran} (${percent(day.speculative.rate)}) | ${day.installs.skipped}/${day.installs.ran + day.installs.skipped} (${percent(day.installs.skipRate)}) | ${day.testCache.hits}/${day.testCache.hits + day.testCache.misses} (${percent(day.testCache.hitRate)}) | ${remoteCell(day.remote)} |`,
    );
  }
  for (const { date, speculative, underTurnCheck } of metrics.days) {
    if (underTurnCheck.ran) {
      lines.push(
        "",
        `${date} under-turn checks where main moved before the request — ${underTurnCheck.mainMovedBeforeRequest}/${underTurnCheck.ran}`,
      );
    }
    const reasons = Object.entries(speculative.skipped).map(
      ([reason, count]) => `${reason} ${count}`,
    );
    if (reasons.length) lines.push("", `${date} skipped early checks — ${reasons.join(", ")}`);
  }
  lines.push(
    "",
    "Phases p50/p90 (attempts that ran them)",
    `| day | ${REPORTED_PHASES.join(" | ")} |`,
    `| :-- | ${REPORTED_PHASES.map(() => "--:").join(" | ")} |`,
  );
  for (const day of metrics.days) {
    const phases = REPORTED_PHASES.map((phase) => {
      const stats = day.phases[phase];
      return stats.count === 0
        ? "-"
        : `${duration(stats.p50Ms)}/${duration(stats.p90Ms)} (${stats.count})`;
    });
    lines.push(`| ${day.date} | ${phases.join(" | ")} |`);
  }
  const withScopes = metrics.days.filter((day) => day.underTurnCheckByScope.scoped.count > 0);
  if (withScopes.length > 0) {
    lines.push("", "underTurnCheck p50 by CPU-weighted scope (weighted / unweighted)");
    for (const day of metrics.days) {
      const { scoped, unscoped } = day.underTurnCheckByScope;
      lines.push(
        `  ${day.date}  ${duration(scoped.p50Ms)} (${scoped.count}) / ${duration(unscoped.p50Ms)} (${unscoped.count})`,
      );
    }
  }
  const regressions = underTurnCheckRegressions(metrics);
  if (regressions.length > 0) {
    lines.push(
      "",
      `underTurnCheck p50 regressed (over 1.3x the earlier days): ${regressions.join(", ")}`,
    );
  }
  if (skipped.length > 0) lines.push("", ...skipped);
  return lines.join("\n");
}

const lostCells = (lost: Readonly<Record<string, { attempts: number; minutes: number }>>) =>
  Object.entries(lost)
    .sort(([, a], [, b]) => b.minutes - a.minutes)
    .map(([key, { attempts, minutes }]) => `${key} ${minutes}m (${attempts})`)
    .join(", ");

/** One row per day with lost time, by status and by failed step, the costliest first; empty when nothing failed. */
export function renderTimeLost(metrics: LandingMetrics): string {
  const rows = metrics.days
    .filter((day) => day.timeLost.attempts > 0)
    .map(
      (day) =>
        `| ${day.date} | ${lostCells(day.timeLost.byStatus)} | ${lostCells(day.timeLost.byStep)} |`,
    );
  if (rows.length === 0) return "";
  return [
    "Time lost to attempts that did not land (minutes, attempts)",
    "| day | by status | by failed step |",
    "| :-- | :-- | :-- |",
    ...rows,
  ].join("\n");
}

/** One row per day and failure class with its before-wait / after-wait counts; empty when nothing failed. */
export function renderLandingFailures(metrics: LandingMetrics): string {
  const rows = metrics.days.flatMap((day) => {
    const cells = FAILURE_CLASSES.map((name) => {
      const { beforeWait, afterWait } = day.failures[name];
      return beforeWait + afterWait === 0 ? "-" : `${beforeWait}/${afterWait}`;
    });
    if (cells.every((cell) => cell === "-")) return [];
    const check = day.underTurnCheck;
    return [
      `| ${day.date} | ${cells.join(" | ")} | ${check.failed}/${check.ran} (${percent(check.rate)}) |`,
    ];
  });
  if (rows.length === 0) return "";
  return [
    "Failed attempts by class (before the wait / after it)",
    `| day | ${FAILURE_CLASSES.join(" | ")} | under-turn check failed |`,
    `| :-- | ${FAILURE_CLASSES.map(() => "--:").join(" | ")} | --: |`,
    ...rows,
  ].join("\n");
}

export function parseLandingMetricsArguments(argv: ReadonlyArray<string>) {
  const { values } = parseCommandLine({
    args: [...argv],
    options: {
      json: { type: "boolean", default: false },
      days: { type: "string" },
      file: { type: "string", multiple: true },
      approvals: { type: "string" },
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
    files: (values.file ?? []).map((file) => nonBlankPath(file, "--file")),
    approvals:
      values.approvals === undefined ? undefined : nonBlankPath(values.approvals, "--approvals"),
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
    const files = options.files.length > 0 ? options.files : defaultFiles();
    const texts = files.map((file) => NodeFS.readFileSync(file, "utf8"));
    const metrics = aggregateLandings(
      texts,
      options.days === undefined ? {} : { days: options.days },
    );
    const approvals =
      options.approvals === undefined
        ? undefined
        : reportApprovals(options.approvals, options.days);
    if (options.json) {
      console.log(
        JSON.stringify(
          { ...metrics, underTurnCheckRegressions: underTurnCheckRegressions(metrics), approvals },
          null,
          2,
        ),
      );
    } else {
      const sections = [
        renderLandingMetrics(metrics),
        renderLandingFailures(metrics),
        renderTimeLost(metrics),
        renderLandingConflicts(texts, metrics),
        approvals === undefined ? "" : renderApprovalMetrics(approvals),
      ];
      console.log(sections.filter(Boolean).join("\n\n"));
    }
  }
}
