// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - a synchronous wrapper around one vitest project.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { nonBlankPath, parseCommandLine, positiveInteger } from "./lib/command-line.ts";

const BASELINE = "apps/web/test/render-baseline.json";
const TOLERANCE_PERCENT = 15;
// A small scenario's counts move slightly when a follow-up render splits across frames.
const MIN_SLACK_COMMITS = 2;
const MIN_SLACK_RENDERS = 2;
const LONG_TASK_NOISE_MS = 100;
const RUN_TIMEOUT_MS = 15 * 60_000;

const HELP = `Usage:
  node scripts/render-metrics.ts run [--out <file>] [--runs <n>]
  node scripts/render-metrics.ts compare <before.json> <after.json> [--top <n>]
  node scripts/render-metrics.ts check [--baseline <file>]

run      Runs the web render scenarios (apps/web/test/*.renders.tsx,
         vitest project "renders") on this checkout and writes one JSON object of
         { scenario: { commits, renders, components } } from the first run. With --runs
         above 1 (default 3) it lists scenarios whose counts differ between runs (including
         renders/components for scenarios whose commits are null), and fails when a later
         run's commits or renders leave the first run's check budget.
compare  Prints a markdown table of commit and render deltas per scenario, plus the
         components whose counts changed most (default top 10).
check    Runs the scenarios once and fails when a scenario's commits or component
         renders exceed its baseline (default ${BASELINE}) by more than
         ${TOLERANCE_PERCENT}% and by more than ${MIN_SLACK_COMMITS} commits /
         ${MIN_SLACK_RENDERS} renders.
         Long tasks only warn, and only when they grow by ${TOLERANCE_PERCENT}% and at least
         ${LONG_TASK_NOISE_MS}ms (so from a zero baseline, at ${LONG_TASK_NOISE_MS}ms): they
         depend on the machine's load. The app scenarios do not record them.
         After an intended change, refresh the baseline with \`run --out ${BASELINE}\`.

commits are React commits that rendered at least one component (null where frame
timing splits them); renders are function and class component renders, counted from the
fibers React worked on. Every scenario waits for the tree to go quiet before and after
its counted window, so layout follow-ups are included.

Comparing two refs needs both checkouts, since the scenarios run each tree's code:
  node scripts/render-metrics.ts run --out ../main-renders.json        # on main
  node scripts/render-metrics.ts run --out ../branch-renders.json      # on the branch
  node scripts/render-metrics.ts compare ../main-renders.json ../branch-renders.json
A second checkout comes from \`git worktree add ../<name> main\`; copy the harness files
in if that tree predates them.`;

export interface LongTasks {
  readonly count: number;
  readonly totalMs: number;
  readonly maxMs: number;
}

export interface ScenarioReport {
  /** null where a scenario's commit count depends on frame timing. */
  readonly commits: number | null;
  readonly renders: number;
  readonly components: Readonly<Record<string, number>>;
  /** Long tasks in the counted window; null where the browser cannot observe them. */
  readonly longTasks?: LongTasks | null;
}
export type RenderMetrics = Readonly<Record<string, ScenarioReport>>;

const root = NodePath.resolve(import.meta.dirname, "..");
const web = NodePath.join(root, "apps/web");

export function runOnce(): RenderMetrics {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-renders-"));
  try {
    const scenarios = NodeFS.readdirSync(NodePath.join(web, "test"))
      .filter((file) => file.endsWith(".renders.tsx"))
      .toSorted()
      .map((file) => `./test/${file}`);
    // The runner of check:changed's test groups, which runs a file again when no browser page started it in time.
    const runner = NodePath.join(root, "scripts/lib/run-cached-test-group.ts");
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [runner, "--require-all", ...scenarios, "--", "--project", "renders"],
      {
        cwd: web,
        env: { ...process.env, T3CODE_RENDER_REPORT_DIR: directory },
        stdio: ["ignore", "inherit", "inherit"],
        timeout: RUN_TIMEOUT_MS,
      },
    );
    if (result.status !== 0) {
      throw new Error(`render scenarios failed (exit ${result.status ?? result.signal})`);
    }
    const files = NodeFS.readdirSync(directory)
      .filter((file) => file.endsWith(".json"))
      .toSorted();
    return Object.fromEntries(
      files.map((file) => [
        file.replace(/\.json$/, ""),
        JSON.parse(NodeFS.readFileSync(NodePath.join(directory, file), "utf8")) as ScenarioReport,
      ]),
    );
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
}

