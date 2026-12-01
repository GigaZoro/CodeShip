import { aggregateLandings } from "@t3tools/shared/landingMetrics";
import { describe, expect, it } from "vite-plus/test";

import { parseLandingMetricsArguments, renderLandingMetrics } from "./landing-metrics.ts";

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
