const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const {
  CASE_TIMINGS_ENV,
  assessTimings,
  jobTimings,
  openCaseRecords,
  parseHistory,
  readCaseRun,
} = require("../../scripts/lib/windows-case-timings.ts");
const { testDurationOutlier } = require("../../scripts/lib/windows-stall.ts");

const script = path.join(__dirname, "windows-case-timings.cjs");
const stallReport = path.join(__dirname, "windows-stall-report.cjs");
const nodeReporter = path.join(__dirname, "../../scripts/lib/windows-case-timings-node.ts");
const started = Date.UTC(2026, 11, 15, 12);
const EXACT = "GitHub job started_at";
const FILE = "00000000000000f0";
const id = (n) => n.toString(16).padStart(16, "0");

// The suite itself runs under these variables on Windows CI, and under node --test's own, which
// would make a nested node --test report to this one; a fixture gets only what it names.
function childEnv(env) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^(GITHUB_|RUNNER_|WINDOWS_CASE_TIMINGS_|T3_TEST_WINDOWS_|T3_WINDOWS_|NODE_TEST_)/.test(
          key,
        ),
    ),
  );
  return { ...base, NODE_OPTIONS: "", ...env };
}

function workspace(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "case-timings-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const work = path.join(root, "work");
  const temp = path.join(root, "runner-temp");
  fs.mkdirSync(work);
  fs.mkdirSync(path.join(temp, "windows-stall"), { recursive: true });
  return { root, work, temp, history: path.join(root, "windows-case-history", "history.json") };
}

const attempt = (n, durationMs, extra = {}) => ({
  id: id(n),
  file: FILE,
  state: "passed",
  startTime: started + 60_000,
  durationMs,
  clock: "exact",
  retried: false,
  repeated: false,
  ...extra,
});

function writeRun(directory, cases, end = {}) {
  const records = openCaseRecords(directory, "vitest");
  for (const record of cases) records.case(record);
  records.end({
    executed: cases.length,
    missing: 0,
    unfinished: 0,
    moduleErrors: 0,
    errors: 0,
    interrupted: false,
    ...end,
  });
}

function writeHistory(file, medians) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const cases = Object.fromEntries(
    Object.entries(medians).map(([n, durations]) => [id(Number(n)), { durations, seen: 5 }]),
  );
  fs.writeFileSync(file, JSON.stringify({ version: 1, runs: 5, cases }));
}

const readLines = (file) =>
  fs.existsSync(file)
    ? fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];

function compareJob({ work, temp }, records, job, runs = 1) {
  return execFileSync(process.execPath, [script, "job"], {
    encoding: "utf8",
    env: childEnv({
      [CASE_TIMINGS_ENV]: records,
      WINDOWS_CASE_TIMINGS_JOB: job,
      WINDOWS_CASE_TIMINGS_RUNS: String(runs),
      T3_TEST_WINDOWS_JOB_START: String(started),
      T3_WINDOWS_DIAGNOSTICS_CLOCK: EXACT,
      RUNNER_TEMP: temp,
      GITHUB_WORKSPACE: work,
      GITHUB_STEP_SUMMARY: path.join(temp, "job-summary.md"),
    }),
  });
}

function compareRun({ work, temp }, artifacts, jobs) {
  return execFileSync(process.execPath, [script, "run"], {
    encoding: "utf8",
    env: childEnv({
      [CASE_TIMINGS_ENV]: artifacts,
      WINDOWS_CASE_TIMINGS_JOBS: String(jobs),
      GITHUB_WORKSPACE: work,
      GITHUB_STEP_SUMMARY: path.join(temp, "run-summary.md"),
      GITHUB_OUTPUT: path.join(temp, "output.txt"),
    }),
  });
}

