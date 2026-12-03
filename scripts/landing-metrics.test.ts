import { aggregateLandings } from "@t3tools/shared/landingMetrics";
import { describe, expect, it } from "vite-plus/test";

import {
  parseLandingMetricsArguments,
  renderLandingConflicts,
  renderLandingMetrics,
} from "./landing-metrics.ts";

describe("renderLandingMetrics", () => {
  it("says how many lines it skipped even when none was a record", () => {
    expect(renderLandingMetrics(aggregateLandings(["not json\n"]))).toBe(
      "No landing records.\n1 unreadable line(s) skipped.",
    );
  });

  it("renders a day with no timed attempt as a dash share", () => {
    const line = JSON.stringify({
      schema: 1,
      startedAt: "2026-11-29T00:00:00.000Z",
      status: "error",
      durationMs: 0,
      phases: {},
    });
    expect(renderLandingMetrics(aggregateLandings([line]))).toContain(
      "| 2026-11-29 | 1 | 0 | 0 (-) |",
    );
  });
});

describe("renderLandingConflicts", () => {
  it("ranks distinct paths per attempt for the selected days and keeps fleet metrics name-free", () => {
    const record = (day: number, status: string, conflictFiles?: string[]) =>
      JSON.stringify({
        schema: 1,
        startedAt: `2026-12-0${day}T08:00:00Z`,
        status,
        durationMs: 2000,
        conflictFiles,
      });
    const texts = [
      [record(2, "conflict", ["outdated.ts"]), record(3, "conflict", ["z.ts", "z.ts"])].join("\n"),
      [
        record(3, "conflict", ["a.ts", "z.ts"]),
        record(3, "conflict"),
        record(3, "landed", ["unrelated.ts"]),
      ].join("\n"),
    ];
    const metrics = aggregateLandings(texts, { days: 1 });
    expect(renderLandingConflicts(texts, metrics)).toBe(
      [
        "Most frequent landing conflicts (attempts per file)",
        '  2  "z.ts"',
        '  1  "a.ts"',
        "1 conflict attempt(s) with no recorded paths.",
      ].join("\n"),
    );
    expect(JSON.stringify(metrics)).not.toContain(".ts");
  });
});

describe("parseLandingMetricsArguments", () => {
  it("reads --json, --days and --file, and refuses a bad --days", () => {
    expect(parseLandingMetricsArguments(["--json", "--days", "7", "--file", "x.jsonl"])).toEqual({
      command: "report",
      json: true,
      days: 7,
      file: "x.jsonl",
    });
    expect(() => parseLandingMetricsArguments(["--days", "0"])).toThrow("--days");
    expect(() => parseLandingMetricsArguments(["--help", "--json"])).toThrow(
      "--help must be used alone.",
    );
  });
});
