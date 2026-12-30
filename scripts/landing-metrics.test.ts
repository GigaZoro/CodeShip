// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off - runs the report script on temporary files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import { aggregateLandings, FAILED_STEPS } from "@t3tools/shared/landingMetrics";
import { FAILED_STEPS as RECORDED_FAILED_STEPS } from "../.github/scripts/landing-record.cjs";
import { describe, expect, it } from "vite-plus/test";

import {
  parseLandingMetricsArguments,
  renderLandingConflicts,
  renderLandingMetrics,
  renderTimeLost,
} from "./landing-metrics.ts";

describe("failed steps", () => {
  it("are the same set the landing records write", () => {
    expect([...FAILED_STEPS]).toEqual([...RECORDED_FAILED_STEPS]);
  });
});

describe("renderTimeLost", () => {
  it("ranks the time lost by status and by failed step, costliest first", () => {
    const line = (fields: Record<string, unknown>) =>
      JSON.stringify({
        schema: 2,
        startedAt: "2026-12-01T00:00:00.000Z",
        phases: {},
        ...fields,
      });
    const text = [
      line({ status: "landed", durationMs: 60_000 }),
      line({ status: "check-failed", failedStep: "lint", durationMs: 60_000 }),
      line({ status: "conflict", failedStep: "rebase", durationMs: 180_000 }),
    ].join("\n");
    expect(renderTimeLost(aggregateLandings([text]))).toBe(
      [
        "Time lost to attempts that did not land (minutes, attempts)",
        "| day | by status | by failed step |",
        "| :-- | :-- | :-- |",
        "| 2026-12-01 | conflict 3m (1), check-failed 1m (1) | rebase 3m (1), lint 1m (1) |",
      ].join("\n"),
    );
  });
});

describe("renderLandingMetrics", () => {
  it("reports all skipped candidates without counting skipped checks as runs", () => {
    const line = (fields: object) =>
      JSON.stringify({
        schema: 2,
        startedAt: "2026-12-01",
        status: "landed",
        durationMs: 1,
        ...fields,
      });
    const old = line({ speculativeSkipped: "no-slot", speculativeReused: false });
    expect(aggregateLandings([old]).days[0]?.speculative.ran).toBe(0);
    const metrics = aggregateLandings([
      old,
      line({
        speculativeChecks: { ran: 2, "no-slot": 1, "rebase-failed": 1 },
        speculativeReused: true,
      }),
    ]);
    expect(metrics.days[0]?.speculative).toEqual({
      ran: 2,
      reused: 1,
      rate: 0.5,
      skipped: { "no-slot": 2, "rebase-failed": 1 },
    });
    expect(renderLandingMetrics(metrics)).toContain("no-slot 2, rebase-failed 1");
  });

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

  it("renders the installs skipped as unchanged and the test groups the check cache replayed", () => {
    const line = JSON.stringify({
      schema: 2,
      startedAt: "2026-12-02T00:00:00.000Z",
      status: "landed",
      durationMs: 1000,
      phases: {},
      installs: { ran: 1, skipped: 3 },
      testCache: { hits: 8, misses: 2 },
    });
    expect(renderLandingMetrics(aggregateLandings([line]))).toContain("| 3/4 (75%) | 8/10 (80%) |");
  });

  it("renders the landing host's share and each refusal reason", () => {
    const line = (fields: Record<string, unknown>) =>
      JSON.stringify({
        schema: 1,
        startedAt: "2026-11-30T00:00:00.000Z",
        durationMs: 1000,
        phases: {},
        ...fields,
      });
    const text = [
      line({ status: "landed", remote: true }),
      line({ status: "remote-refused", remote: false, remoteFallback: "ssh-auth" }),
      line({ status: "remote-refused", remote: false, remoteFallback: "toString" }),
    ].join("\n");
    expect(renderLandingMetrics(aggregateLandings([text]))).toContain("| 1/1 (50%): ssh-auth 1 |");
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
  it("reads --json, --days and repeated --file, and refuses a bad --days", () => {
    expect(
      parseLandingMetricsArguments([
        "--json",
        "--days",
        "7",
        "--file",
        "x.jsonl",
        "--file",
        "y.jsonl",
      ]),
    ).toEqual({
      command: "report",
      json: true,
      days: 7,
      files: ["x.jsonl", "y.jsonl"],
    });
    expect(parseLandingMetricsArguments(["--approvals", "copy.sqlite"])).toMatchObject({
      approvals: "copy.sqlite",
    });
    expect(() => parseLandingMetricsArguments(["--days", "0"])).toThrow("--days");
    expect(() => parseLandingMetricsArguments(["--help", "--json"])).toThrow(
      "--help must be used alone.",
    );
  });
});

describe("landing-metrics --approvals", () => {
  it("adds the approval counts of a database copy to the JSON report", () => {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "landing-approvals-"));
    try {
      const landings = NodePath.join(folder, "landings.jsonl");
      NodeFS.writeFileSync(landings, "");
      const database = NodePath.join(folder, "copy.sqlite");
      const db = new NodeSqlite.DatabaseSync(database);
      db.exec(`CREATE TABLE orchestration_v2_projection_runtime_requests (
        kind TEXT, status TEXT, created_at TEXT, resolved_at TEXT, payload_json TEXT)`);
      const answeredAt = "2026-12-04T12:00:00.000Z";
      db.prepare(
        "INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('command', 'resolved', ?, ?, ?)",
      ).run(
        answeredAt,
        answeredAt,
        JSON.stringify({ answeredVia: { client: "mobile", awayFromDesk: true } }),
      );
      db.close();
      const output = NodeChildProcess.execFileSync(
        process.execPath,
        [
          NodeURL.fileURLToPath(new URL("./landing-metrics.ts", import.meta.url)),
          "--json",
          "--file",
          landings,
          "--approvals",
          database,
          // Wide enough that the fixed date above never leaves the window.
          "--days",
          "100000",
        ],
        { encoding: "utf8" },
      );
      expect(JSON.parse(output).underTurnCheckRegressions).toEqual([]);
      expect(JSON.parse(output).approvals).toMatchObject({
        requests: 1,
        byClient: { mobile: { answered: 1, awayFromDesk: 1 } },
      });
    } finally {
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }
  });
});
