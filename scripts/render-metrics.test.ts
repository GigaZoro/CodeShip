// @effect-diagnostics nodeBuiltinImport:off - runOnce is a synchronous script, tested on a real temp dir.
// @test-input ../apps/web/test/*.renders.tsx
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import {
  checkBudget,
  nondeterministic,
  parseRenderMetricsArguments,
  renderComparison,
  runOnce,
} from "./render-metrics.ts";

const mountReport = { commits: 2, renders: 10, components: { Row: 10 } };

const spawned = vi.hoisted((): string[][] => []);

vi.mock("node:child_process", () => ({
  spawnSync: (
    command: string,
    args: string[],
    options: { env: { T3CODE_RENDER_REPORT_DIR: string } },
  ) => {
    spawned.push([command, ...args]);
    NodeFS.writeFileSync(
      NodePath.join(options.env.T3CODE_RENDER_REPORT_DIR, "mount.json"),
      JSON.stringify(mountReport),
    );
    return { status: 0 };
  },
}));

describe("runOnce", () => {
  it("collects the scenario reports when HOME has no .cache, then removes its report dir", () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-render-metrics-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("TMPDIR", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("TEMP", home);
    vi.stubEnv("TMP", home);
    try {
      expect(runOnce()).toEqual({ mount: mountReport });
      expect(NodeFS.readdirSync(home)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });
});

it("runs every scenario file with the runner that retries a page that never connected", () => {
  spawned.length = 0;
  runOnce();
  const web = NodePath.resolve(import.meta.dirname, "../apps/web/test");
  const scenarios = NodeFS.readdirSync(web).filter((file) => file.endsWith(".renders.tsx"));
  expect(scenarios.length).toBeGreaterThan(0);
  expect(spawned).toEqual([
    [
      process.execPath,
      NodePath.resolve(import.meta.dirname, "lib/run-cached-test-group.ts"),
      ...scenarios.toSorted().map((file) => `./test/${file}`),
      "--",
      "--project",
      "renders",
    ],
  ]);
});

describe("nondeterministic", () => {
  it("names only the scenarios whose counts differ between runs", () => {
    const stable = { commits: 2, renders: 10, components: { Row: 10 } };
    expect(
      nondeterministic([
        { mount: stable, type: { commits: 1, renders: 4, components: { Editor: 4 } } },
        { mount: stable, type: { commits: 1, renders: 5, components: { Editor: 5 } } },
      ]),
    ).toEqual(["type"]);
  });

  it("reports render drift even for scenarios whose commits are null", () => {
    expect(
      nondeterministic([
        {
          switch: { commits: null, renders: 1063, components: { Tooltip: 64 } },
          steady: { commits: null, renders: 230, components: { Row: 30 } },
        },
        {
          switch: { commits: null, renders: 1087, components: { Tooltip: 66 } },
          steady: { commits: null, renders: 230, components: { Row: 30 } },
        },
      ]),
    ).toEqual(["switch"]);
  });

  it("ignores long tasks, which vary with the machine", () => {
    const counts = { commits: 2, renders: 10, components: { Row: 10 } };
    expect(
      nondeterministic([
        { stream: { ...counts, longTasks: { count: 1, totalMs: 80, maxMs: 80 } } },
        { stream: { ...counts, longTasks: { count: 3, totalMs: 260, maxMs: 120 } } },
      ]),
    ).toEqual([]);
  });
});

describe("checkBudget", () => {
  const report = (commits: number | null, totalMs?: number, renders = 10) => ({
    commits,
    renders,
    components: { Row: renders },
    ...(totalMs === undefined ? {} : { longTasks: { count: 1, totalMs, maxMs: totalMs } }),
  });

  it("fails a scenario whose commits grew more than 15% over the baseline", () => {
    expect(checkBudget({ stream: report(100) }, { stream: report(116) }).failures).toEqual([
      "stream: 116 commits, over the budget of 115 (baseline 100, plus 15% or 2, whichever is more)",
    ]);
  });

  it("fails a scenario whose renders grew more than 15% even when commits stay flat or null", () => {
    expect(
      checkBudget(
        { stream: report(null, undefined, 250), sidebar: report(1, undefined, 20) },
        { stream: report(null, undefined, 688), sidebar: report(1, undefined, 320) },
      ).failures,
    ).toEqual([
      "stream: 688 renders, over the budget of 287 (baseline 250, plus 15% or 2, whichever is more)",
      "sidebar: 320 renders, over the budget of 23 (baseline 20, plus 15% or 2, whichever is more)",
    ]);
  });

  it("passes growth within 15% or 2 commits/renders, fewer commits and uncounted scenarios", () => {
    expect(
      checkBudget(
        {
          stream: report(100, undefined, 100),
          mount: report(20, undefined, 20),
          switch: report(null, undefined, 100),
          open: report(7, undefined, 10),
        },
        {
          stream: report(115, undefined, 115),
          mount: report(10, undefined, 10),
          switch: report(null, undefined, 115),
          open: report(9, undefined, 12),
        },
      ),
    ).toEqual({ failures: [], warnings: [] });
  });

  it("fails a scenario that lost its run or has no baseline yet", () => {
    expect(checkBudget({ stream: report(10) }, { mount: report(10) }).failures).toEqual([
      "stream: no report from this run",
      "mount: no baseline; refresh it with `node scripts/render-metrics.ts run --out apps/web/test/render-baseline.json`",
    ]);
  });

  it("only warns when long tasks grow, since runners are noisy", () => {
    expect(checkBudget({ stream: report(10, 100) }, { stream: report(10, 400) })).toEqual({
      failures: [],
      warnings: ["stream: long tasks took 400ms, baseline 100ms"],
    });
  });

  it("ignores a long-task growth under 100ms, which one slow task on a runner causes", () => {
    expect(checkBudget({ stream: report(10, 0) }, { stream: report(10, 60) }).warnings).toEqual([]);
  });
});

describe("renderComparison", () => {
  it("prints per-scenario deltas and the components that moved most", () => {
    const output = renderComparison(
      { stream: { commits: 40, renders: 400, components: { Row: 300, Header: 100 } } },
      { stream: { commits: 30, renders: 250, components: { Row: 150, Header: 100 } } },
    );
    expect(output).toContain("| stream | 40 → 30 (-10, -25%) | 400 → 250 (-150, -37%) |");
    expect(output).toContain("| `Row` | 300 → 150 (-150, -50%) |");
    expect(output).not.toContain("`Header`");
  });
});

describe("render metrics arguments", () => {
  it.each(["oops", "", "0", "-1", "1.5", "2.0", "0x10", "1e3", " 5", "05", "9007199254740992"])(
    "refuses --runs=%s",
    (runs) => {
      expect(() =>
        parseRenderMetricsArguments(["run", "--runs=" + runs, "--out=report.json"]),
      ).toThrow("--runs must be a positive safe integer.");
    },
  );

  it("accepts a positive run count and rejects a duplicate singleton", () => {
    expect(parseRenderMetricsArguments(["run", "--runs=2", "--out=report.json"])).toEqual({
      command: "run",
      runs: 2,
      out: "report.json",
    });
    expect(() => parseRenderMetricsArguments(["run", "--out=a", "--out=b"])).toThrow(
      "Pass --out at most once.",
    );
  });

  it.each(["", " \t"])("refuses blank output paths %j before running", (path) => {
    expect(() => parseRenderMetricsArguments(["run", "--out=" + path])).toThrow(
      "--out must be a non-blank path.",
    );
  });

  it("rejects invalid compare inputs and retains the exact supplied paths", () => {
    expect(() => parseRenderMetricsArguments(["compare", "", "after.json"])).toThrow(
      "Before report must be a non-blank path.",
    );
    expect(() => parseRenderMetricsArguments(["compare", "before.json", " "])).toThrow(
      "After report must be a non-blank path.",
    );
    expect(() =>
      parseRenderMetricsArguments(["compare", "before.json", "after.json", "--top=0x10"]),
    ).toThrow("--top must be a positive safe integer.");
    expect(
      parseRenderMetricsArguments([
        "compare",
        "--top=9007199254740991",
        "--",
        " before report.json ",
        "--after-report.json",
      ]),
    ).toEqual({
      command: "compare",
      before: " before report.json ",
      after: "--after-report.json",
      top: Number.MAX_SAFE_INTEGER,
    });
  });

  it.each(["--help", "-h"])("accepts %s only as a standalone argument", (flag) => {
    expect(parseRenderMetricsArguments([flag])).toEqual({ command: "help" });
    expect(() => parseRenderMetricsArguments([flag, "--no-such-argument"])).toThrow("Usage:");
  });
});