test("a first attempt over 15 s past its own median flags its job minute, though its file takes 60 s", (t) => {
  const space = workspace(t);
  const records = path.join(space.temp, "windows-case-timings");
  writeHistory(space.history, { 1: [190, 200, 210], 2: [200, 200, 200], 3: [100, 100, 100] });
  writeRun(records, [
    // The quick retry that passed is not the first attempt.
    attempt(1, 15_201, { startTime: started + 359_999, state: "failed", retried: true }),
    attempt(2, 15_200, { startTime: started + 400_000 }),
    attempt(3, 120, { startTime: started + 420_000 }),
  ]);

  compareJob(space, records, "Server 1");
  const warnings = execFileSync(process.execPath, [stallReport], {
    encoding: "utf8",
    env: childEnv({
      RUNNER_TEMP: space.temp,
      T3_TEST_WINDOWS_JOB_START: String(started),
      T3_WINDOWS_DIAGNOSTICS_CLOCK: EXACT,
    }),
  })
    .split("\n")
    .filter((line) => line.startsWith("::warning"));

  assert.deepEqual(
    {
      fileWeight: testDurationOutlier(
        {
          file: FILE,
          name: id(1),
          startTime: started + 359_999,
          durationMs: 15_201,
          state: "failed",
        },
        60_000,
        started,
      ),
      outliers: readLines(path.join(space.temp, "windows-stall", "outliers.jsonl")),
      warnings,
      summary: fs
        .readFileSync(path.join(space.temp, "job-summary.md"), "utf8")
        .split("\n")
        .filter((line) => line.startsWith("Verdict") || line.startsWith("| Server 1")),
    },
    {
      fileWeight: null,
      outliers: [
        {
          file: FILE,
          name: id(1),
          failed: true,
          startTime: started + 359_999,
          durationMs: 15_201,
          recordedMs: 200,
          minute: 5,
          baseline: "case median",
        },
      ],
      warnings: [
        `::warning title=Windows test duration outlier::Job minute 5 · ${FILE} :: ${id(1)} · 15.2 s (case median 0.2 s)`,
      ],
      summary: [
        "Verdict: **stall**",
        `| Server 1 | 5 | ${FILE} | ${id(1)} | 15.2 s | 0.2 s | failed, retried |`,
      ],
    },
  );
});

test("a fast sibling, missing history and incomplete records manufacture no stall and no clean run", () => {
  const history = parseHistory(
    JSON.stringify({
      version: 1,
      runs: 3,
      cases: { [id(1)]: { durations: [100, 100, 100], seen: 3 } },
    }),
  );
  const complete = readCaseRun(
    [
      { type: "start", runner: "vitest" },
      { type: "case", ...attempt(1, 140) },
      { type: "case", ...attempt(2, 15_201) },
      { type: "case", ...attempt(3, 900) },
      { type: "case", ...attempt(4, 0), durationMs: null },
      {
        type: "end",
        executed: 4,
        missing: 0,
        unfinished: 0,
        moduleErrors: 0,
        errors: 0,
        dropped: 0,
        interrupted: false,
      },
    ]
      .map((record) => JSON.stringify(record))
      .join("\n"),
  );
  const cut = readCaseRun(JSON.stringify({ type: "start", runner: "node" }) + '\n{"type":"ca');

  const { verdict, counts, flagged, reasons } = assessTimings(
    [jobTimings("Web", 2, started, EXACT, [complete, cut])],
    1,
    history,
  );

  assert.deepEqual(
    { verdict, counts, flagged, reasons },
    {
      verdict: "incomplete",
      counts: { flagged: 0, within: 1, unmeasured: 1, unknown: 2, ambiguous: 0 },
      flagged: [],
      reasons: ["Web: ended before reporting its totals", "2 cases without a measurable excess"],
    },
  );
});

function artifactsOf(space, jobs) {
  const artifacts = path.join(space.root, "artifacts");
  for (const [index, { job, runs, expectedRuns = runs.length }] of jobs.entries()) {
    const folder = path.join(artifacts, `job-${index}`);
    for (const { cases, end } of runs) writeRun(folder, cases, end);
    compareJob(space, folder, job, expectedRuns);
  }
  return artifacts;
}

