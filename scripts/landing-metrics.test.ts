// @effect-diagnostics nodeBuiltinImport:off - reads the checked-in fixture file.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  aggregateLandings,
  parseLandingMetricsArguments,
  renderLandingMetrics,
} from "./landing-metrics.ts";

const fixture = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "fixtures/landing-metrics/landings.jsonl"),
  "utf8",
);

const none = { count: 0, p50Ms: null, p90Ms: null };

describe("aggregateLandings", () => {
  it("reports each UTC day's attempts, failed-check share, speculative reuse and phase percentiles", () => {
    // The JSON shape is read by later fleet tasks; change it only together with METRICS_SCHEMA.
    expect(aggregateLandings([fixture])).toEqual({
      schema: 1,
      skippedLines: 2,
      days: [
        {
          date: "2026-11-27",
          attempts: 2,
          landings: 1,
          attemptMinutes: 15,
          failedChecks: { attempts: 1, minutes: 5, share: 0.333 },
          speculative: { ran: 0, reused: 0, rate: null },
          phases: {
            waitForTurn: { count: 1, p50Ms: 60000, p90Ms: 60000 },
            preWaitCheck: { count: 2, p50Ms: 299000, p90Ms: 300000 },
            underTurnCheck: { count: 1, p50Ms: 200000, p90Ms: 200000 },
            windowsCheck: { count: 1, p50Ms: 180000, p90Ms: 180000 },
            leaseHold: { count: 1, p50Ms: 230000, p90Ms: 230000 },
          },
        },
        {
          date: "2026-11-28",
          attempts: 4,
          landings: 2,
          attemptMinutes: 26.7,
          failedChecks: { attempts: 1, minutes: 10, share: 0.375 },
          speculative: { ran: 2, reused: 1, rate: 0.5 },
          phases: {
            waitForTurn: { count: 3, p50Ms: 20000, p90Ms: 30000 },
            preWaitCheck: { count: 3, p50Ms: 200000, p90Ms: 300000 },
            underTurnCheck: { count: 1, p50Ms: 150000, p90Ms: 150000 },
            windowsCheck: { count: 1, p50Ms: 240000, p90Ms: 240000 },
            leaseHold: { count: 3, p50Ms: 160000, p90Ms: 250000 },
          },
        },
      ],
    });
  });

  it("keeps the newest days, reads rotated files first, and never carries a branch or commit", () => {
    const [first, ...rest] = fixture.split("\n");
    const metrics = aggregateLandings([first!, rest.join("\n")], { days: 1 });
    expect(metrics.days.map((day) => day.date)).toEqual(["2026-11-28"]);
    expect(JSON.stringify(aggregateLandings([fixture]))).not.toMatch(/t3\/|aaaa|bbbb|cccc|dddd/);
  });

  it("says how many lines it skipped even when none was a record", () => {
    expect(renderLandingMetrics(aggregateLandings(["not json\n"]))).toBe(
      "No landing records.\n1 unreadable line(s) skipped.",
    );
  });

  it("reports an empty phase as null percentiles", () => {
    const line = JSON.stringify({
      schema: 1,
      startedAt: "2026-11-29T00:00:00.000Z",
      status: "error",
      durationMs: 0,
      phases: {},
    });
    const [day] = aggregateLandings([line]).days;
    expect(day?.phases.waitForTurn).toEqual(none);
    expect(day?.failedChecks.share).toBeNull();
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