const counts = (report: ScenarioReport | undefined) =>
  report && JSON.stringify([report.commits, report.renders, report.components]);

/** Scenarios whose commits, renders, or component counts differ between runs, by name. */
export function nondeterministic(runs: ReadonlyArray<RenderMetrics>): string[] {
  const [first, ...rest] = runs;
  if (!first) return [];
  return Object.keys(first).filter((scenario) =>
    rest.some((run) => counts(run[scenario]) !== counts(first[scenario])),
  );
}

export function checkBudget(baseline: RenderMetrics, current: RenderMetrics) {
  const failures: string[] = [];
  const warnings: string[] = [];
  for (const [scenario, before] of Object.entries(baseline)) {
    const after = current[scenario];
    if (!after) {
      failures.push(`${scenario}: no report from this run`);
      continue;
    }
    if (before.commits !== null && after.commits !== null) {
      const budget = Math.max(
        Math.floor((before.commits * (100 + TOLERANCE_PERCENT)) / 100),
        before.commits + MIN_SLACK_COMMITS,
      );
      if (after.commits > budget) {
        failures.push(
          `${scenario}: ${after.commits} commits, over the budget of ${budget} (baseline ${before.commits}, plus ${TOLERANCE_PERCENT}% or ${MIN_SLACK_COMMITS}, whichever is more)`,
        );
      }
    }
    const renderBudget = Math.max(
      Math.floor((before.renders * (100 + TOLERANCE_PERCENT)) / 100),
      before.renders + MIN_SLACK_RENDERS,
    );
    if (after.renders > renderBudget) {
      failures.push(
        `${scenario}: ${after.renders} renders, over the budget of ${renderBudget} (baseline ${before.renders}, plus ${TOLERANCE_PERCENT}% or ${MIN_SLACK_RENDERS}, whichever is more)`,
      );
    }
    const frames = before.longTasks?.totalMs;
    const now = after.longTasks?.totalMs;
    if (
      frames !== undefined &&
      now !== undefined &&
      now > (frames * (100 + TOLERANCE_PERCENT)) / 100 &&
      now - frames >= LONG_TASK_NOISE_MS
    ) {
      warnings.push(
        `${scenario}: long tasks took ${Math.round(now)}ms, baseline ${Math.round(frames)}ms`,
      );
    }
  }
  for (const scenario of Object.keys(current)) {
    if (!(scenario in baseline)) {
      failures.push(
        `${scenario}: no baseline; refresh it with \`node scripts/render-metrics.ts run --out ${BASELINE}\``,
      );
    }
  }
  return { failures, warnings };
}

const signed = (value: number) => (value > 0 ? `+${value}` : `${value}`);
const change = (before: number | null, after: number | null) =>
  before === null || after === null
    ? "n/a"
    : before === after
      ? `${after}`
      : `${before} → ${after} (${signed(after - before)}${before ? `, ${signed(Math.round(((after - before) / before) * 100))}%` : ""})`;

export function renderComparison(before: RenderMetrics, after: RenderMetrics, top = 10): string {
  const scenarios = [...new Set([...Object.keys(before), ...Object.keys(after)])].toSorted();
  const lines = [
    "### Render scenarios",
    "",
    "| scenario | commits | renders |",
    "| :-- | --: | --: |",
  ];
  const empty: ScenarioReport = { commits: 0, renders: 0, components: {} };
  for (const scenario of scenarios) {
    const a = before[scenario] ?? empty;
    const b = after[scenario] ?? empty;
    lines.push(
      `| ${scenario} | ${change(a.commits, b.commits)} | ${change(a.renders, b.renders)} |`,
    );
  }
  for (const scenario of scenarios) {
    const a = before[scenario]?.components ?? {};
    const b = after[scenario]?.components ?? {};
    const moved = [...new Set([...Object.keys(a), ...Object.keys(b)])]
      .map((name) => [name, a[name] ?? 0, b[name] ?? 0] as const)
      .filter(([, x, y]) => x !== y)
      .sort(([n, x, y], [m, p, q]) => Math.abs(q - p) - Math.abs(y - x) || n.localeCompare(m))
      .slice(0, top);
    if (moved.length === 0) continue;
    lines.push("", `<details><summary>${scenario}: components that changed most</summary>`, "");
    lines.push("| component | renders |", "| :-- | --: |");
    for (const [name, x, y] of moved) lines.push(`| \`${name}\` | ${change(x, y)} |`);
    lines.push("", "</details>");
  }
  return lines.join("\n");
}