test("a run is clean only when every job's runs are complete, and its first attempts join the history", (t) => {
  const space = workspace(t);
  writeHistory(space.history, { 1: [100, 100, 100] });
  const artifacts = artifactsOf(space, [
    { job: "Server 1", runs: [{ cases: [attempt(1, 140.4)] }] },
    { job: "Web", runs: [{ cases: [attempt(2, 3_000)] }] },
    {
      job: "Other packages",
      runs: [{ cases: [attempt(3, 10, { state: "failed" })] }, { cases: [attempt(4, 20)] }],
    },
  ]);

  const output = compareRun(space, artifacts, 3);
  const history = JSON.parse(fs.readFileSync(space.history, "utf8"));

  assert.deepEqual(
    {
      notice: output.split("\n").filter((line) => line.startsWith("::notice")),
      output: fs.readFileSync(path.join(space.temp, "output.txt"), "utf8"),
      history,
    },
    {
      notice: [
        "::notice title=First-attempt test timings::clean: 0 flagged, 4 of 4 test runs complete",
      ],
      output: "history=updated\n",
      history: {
        version: 1,
        runs: 6,
        cases: {
          [id(1)]: { durations: [100, 100, 100, 140], seen: 6 },
          [id(2)]: { durations: [3_000], seen: 6 },
          [id(4)]: { durations: [20], seen: 6 },
        },
      },
    },
  );
});

test("missing jobs, missing runs, unrecorded cases and shared identities keep a run from qualifying", (t) => {
  const space = workspace(t);
  const artifacts = artifactsOf(space, [
    { job: "Server 1", runs: [{ cases: [attempt(1, 10)] }], expectedRuns: 2 },
    { job: "Web", runs: [{ cases: [attempt(1, 10), attempt(2, 10)], end: { executed: 3 } }] },
  ]);

  const output = compareRun(space, artifacts, 3);
  const history = JSON.parse(fs.readFileSync(space.history, "utf8"));

  assert.deepEqual(
    { notice: output.split("\n").filter((line) => line.startsWith("::notice")), history },
    {
      notice: [
        "::notice title=First-attempt test timings::incomplete: 0 flagged, 1 of 2 test runs complete (2 of 3 jobs reported timings; Server 1: 1 of 2 test runs reported; Web: 2 of 3 executed cases recorded; 2 cases share an identity)",
      ],
      history: { version: 1, runs: 1, cases: {} },
    },
  );
});

test("node --test records first attempts through its reporter and keeps its own report and exit status", (t) => {
  const space = workspace(t);
  const records = path.join(space.temp, "windows-case-timings");
  fs.writeFileSync(
    path.join(space.work, "a.test.cjs"),
    `const { describe, test } = require("node:test");
test("passes", () => {});
test("fails", () => { throw new Error("FAILURE SECRET"); });
test.skip("skipped case", () => {});
test.todo("todo case");
test("same name", () => {});
test("same name", () => {});
describe("suite", () => { test("inner", () => {}); });
test("parent", async (t) => { await t.test("child", () => {}); });
test("environment is cleared", () => {
  if (process.env.${CASE_TIMINGS_ENV} !== undefined) throw new Error("records leaked into tests");
});
`,
  );
  fs.writeFileSync(path.join(space.work, "b.test.cjs"), 'throw new Error("LOAD SECRET");\n');

  const result = spawnSync(
    process.execPath,
    [
      "--test",
      "--test-reporter=spec",
      "--test-reporter-destination=stdout",
      `--test-reporter=${nodeReporter}`,
      "--test-reporter-destination=stdout",
      "a.test.cjs",
      "b.test.cjs",
    ],
    {
      cwd: space.work,
      encoding: "utf8",
      env: childEnv({ [CASE_TIMINGS_ENV]: records }),
      timeout: 120_000,
    },
  );
  const files = fs.readdirSync(records);
  const text = fs.readFileSync(path.join(records, files[0]), "utf8");
  const run = readCaseRun(text);

  assert.deepEqual(
    {
      status: result.status,
      spec: result.stdout.includes("FAILURE SECRET"),
      files: files.length,
      runner: run.runner,
      states: run.cases.map(({ state }) => state).toSorted(),
      clocks: [...new Set(run.cases.map(({ clock }) => clock))],
      distinct: new Set(run.cases.map(({ id }) => id)).size,
      end: run.end,
      leaks: ["SECRET", "same name", "a.test.cjs", "skipped"].filter((raw) => text.includes(raw)),
    },
    {
      status: 1,
      spec: true,
      files: 1,
      runner: "node",
      states: ["failed", "passed", "passed", "passed", "passed", "passed", "passed", "passed"],
      clocks: ["approximate"],
      distinct: 8,
      end: {
        executed: 8,
        missing: 0,
        unfinished: 0,
        moduleErrors: 1,
        errors: 0,
        dropped: 0,
        interrupted: false,
      },
      leaks: [],
    },
  );
});
