import {
  BLOCKED_MINUTES_RETENTION_DAYS,
  type BlockedMinutesByClass,
  type BlockedMinutesSummary,
} from "@t3tools/client-runtime/state/needs-you-blocked-minutes";
import {
  NEEDS_YOU_REASON_CLASSES,
  type NeedsYouReasonClass,
} from "@t3tools/client-runtime/state/thread-inbox";

import { COMMAND_SOURCES, type CommandSource } from "../shortcuts/commandRuns";
import type { UiCapture } from "./captureStore";
import {
  dayBefore,
  localDay,
  totalUsage,
  USAGE_RETENTION_DAYS,
  usageStart,
  type UsageCounters,
  type UsageCounts,
} from "./usageCounters";
import { parseCommandUsageKey, USAGE_AREAS, type UsageArea } from "./usageTarget";

const AREA_TITLES: Readonly<Record<UsageArea, string>> = {
  nav: "Nav rail",
  details: "Thread details",
  composer: "Composer",
};

function escapeCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function code(value: string): string {
  return `\`${value.replaceAll("`", "'")}\``;
}

function list(values: ReadonlyArray<string>): string {
  return values.length > 0 ? values.join("; ") : "none";
}

function captureSection(capture: UiCapture): string {
  const lines = [
    `### ${capture.createdAt}${capture.note ? `: ${capture.note.replaceAll("\n", " ")}` : ""}`,
    "",
    `- Route: ${code(capture.route)}`,
    `- Under the pointer: ${capture.componentIds.length > 0 ? capture.componentIds.map(code).join(" < ") : "nothing marked"}`,
    `- Notices: ${list(capture.notices)}`,
    `- Panels: ${list(capture.panels)}`,
    `- Viewport: ${capture.viewport.width}×${capture.viewport.height}, theme ${capture.theme}, density ${capture.density}`,
    `- Screenshot: ${capture.hasScreenshot ? "yes (kept in the app, Settings > Diagnostics > UI feedback)" : "no"}`,
  ];
  return lines.join("\n");
}

const SOURCE_TITLES: Readonly<Record<CommandSource, string>> = {
  keybinding: "Keybinding",
  palette: "Palette",
  menu: "Menu",
};

function byCount([leftKey, left]: [string, number], [rightKey, right]: [string, number]): number {
  return right - left || leftKey.localeCompare(rightKey);
}

function areaTables(all: UsageCounts, week: UsageCounts): string[] {
  const lines: string[] = [];
  for (const area of USAGE_AREAS) {
    const rows = Object.entries(all)
      .filter(([key]) => key.startsWith(`${area}:`))
      .toSorted(byCount);
    if (rows.length === 0) continue;
    lines.push(
      `### ${AREA_TITLES[area]}`,
      "",
      "| Control | Last 7 days | All |",
      "| --- | ---: | ---: |",
    );
    for (const [key, count] of rows) {
      lines.push(`| ${escapeCell(key.slice(area.length + 1))} | ${week[key] ?? 0} | ${count} |`);
    }
    lines.push("");
  }
  return lines;
}

function commandTable(all: UsageCounts): string[] {
  const bySource = new Map<string, Partial<Record<CommandSource, number>>>();
  for (const [key, count] of Object.entries(all)) {
    const parsed = parseCommandUsageKey(key);
    if (parsed === null) continue;
    const row = bySource.get(parsed.command) ?? {};
    row[parsed.source] = count;
    bySource.set(parsed.command, row);
  }
  if (bySource.size === 0) return [];
  const total = (row: Partial<Record<CommandSource, number>>) =>
    COMMAND_SOURCES.reduce((sum, source) => sum + (row[source] ?? 0), 0);
  const rows = [...bySource].toSorted(
    ([leftCommand, left], [rightCommand, right]) =>
      total(right) - total(left) || leftCommand.localeCompare(rightCommand),
  );
  return [
    "### Commands",
    "",
    `| Command | ${COMMAND_SOURCES.map((source) => SOURCE_TITLES[source]).join(" | ")} |`,
    `| --- | ${COMMAND_SOURCES.map(() => "---:").join(" | ")} |`,
    ...rows.map(
      ([command, row]) =>
        `| ${escapeCell(command)} | ${COMMAND_SOURCES.map((source) => row[source] ?? 0).join(" | ")} |`,
    ),
    "",
  ];
}

function dayLines(counters: UsageCounters): string[] {
  const days = Object.entries(counters.days).toSorted(([left], [right]) =>
    right.localeCompare(left),
  );
  if (days.length === 0) return [];
  return [
    "### By day",
    "",
    ...days.map(
      ([day, counts]) =>
        `- ${day}: ${Object.entries(counts)
          .toSorted(byCount)
          .map(([key, count]) => `${code(key)} ${count}`)
          .join("; ")}`,
    ),
    "",
  ];
}

function countersSection(counters: UsageCounters, now: Date): string {
  const lines = [
    "## Usage counters",
    "",
    `Device ${code(counters.device)}. Each export holds every kept day, so to merge devices add up the newest export of each device.`,
  ];
  const start = usageStart(counters);
  if (start === null) return [...lines, "", "Nothing counted yet."].join("\n");
  const weekStart = dayBefore(now, 6);
  lines.push(
    `Counted by local day from ${localDay(start)} to ${localDay(now)}; days older than ${USAGE_RETENTION_DAYS} are dropped. Last 7 days: ${weekStart} to ${localDay(now)}.`,
  );
  if (counters.undated) {
    lines.push(
      `Counts from ${counters.undated.since} to ${counters.undated.until} have no day; they are in All only.`,
    );
  }
  const all = totalUsage(counters);
  return [
    ...lines,
    "",
    ...areaTables(all, totalUsage(counters, weekStart)),
    ...commandTable(all),
    ...dayLines(counters),
  ]
    .join("\n")
    .trimEnd();
}