export function parseRenderMetricsArguments(argv: ReadonlyArray<string>) {
  const [command, ...args] = argv;
  if (command === "run") {
    const { values } = parseCommandLine({
      args,
      options: { out: { type: "string" }, runs: { type: "string", default: "3" } },
    });
    const out = values.out === undefined ? undefined : nonBlankPath(values.out, "--out");
    return { command, out, runs: positiveInteger(values.runs, "--runs") } as const;
  }
  if (command === "compare") {
    const { values, positionals } = parseCommandLine({
      args,
      allowPositionals: true,
      options: { top: { type: "string", default: "10" } },
    });
    const [before, after, ...unread] = positionals;
    if (before !== undefined && after !== undefined && unread.length === 0) {
      return {
        command,
        before: nonBlankPath(before, "Before report"),
        after: nonBlankPath(after, "After report"),
        top: positiveInteger(values.top, "--top"),
      } as const;
    }
  }
  if (command === "check") {
    const { values } = parseCommandLine({
      args,
      options: { baseline: { type: "string" } },
    });
    const baseline =
      values.baseline === undefined
        ? NodePath.join(root, BASELINE)
        : nonBlankPath(values.baseline, "--baseline");
    return { command, baseline } as const;
  }
  if (command === undefined || ((command === "--help" || command === "-h") && args.length === 0)) {
    return { command: "help" } as const;
  }
  throw new Error(HELP);
}

function read(path: string): RenderMetrics {
  return JSON.parse(NodeFS.readFileSync(path, "utf8")) as RenderMetrics;
}

if (import.meta.main) {
  const options = parseRenderMetricsArguments(process.argv.slice(2));
  if (options.command === "run") {
    const { runs, out } = options;
    const results = Array.from({ length: runs }, runOnce);
    for (const scenario of nondeterministic(results)) {
      const counts = results.map((run) => `${run[scenario]?.commits}/${run[scenario]?.renders}`);
      console.error(`${scenario} differed between runs (commits/renders): ${counts.join(", ")}`);
      const first = results[0]?.[scenario]?.components ?? {};
      for (const [index, run] of results.entries()) {
        const other = run[scenario]?.components ?? {};
        const names = [...new Set([...Object.keys(first), ...Object.keys(other)])];
        const moved = names.filter((name) => first[name] !== other[name]);
        if (moved.length) {
          const detail = moved.map((name) => `${name} ${first[name] ?? 0}→${other[name] ?? 0}`);
          console.error(`  run ${index + 1} vs run 1: ${detail.join(", ")}`);
        }
      }
    }
    const [first = {}, ...rest] = results;
    const drift = rest.flatMap((run) => checkBudget(first, run).failures);
    for (const failure of drift) console.error(`::error::${failure}`);
    if (drift.length) process.exitCode = 1;
    else {
      const json = JSON.stringify(first, null, 2);
      if (out) NodeFS.writeFileSync(out, json + "\n");
      else console.log(json);
      console.error(`${runs} run(s) stayed within the check budget.`);
    }
  } else if (options.command === "compare") {
    console.log(renderComparison(read(options.before), read(options.after), options.top));
  } else if (options.command === "check") {
    const baseline = read(options.baseline);
    const current = runOnce();
    console.log(renderComparison(baseline, current));
    const { failures, warnings } = checkBudget(baseline, current);
    for (const warning of warnings) console.error(`::warning::${warning}`);
    for (const failure of failures) console.error(`::error::${failure}`);
    if (failures.length) process.exitCode = 1;
    else console.error("Render budget holds.");
  } else {
    console.log(HELP);
  }
}
