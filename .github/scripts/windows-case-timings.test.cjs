const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const {
  CASE_TIMINGS_ENV,
  JOB_FILE,
  assessTimings,
  caseDigest,
  fileDigest,
  jobTimings,
  openCaseRecords,
  parseHistory,
  readCaseRun,
  repoPath,
  runProblems,
  runScope,
  updateHistory,
} = require("../../scripts/lib/windows-case-timings.ts");
const { testDurationOutlier } = require("../../scripts/lib/windows-stall.ts");

const script = path.join(__dirname, "windows-case-timings.cjs");
const stallReport = path.join(__dirname, "windows-stall-report.cjs");
// node --test imports a reporter path as a URL, and reads a Windows drive letter as its scheme.
const nodeReporter = pathToFileURL(
  path.join(__dirname, "../../scripts/lib/windows-case-timings-node.ts"),
).href;
const started = Date.UTC(2026, 11, 15, 12);
const EXACT = "GitHub job started_at";
const FILE = "00000000000000f0";
const id = (n) => n.toString(16).padStart(16, "0");
const SCOPE = runScope("vitest", ".");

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

// `run` names the run as a job's workflow step lists it; `end: null` stops it after its start, as
// a killed process does.
function writeRun(directory, cases, end = {}, run = "vitest:.") {
  const [runner, folder] = run.split(":");
  if (end === null) {
    const start = { type: "start", runner, scope: runScope(runner, folder) };
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, `${runner}-cut.jsonl`), JSON.stringify(start) + "\n");
    return;
  }
  const records = openCaseRecords(directory, runner, folder);
  for (const record of cases) records.case(record);
  records.end({
    files: 1,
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

const stallReportLines = ({ temp }) =>
  execFileSync(process.execPath, [stallReport], {
    encoding: "utf8",
    env: childEnv({
      RUNNER_TEMP: temp,
      T3_TEST_WINDOWS_JOB_START: String(started),
      T3_WINDOWS_DIAGNOSTICS_CLOCK: EXACT,
    }),
  }).split("\n");

const readLines = (file) =>
  fs.existsSync(file)
    ? fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];

function compareJob({ work, temp }, records, job, runs = "vitest:.", clock = EXACT) {
  return execFileSync(process.execPath, [script, "job"], {
    encoding: "utf8",
    env: childEnv({
      [CASE_TIMINGS_ENV]: records,
      WINDOWS_CASE_TIMINGS_JOB: job,
      WINDOWS_CASE_TIMINGS_RUNS: runs,
      T3_TEST_WINDOWS_JOB_START: String(started),
      T3_WINDOWS_DIAGNOSTICS_CLOCK: clock,
      RUNNER_TEMP: temp,
      GITHUB_WORKSPACE: work,
      GITHUB_STEP_SUMMARY: path.join(temp, "job-summary.md"),
    }),
  });
}

const noticeLines = (output) => output.split("\n").filter((line) => line.startsWith("::notice"));

function compareRun({ work, temp }, artifacts, jobs) {
  return execFileSync(process.execPath, [script, "run"], {
    encoding: "utf8",
    env: childEnv({
      [CASE_TIMINGS_ENV]: artifacts,
      WINDOWS_CASE_TIMINGS_JOBS: jobs.join(","),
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
  const warnings = stallReportLines(space).filter((line) => line.startsWith("::warning"));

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
          approximate: false,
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

test("a minute from an estimated start is labelled approximate wherever the stall report prints it", (t) => {
  const space = workspace(t);
  const records = path.join(space.temp, "windows-case-timings");
  writeHistory(space.history, { 1: [200, 200, 200], 2: [200, 200, 200] });
  writeRun(records, [
    attempt(1, 15_201, { startTime: started + 359_999, state: "failed", clock: "approximate" }),
  ]);
  compareJob(space, records, "Other packages");
  // An exact case start still gives an estimated minute when the job's own start was estimated.
  const second = path.join(space.temp, "second-job");
  writeRun(second, [attempt(2, 15_201, { startTime: started + 400_000 })]);
  compareJob(space, second, "Web", "vitest:.", "runner clock");

  const lines = stallReportLines(space);

  assert.deepEqual(
    {
      warnings: lines.filter((line) => line.startsWith("::warning")),
      failed: lines.filter((line) =>
        line.startsWith("::notice title=Windows failed test outliers"),
      ),
    },
    {
      warnings: [
        `::warning title=Windows test duration outlier::Job minute 5 (approx.) · ${FILE} :: ${id(1)} · 15.2 s (case median 0.2 s)`,
        `::warning title=Windows test duration outlier::Job minute 6 (approx.) · ${FILE} :: ${id(2)} · 15.2 s (case median 0.2 s)`,
      ],
      failed: [
        `::notice title=Windows failed test outliers::${JSON.stringify([{ file: FILE, name: id(1), minute: 5, approximate: true }])}`,
      ],
    },
  );
});

test("a history kept as measured leaves the 15 s boundary where the median puts it", () => {
  // Three clean runs of 200.4 ms: a rounded median of 200 would flag 15,200.3 ms.
  const observation = {
    job: "Web",
    record: attempt(1, 200.4),
    status: "unmeasured",
  };
  const history = [1, 2, 3].reduce(
    (current) => updateHistory(current, { covered: true, cases: [observation] }),
    parseHistory(JSON.stringify({ version: 1, runs: 0, cases: {} })),
  );
  const run = readCaseRun(
    [
      { type: "start", runner: "vitest", scope: SCOPE },
      { type: "case", ...attempt(1, 15_200.3) },
      {
        type: "end",
        files: 1,
        executed: 1,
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

  const { verdict, counts } = assessTimings(
    [jobTimings("Web", [SCOPE], started, EXACT, [run])],
    ["Web"],
    history,
  );

  assert.deepEqual(
    { stored: history.cases.get(id(1))?.durations, verdict, within: counts.within },
    { stored: [200.4, 200.4, 200.4], verdict: "clean", within: 1 },
  );
});

test("a slow first attempt with no median yet leaves the run incomplete and starts its history", (t) => {
  const space = workspace(t);
  const artifacts = artifactsOf(space, [{ job: "Web", runs: [{ cases: [attempt(1, 20_000)] }] }]);

  const output = compareRun(space, artifacts, ["Web"]);

  assert.deepEqual(
    {
      notice: noticeLines(output),
      stored: JSON.parse(fs.readFileSync(space.history, "utf8")).cases[id(1)].durations,
    },
    {
      notice: [
        "::notice title=First-attempt test timings::incomplete: 0 flagged, 0 of 1 first attempts compared with their own median, 1 of 1 test runs complete (1 cases without a measurable excess)",
      ],
      stored: [20_000],
    },
  );
});

test("a case without its start leaves the median alone, so the next run's stall still shows", (t) => {
  const space = workspace(t);
  writeHistory(space.history, { 1: [200, 200, 500] });
  const compare = (run, record) => {
    const artifacts = path.join(space.root, `artifacts-${run}`);
    const folder = path.join(artifacts, "job-0");
    writeRun(folder, [record]);
    compareJob(space, folder, "Web");
    return noticeLines(compareRun(space, artifacts, ["Web"]));
  };

  const notices = [
    compare(1, attempt(1, 500, { startTime: null })),
    compare(2, attempt(1, 15_201)),
  ];

  assert.deepEqual(
    {
      notices,
      stored: JSON.parse(fs.readFileSync(space.history, "utf8")).cases[id(1)].durations,
    },
    {
      notices: [
        [
          "::notice title=First-attempt test timings::incomplete: 0 flagged, 0 of 1 first attempts compared with their own median, 1 of 1 test runs complete (1 cases without a measurable excess)",
        ],
        [
          "::notice title=First-attempt test timings::stall: 1 flagged, 1 of 1 first attempts compared with their own median, 1 of 1 test runs complete",
        ],
      ],
      stored: [200, 200, 500, 15_201],
    },
  );
});

test("a job's timings artifact carries validated values, never the text of its variables", (t) => {
  const space = workspace(t);
  const records = path.join(space.temp, "windows-case-timings");
  writeRun(records, [attempt(1, 10)]);
  const job = (env) => {
    execFileSync(process.execPath, [script, "job"], {
      encoding: "utf8",
      env: childEnv({
        [CASE_TIMINGS_ENV]: records,
        WINDOWS_CASE_TIMINGS_JOB: "Web",
        GITHUB_WORKSPACE: space.work,
        ...env,
      }),
    });
    return JSON.parse(fs.readFileSync(path.join(records, JOB_FILE), "utf8"));
  };

  const written = [
    job({
      WINDOWS_CASE_TIMINGS_RUNS: "1 at C:\\Users\\SECRET",
      T3_TEST_WINDOWS_JOB_START: "C:\\Users\\SECRET\\start",
      T3_WINDOWS_DIAGNOSTICS_CLOCK: "Error: SECRET clock failure",
    }),
    job({
      WINDOWS_CASE_TIMINGS_RUNS: "vitest:C:\\Users\\SECRET",
      T3_TEST_WINDOWS_JOB_START: String(started),
      T3_WINDOWS_DIAGNOSTICS_CLOCK: EXACT,
    }),
    job({
      WINDOWS_CASE_TIMINGS_RUNS: "vitest:.",
      T3_TEST_WINDOWS_JOB_START: String(started),
      T3_WINDOWS_DIAGNOSTICS_CLOCK: "runner clock",
    }),
  ];

  assert.deepEqual(written, [
    { version: 1, job: "Web" },
    {
      version: 1,
      job: "Web",
      expectedRuns: [runScope("vitest", "C:\\Users\\SECRET")],
      jobStart: started,
      clock: EXACT,
    },
    { version: 1, job: "Web", expectedRuns: [SCOPE], jobStart: started },
  ]);
});

test("a job outside the workflow's names, or with no test runs expected, cannot qualify the run", (t) => {
  const space = workspace(t);
  const artifacts = path.join(space.root, "artifacts");
  // Unchecked, the first job's name reached every summary and the two empty jobs read as complete.
  const jobs = [
    { job: "Error SECRET clock failure", runs: "vitest:.", cases: [attempt(1, 10)] },
    { job: "Web", runs: " " },
    { job: "Server 1", runs: "0" },
  ];
  const outputs = jobs.map(({ job, runs, cases }, index) => {
    const folder = path.join(artifacts, `job-${index}`);
    if (cases) writeRun(folder, cases);
    return execFileSync(process.execPath, [script, "job"], {
      encoding: "utf8",
      env: childEnv({
        [CASE_TIMINGS_ENV]: folder,
        WINDOWS_CASE_TIMINGS_JOB: job,
        WINDOWS_CASE_TIMINGS_RUNS: runs,
        T3_TEST_WINDOWS_JOB_START: String(started),
        T3_WINDOWS_DIAGNOSTICS_CLOCK: EXACT,
        GITHUB_WORKSPACE: space.work,
        GITHUB_STEP_SUMMARY: path.join(space.temp, "job-summary.md"),
      }),
    });
  });

  const output = compareRun(space, artifacts, ["Other packages", "Web", "Server 1"]);
  const summaries = ["job-summary.md", "run-summary.md"].map((name) =>
    fs.readFileSync(path.join(space.temp, name), "utf8"),
  );

  assert.deepEqual(
    {
      notice: noticeLines(output),
      leaks: [...outputs, output, ...summaries].filter((each) => each.includes("SECRET")).length,
      history: fs.existsSync(space.history),
    },
    {
      notice: [
        "::notice title=First-attempt test timings::incomplete: 0 flagged, 0 of 1 first attempts compared with their own median, 1 of 1 test runs complete (2 of 3 jobs reported timings; 1 unexpected jobs reported timings; unlabeled timings 1: expected test runs missing; Web: expected test runs missing; Server 1: expected test runs missing)",
      ],
      leaks: 0,
      history: false,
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
      { type: "start", runner: "vitest", scope: SCOPE },
      { type: "case", ...attempt(1, 140) },
      { type: "case", ...attempt(2, 15_201) },
      { type: "case", ...attempt(3, 900) },
      { type: "case", ...attempt(4, 0), durationMs: null },
      { type: "case", ...attempt(5, 50), startTime: null },
      {
        type: "end",
        files: 1,
        executed: 5,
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
  const nodeScope = runScope("node", ".");
  const cut = readCaseRun(
    JSON.stringify({ type: "start", runner: "node", scope: nodeScope }) + '\n{"type":"ca',
  );

  const { verdict, counts, flagged, reasons } = assessTimings(
    [jobTimings("Web", [SCOPE, nodeScope], started, EXACT, [complete, cut])],
    ["Web"],
    history,
  );

  assert.deepEqual(
    { verdict, counts, flagged, reasons },
    {
      verdict: "incomplete",
      counts: { flagged: 0, within: 1, unmeasured: 1, unknown: 3, ambiguous: 0 },
      flagged: [],
      reasons: ["Web: ended before reporting its totals", "3 cases without a measurable excess"],
    },
  );
});

function artifactsOf(space, jobs) {
  const artifacts = path.join(space.root, "artifacts");
  for (const [
    index,
    { job, runs, expectedRuns = runs.map(({ run = "vitest:." }) => run) },
  ] of jobs.entries()) {
    const folder = path.join(artifacts, `job-${index}`);
    for (const { cases, end, run } of runs) writeRun(folder, cases, end, run);
    compareJob(space, folder, job, expectedRuns.join(","));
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
      runs: [
        { cases: [attempt(3, 10, { state: "failed" })], run: "vitest:packages/a" },
        { cases: [attempt(4, 20)], run: "node:." },
      ],
    },
  ]);

  const output = compareRun(space, artifacts, ["Server 1", "Web", "Other packages"]);
  const history = JSON.parse(fs.readFileSync(space.history, "utf8"));

  assert.deepEqual(
    {
      notice: noticeLines(output),
      output: fs.readFileSync(path.join(space.temp, "output.txt"), "utf8"),
      history,
    },
    {
      notice: [
        "::notice title=First-attempt test timings::clean: 0 flagged, 1 of 4 first attempts compared with their own median, 4 of 4 test runs complete",
      ],
      output: "history=updated\n",
      history: {
        version: 1,
        runs: 6,
        cases: {
          [id(1)]: { durations: [100, 100, 100, 140.4], seen: 6 },
          [id(2)]: { durations: [3_000], seen: 6 },
          [id(4)]: { durations: [20], seen: 6 },
        },
      },
    },
  );
});

test("missing jobs, missing runs, unrecorded cases and shared identities keep a run from qualifying or adding to the history", (t) => {
  const space = workspace(t);
  const artifacts = artifactsOf(space, [
    {
      job: "Server 1",
      runs: [{ cases: [attempt(1, 10)] }],
      expectedRuns: ["vitest:.", "vitest:apps/server"],
    },
    { job: "Web", runs: [{ cases: [attempt(1, 10), attempt(2, 10)], end: { executed: 3 } }] },
    { job: "Other packages", runs: [{ cases: [attempt(3, 10)] }] },
  ]);

  const output = compareRun(space, artifacts, ["Server 1", "Server 2", "Web", "Other packages"]);

  assert.deepEqual(
    {
      notice: noticeLines(output),
      history: fs.existsSync(space.history),
      output: fs.existsSync(path.join(space.temp, "output.txt")),
    },
    {
      notice: [
        "::notice title=First-attempt test timings::incomplete: 0 flagged, 0 of 4 first attempts compared with their own median, 2 of 3 test runs complete (3 of 4 jobs reported timings; Server 1: 1 of 2 test runs reported; Web: 2 of 3 executed cases recorded; 2 cases share an identity)",
      ],
      history: false,
      output: false,
    },
  );
});

// Every job and test run reports, so only the last run's own completeness can keep Server 1's
// 500 ms out of the history: there it would move the median from 100 to 300 ms, and the next
// run's 15,200 ms attempt would pass as within it.
for (const [name, last, reasons] of [
  [
    "a test run stopped after its start",
    { cases: [], end: null },
    "1 of 3 first attempts compared with their own median, 3 of 4 test runs complete (Other packages: ended before reporting its totals)",
  ],
  [
    "a test run that did not record every case it executed",
    { cases: [attempt(4, 20)], end: { executed: 2, missing: 1 } },
    "1 of 4 first attempts compared with their own median, 3 of 4 test runs complete (Other packages: 1 executed cases were not recorded; 1 of 2 executed cases recorded)",
  ],
  [
    "a case recorded under another case's identity",
    { cases: [attempt(2, 10)] },
    "1 of 4 first attempts compared with their own median, 4 of 4 test runs complete (2 cases share an identity)",
  ],
]) {
  test(`${name} adds nothing to the history, so the next stall is still flagged`, (t) => {
    const space = workspace(t);
    writeHistory(space.history, { 1: [100, 100, 500] });
    const before = fs.readFileSync(space.history, "utf8");
    const suite = (slow, lastRun) => {
      fs.rmSync(path.join(space.root, "artifacts"), { recursive: true, force: true });
      const artifacts = artifactsOf(space, [
        { job: "Server 1", runs: [{ cases: [attempt(1, slow)] }] },
        { job: "Web", runs: [{ cases: [attempt(2, 10)] }] },
        {
          job: "Other packages",
          runs: [
            { cases: [attempt(3, 10)], run: "vitest:packages/a" },
            { ...lastRun, run: "node:." },
          ],
        },
      ]);
      return noticeLines(compareRun(space, artifacts, ["Server 1", "Web", "Other packages"]));
    };

    const first = suite(500, last);
    const after = {
      history: fs.readFileSync(space.history, "utf8"),
      output: fs.existsSync(path.join(space.temp, "output.txt")),
    };
    const next = suite(15_200, { cases: [attempt(4, 20)] });

    assert.deepEqual(
      { first, after, next },
      {
        first: [`::notice title=First-attempt test timings::incomplete: 0 flagged, ${reasons}`],
        after: { history: before, output: false },
        next: [
          "::notice title=First-attempt test timings::stall: 1 flagged, 1 of 4 first attempts compared with their own median, 4 of 4 test runs complete",
        ],
      },
    );
  });
}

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
test.skip("skipped twin", () => {});
test("skipped twin", () => {});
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
  const file = repoPath(path.join(space.work, "a.test.cjs"));

  assert.deepEqual(
    {
      status: result.status,
      spec: result.stdout.includes("FAILURE SECRET"),
      files: files.length,
      runner: run.runner,
      states: run.cases.map(({ state }) => state).toSorted(),
      ranFrom: run.scope === runScope("node", repoPath(space.work)),
      clocks: [...new Set(run.cases.map(({ clock }) => clock))],
      distinct: new Set(run.cases.map(({ id }) => id)).size,
      twin: run.cases.some(({ id }) => id === caseDigest("node", file, "skipped twin", 1)),
      end: run.end,
      leaks: ["SECRET", "same name", "a.test.cjs", "skipped"].filter((raw) => text.includes(raw)),
    },
    {
      status: 1,
      spec: true,
      files: 1,
      runner: "node",
      states: [
        "failed",
        "passed",
        "passed",
        "passed",
        "passed",
        "passed",
        "passed",
        "passed",
        "passed",
      ],
      ranFrom: true,
      clocks: ["approximate"],
      distinct: 9,
      twin: true,
      end: {
        files: 2,
        executed: 9,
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

test("node --test counts a failed suite hook against the run, though its totals say every test passed", (t) => {
  const space = workspace(t);
  const records = path.join(space.temp, "windows-case-timings");
  fs.writeFileSync(
    path.join(space.work, "hook.test.cjs"),
    `const { after, describe, test } = require("node:test");
describe("cleanup fails", () => {
  after(() => { throw new Error("HOOK SECRET"); });
  test("passes", () => {});
});
`,
  );
  fs.writeFileSync(
    path.join(space.work, "plain.test.cjs"),
    `const { describe, test } = require("node:test");
describe("plain", () => { test("fails in a suite", () => { throw new Error("x"); }); });
`,
  );

  const result = spawnSync(
    process.execPath,
    [
      "--test",
      `--test-reporter=${nodeReporter}`,
      "--test-reporter-destination=stdout",
      "hook.test.cjs",
      "plain.test.cjs",
    ],
    {
      cwd: space.work,
      encoding: "utf8",
      env: childEnv({ [CASE_TIMINGS_ENV]: records }),
      timeout: 120_000,
    },
  );
  const [name] = fs.readdirSync(records);
  const run = readCaseRun(fs.readFileSync(path.join(records, name), "utf8"));

  assert.deepEqual(
    { status: result.status, end: run.end, problems: runProblems(run) },
    {
      status: 1,
      end: {
        files: 2,
        executed: 2,
        missing: 0,
        unfinished: 0,
        moduleErrors: 1,
        errors: 0,
        dropped: 0,
        interrupted: false,
      },
      problems: ["1 test files reported errors outside their tests"],
    },
  );
});

test("a job outside the expected ones cannot stand in for one that reported nothing", (t) => {
  const space = workspace(t);
  // Counted rather than named, Server 9's timings once took the place of the missing Web job's.
  const artifacts = artifactsOf(space, [
    { job: "Server 1", runs: [{ cases: [attempt(1, 10)] }] },
    { job: "Server 9", runs: [{ cases: [attempt(2, 10)] }] },
  ]);

  const output = compareRun(space, artifacts, ["Server 1", "Web"]);

  assert.deepEqual(
    {
      notice: noticeLines(output),
      history: fs.existsSync(space.history),
    },
    {
      notice: [
        "::notice title=First-attempt test timings::incomplete: 0 flagged, 0 of 2 first attempts compared with their own median, 2 of 2 test runs complete (1 of 2 jobs reported timings; 1 unexpected jobs reported timings)",
      ],
      history: false,
    },
  );
});

test("a test run of another runner or folder cannot stand in for one the job expects", (t) => {
  const space = workspace(t);
  // Counted alone, these three runs match the three the job expects, though node --test never reported.
  const artifacts = artifactsOf(space, [
    {
      job: "Other packages",
      runs: [
        { cases: [attempt(1, 10)], run: "vitest:packages/a" },
        { cases: [attempt(2, 10)], run: "vitest:." },
        { cases: [attempt(3, 10)], run: "vitest:." },
      ],
      // As the workflow's PowerShell step names a package folder.
      expectedRuns: ["vitest:.\\packages\\a", "vitest:.", "node:."],
    },
  ]);

  const output = compareRun(space, artifacts, ["Other packages"]);

  assert.deepEqual(
    {
      notice: noticeLines(output),
      history: fs.existsSync(space.history),
    },
    {
      notice: [
        "::notice title=First-attempt test timings::incomplete: 0 flagged, 0 of 3 first attempts compared with their own median, 3 of 3 test runs complete (Other packages: 2 of 3 test runs reported; Other packages: 1 unexpected test runs reported)",
      ],
      history: false,
    },
  );
});

test("node --test counts a file whose worker exited mid-test as unfinished, though its totals leave it out", (t) => {
  const space = workspace(t);
  const records = path.join(space.temp, "windows-case-timings");
  fs.writeFileSync(
    path.join(space.work, "exits.test.cjs"),
    `const { test } = require("node:test");
test("passes", () => {});
test("fails", () => { throw new Error("x"); });
test("exits", async () => { await new Promise((resolve) => setImmediate(resolve)); process.exit(0); });
`,
  );
  fs.writeFileSync(
    path.join(space.work, "fine.test.cjs"),
    'require("node:test").test("fine", () => {});\n',
  );

  const result = spawnSync(
    process.execPath,
    [
      "--test",
      `--test-reporter=${nodeReporter}`,
      "--test-reporter-destination=stdout",
      "exits.test.cjs",
      "fine.test.cjs",
    ],
    {
      cwd: space.work,
      encoding: "utf8",
      env: childEnv({ [CASE_TIMINGS_ENV]: records }),
      timeout: 120_000,
    },
  );
  const [name] = fs.readdirSync(records);
  const run = readCaseRun(fs.readFileSync(path.join(records, name), "utf8"));

  assert.deepEqual(
    { status: result.status, end: run.end, problems: runProblems(run) },
    {
      status: 1,
      end: {
        files: 2,
        executed: 3,
        missing: 0,
        unfinished: 1,
        moduleErrors: 0,
        errors: 0,
        dropped: 0,
        interrupted: false,
      },
      problems: ["1 cases or test files did not finish"],
    },
  );
});

test("node --test gives a test that a helper module registers to the test file that ran it", (t) => {
  const space = workspace(t);
  const records = path.join(space.temp, "windows-case-timings");
  fs.writeFileSync(
    path.join(space.work, "helper.cjs"),
    `const { describe, test } = require("node:test");
exports.check = (name) => test(name, () => {});
exports.group = (name, body) => describe(name, body);
`,
  );
  fs.writeFileSync(
    path.join(space.work, "a.test.cjs"),
    `const { describe, test } = require("node:test");
const { check, group } = require("./helper.cjs");
describe("outer", () => { check("via helper"); });
group("helper group", () => { test("inside", () => {}); });
`,
  );

  const result = spawnSync(
    process.execPath,
    [
      "--test",
      `--test-reporter=${nodeReporter}`,
      "--test-reporter-destination=stdout",
      "a.test.cjs",
    ],
    {
      cwd: space.work,
      encoding: "utf8",
      env: childEnv({ [CASE_TIMINGS_ENV]: records }),
      timeout: 120_000,
    },
  );
  const [name] = fs.readdirSync(records);
  const run = readCaseRun(fs.readFileSync(path.join(records, name), "utf8"));
  const file = repoPath(path.join(space.work, "a.test.cjs"));

  assert.deepEqual(
    {
      status: result.status,
      ids: run.cases.map(({ id }) => id).toSorted(),
      files: [...new Set(run.cases.map((record) => record.file))],
      end: run.end,
      problems: runProblems(run),
    },
    {
      status: 0,
      ids: [
        caseDigest("node", file, "outer > via helper", 0),
        caseDigest("node", file, "helper group > inside", 0),
      ].toSorted(),
      files: [fileDigest(file)],
      end: {
        files: 1,
        executed: 2,
        missing: 0,
        unfinished: 0,
        moduleErrors: 0,
        errors: 0,
        dropped: 0,
        interrupted: false,
      },
      problems: [],
    },
  );
});

test("a reporter that cannot write its records stays silent and leaves the exit status", (t) => {
  const space = workspace(t);
  const blocked = path.join(space.temp, "not-a-folder");
  fs.writeFileSync(blocked, "");
  fs.writeFileSync(
    path.join(space.work, "c.test.cjs"),
    'require("node:test").test("passes", () => {});\n',
  );

  const result = spawnSync(
    process.execPath,
    [
      "--test",
      `--test-reporter=${nodeReporter}`,
      "--test-reporter-destination=stdout",
      "c.test.cjs",
    ],
    {
      cwd: space.work,
      encoding: "utf8",
      env: childEnv({ [CASE_TIMINGS_ENV]: path.join(blocked, "records") }),
      timeout: 120_000,
    },
  );

  assert.deepEqual(
    { status: result.status, stdout: result.stdout, stderr: result.stderr },
    { status: 0, stdout: "", stderr: "" },
  );
});