const REASON_CLASS_TITLES: Readonly<Record<NeedsYouReasonClass, string>> = {
  blocked: "Blocked",
  failed: "Failed",
  stalled: "Stalled",
  review: "Review",
};

function formatMinutes(value: number): string {
  return value.toFixed(1);
}

function formatClassBreakdown(byClass: BlockedMinutesByClass): string {
  return NEEDS_YOU_REASON_CLASSES.map(
    (reasonClass) => `${code(reasonClass)} ${formatMinutes(byClass[reasonClass])}`,
  ).join(", ");
}

function formatTrendLine(summary: BlockedMinutesSummary, recordedSince: string | null): string {
  const { last7Days } = summary;
  if (last7Days.previousTotal === null) {
    const since = recordedSince ? `; recording since ${recordedSince}` : "";
    return `- 7-day trend: not enough history yet (needs 14 days${since})`;
  }
  const delta = last7Days.deltaMinutes ?? 0;
  const absDelta = formatMinutes(Math.abs(delta));
  const signedDelta = delta === 0 ? "0.0" : `${delta > 0 ? "+" : "-"}${absDelta}`;
  const signedPercent =
    last7Days.deltaPercent === null
      ? null
      : `${last7Days.deltaPercent > 0 ? "+" : ""}${last7Days.deltaPercent}%`;
  const trend =
    last7Days.direction === "flat"
      ? `flat (${signedDelta} min${signedPercent === null ? "" : `, ${signedPercent}`})`
      : `${last7Days.direction} ${absDelta} min${signedPercent === null ? "" : ` (${signedPercent})`}`;
  return `- 7-day trend: ${trend} vs prior 7 days (${formatMinutes(last7Days.previousTotal)} min)`;
}

function blockedMinutesSection(
  device: string,
  blockedMinutes: {
    readonly recordedSince: string | null;
    readonly summary: BlockedMinutesSummary;
  },
): string {
  const { recordedSince, summary } = blockedMinutes;
  const lines = [
    "## Needs you blocked minutes",
    "",
    `Device ${code(device)}. Agent-minutes threads waited in Needs you, measured from each thread's \`since\` time across connected environments. Linked desktops see the same fleet, so compare machines side by side or take the larger daily figure rather than adding them.`,
  ];
  if (recordedSince === null && summary.days.length === 0) {
    return [...lines, "", "No blocked agent-minutes recorded yet."].join("\n");
  }
  if (recordedSince !== null) {
    lines.push(
      `Recorded by local day since ${recordedSince}; days older than ${BLOCKED_MINUTES_RETENTION_DAYS} are dropped.`,
    );
  }
  lines.push(
    "",
    `- Today (${summary.today.day}): ${formatMinutes(summary.today.total)} min (${formatClassBreakdown(summary.today.byClass)})`,
    `- Last 7 days (${summary.last7Days.from} to ${summary.last7Days.to}): ${formatMinutes(summary.last7Days.total)} min total, ${formatMinutes(summary.last7Days.dailyAverage)} min/day avg (${formatClassBreakdown(summary.last7Days.byClass)})`,
    formatTrendLine(summary, recordedSince),
  );
  if (summary.days.length > 0) {
    const classHeaders = NEEDS_YOU_REASON_CLASSES.map(
      (reasonClass) => REASON_CLASS_TITLES[reasonClass],
    ).join(" | ");
    const classSeparators = NEEDS_YOU_REASON_CLASSES.map(() => "---:").join(" | ");
    lines.push(
      "",
      "### Blocked minutes by day",
      "",
      `| Day | Total (min) | ${classHeaders} |`,
      `| --- | ---: | ${classSeparators} |`,
      ...summary.days.map(
        (day) =>
          `| ${day.day} | ${formatMinutes(day.total)} | ${NEEDS_YOU_REASON_CLASSES.map((reasonClass) => formatMinutes(day.byClass[reasonClass])).join(" | ")} |`,
      ),
    );
  }
  return lines.join("\n");
}

export function uiFeedbackMarkdown(input: {
  readonly captures: ReadonlyArray<UiCapture>;
  readonly counters: UsageCounters;
  readonly blockedMinutes: {
    readonly recordedSince: string | null;
    readonly summary: BlockedMinutesSummary;
  };
  readonly now: Date;
}): string {
  const captures = input.captures.toSorted((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  );
  return [
    "# CodeShip UI feedback",
    "",
    `Exported ${input.now.toISOString()}. ${captures.length} capture${captures.length === 1 ? "" : "s"}.`,
    "Controls that never got a click, and commands never run, are missing from the counters; compare with the nav rail, thread details, composer and keybindings.",
    "",
    "## Captures",
    "",
    captures.length > 0 ? captures.map(captureSection).join("\n\n") : "No captures yet.",
    "",
    countersSection(input.counters, input.now),
    "",
    blockedMinutesSection(input.counters.device, input.blockedMinutes),
    "",
  ].join("\n");
}
