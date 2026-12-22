const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  CASE_TIMINGS_ENV,
  JOB_FILE,
  assessTimings,
  jobTimings,
  openCaseRecords,
  parseHistory,
  readCaseRun,
  runScope,
  updateHistory,
} = require("../../scripts/lib/windows-case-timings.ts");
const { testDurationOutlier } = require("../../scripts/lib/windows-stall.ts");
const { EXACT, childEnv, started, workspace } = require("./windows-case-timings.testkit.cjs");

const script = path.join(__dirname, "windows-case-timings.cjs");
const stallReport = path.join(__dirname, "windows-stall-report.cjs");
const FILE = "00000000000000f0";
const id = (n) => n.toString(16).padStart(16, "0");
const SCOPE = runScope("vitest", ".");

const attempt = (n, durationMs, extra = {}) => ({
  id: id(n),
  file: FILE,
  state: "passed",
  startTime: started + 60_000,
  durationMs,
  clock: "exact",
  retried: false,
  repeated: false,
  distinct: true,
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

function compareJob({ work, temp }, records, job, runs = "vitest:.", env = {}) {
  return execFileSync(process.execPath, [script, "job"], {
    encoding: "utf8",
    env: childEnv({
      [CASE_TIMINGS_ENV]: records,
      WINDOWS_CASE_TIMINGS_JOB: job,
      WINDOWS_CASE_TIMINGS_RUNS: runs,
      T3_TEST_WINDOWS_JOB_START: String(started),
      T3_WINDOWS_DIAGNOSTICS_CLOCK: EXACT,
      RUNNER_TEMP: temp,
      GITHUB_WORKSPACE: work,
      GITHUB_STEP_SUMMARY: path.join(temp, "job-summary.md"),
      ...env,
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
  compareJob(space, second, "Web", "vitest:.", { T3_WINDOWS_DIAGNOSTICS_CLOCK: "runner clock" });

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

// One complete Vitest test run with these first attempts.
const webRun = (cases) =>
  readCaseRun(
    [
      { type: "start", runner: "vitest", scope: SCOPE },
      ...cases.map((record) => ({ type: "case", ...record })),
      {
        type: "end",
        files: 1,
        executed: cases.length,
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

const assessWeb = (history, cases) =>
  assessTimings([jobTimings("Web", [SCOPE], started, EXACT, [webRun(cases)])], ["Web"], history);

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

  const { verdict, counts } = assessWeb(history, [attempt(1, 15_200.3)]);

  assert.deepEqual(
    { stored: history.cases.get(id(1))?.durations, verdict, within: counts.within },
    { stored: [200.4, 200.4, 200.4], verdict: "clean", within: 1 },
  );
});

test("first attempts with no median yet leave the run incomplete, however quick, and start their history", (t) => {
  const space = workspace(t);
  const artifacts = artifactsOf(space, [
    { job: "Web", runs: [{ cases: [attempt(1, 10), attempt(2, 15_000)] }] },
  ]);

  const output = compareRun(space, artifacts, ["Web"]);
  const { cases } = JSON.parse(fs.readFileSync(space.history, "utf8"));

  assert.deepEqual(
    {
      notice: noticeLines(output),
      stored: [cases[id(1)].durations, cases[id(2)].durations],
    },
    {
      notice: [
        "::notice title=First-attempt test timings::incomplete: 0 flagged, 0 of 2 first attempts compared with their own median, 1 of 1 test runs complete (2 first attempts without a median yet)",
      ],
      stored: [[10], [15_000]],
    },
  );
});

for (const [name, jobStart] of [
  ["without its start", ""],
  ["whose start is blank", " \t "],
]) {
  test(`a job ${name} leaves the run incomplete, though its first attempts still join the history`, (t) => {
    const space = workspace(t);
    writeHistory(space.history, { 1: [100, 100, 100] });
    const artifacts = path.join(space.root, "artifacts");
    const folder = path.join(artifacts, "job-0");
    writeRun(folder, [attempt(1, 120)]);

    const job = compareJob(space, folder, "Web", "vitest:.", {
      T3_TEST_WINDOWS_JOB_START: jobStart,
    });
    const output = compareRun(space, artifacts, ["Web"]);

    assert.deepEqual(
      {
        job: job.trim(),
        notice: noticeLines(output),
        stored: JSON.parse(fs.readFileSync(space.history, "utf8")).cases[id(1)].durations,
      },
      {
        job: "First-attempt test timings · Web: incomplete · 0 of 1 first attempts flagged",
        notice: [
          "::notice title=First-attempt test timings::incomplete: 0 flagged, 1 of 1 first attempts compared with their own median, 1 of 1 test runs complete (Web: job start missing)",
        ],
        stored: [100, 100, 100, 120],
      },
    );
  });
}

test("a job's first attempts timed before the job started leave it incomplete", (t) => {
  const space = workspace(t);
  writeHistory(space.history, { 1: [20, 20, 20], 2: [20, 20, 20] });
  const records = path.join(space.temp, "windows-case-timings");
  writeRun(records, [
    attempt(1, 20, { startTime: -1 }),
    attempt(2, 20, { startTime: started - 1 }),
  ]);

  assert.equal(
    compareJob(space, records, "Web").trim(),
    "First-attempt test timings · Web: incomplete · 0 of 2 first attempts flagged",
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
        "::notice title=First-attempt test timings::incomplete: 0 flagged, 0 of 1 first attempts compared with their own median, 1 of 1 test runs complete (2 of 3 jobs reported timings; 1 unexpected jobs reported timings; unlabeled timings 1: expected test runs missing; unlabeled timings 1: job start missing; Web: expected test runs missing; Web: no first attempts recorded; Server 1: expected test runs missing; Server 1: no first attempts recorded; 1 first attempts without a median yet)",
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
  const complete = webRun([
    attempt(1, 140),
    attempt(2, 15_201),
    attempt(3, 900),
    attempt(4, 0, { durationMs: null }),
    attempt(5, 50, { startTime: null }),
  ]);
  const nodeScope = runScope("node", ".");
  const cut = readCaseRun(
    JSON.stringify({ type: "start", runner: "node", scope: nodeScope }) + '\n{"type":"ca',
  );

  const { verdict, covered, counts, flagged, reasons } = assessTimings(
    [jobTimings("Web", [SCOPE, nodeScope], started, EXACT, [complete, cut])],
    ["Web"],
    history,
  );

  assert.deepEqual(
    { verdict, covered, counts, flagged, reasons },
    {
      verdict: "incomplete",
      covered: false,
      counts: { flagged: 0, within: 1, unmeasured: 2, unknown: 2, ambiguous: 0 },
      flagged: [],
      reasons: [
        "Web: ended before reporting its totals",
        "2 first attempts without a median yet",
        "2 first attempts without a valid start or duration",
      ],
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
  writeHistory(space.history, {
    1: [100, 100, 100],
    2: [3_000, 3_000, 3_000],
    3: [10, 10, 10],
    4: [20, 20, 20],
  });
  const artifacts = artifactsOf(space, [
    { job: "Server 1", runs: [{ cases: [attempt(1, 140.4)] }] },
    { job: "Web", runs: [{ cases: [attempt(2, 3_000)] }] },
    {
      job: "Other packages",
      runs: [
        { cases: [attempt(3, 10)], run: "vitest:packages/a" },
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
        "::notice title=First-attempt test timings::clean: 0 flagged, 4 of 4 first attempts compared with their own median, 4 of 4 test runs complete",
      ],
      output: "history=updated\n",
      history: {
        version: 1,
        runs: 6,
        cases: {
          [id(1)]: { durations: [100, 100, 100, 140.4], seen: 6 },
          [id(2)]: { durations: [3_000, 3_000, 3_000, 3_000], seen: 6 },
          [id(3)]: { durations: [10, 10, 10, 10], seen: 6 },
          [id(4)]: { durations: [20, 20, 20, 20], seen: 6 },
        },
      },
    },
  );
});

test("a failed first attempt within its median leaves the run incomplete and adds nothing to the history", (t) => {
  const space = workspace(t);
  writeHistory(space.history, { 1: [10, 10, 10], 2: [20, 20, 20] });
  // Its time may be a hook's that failed before its body ran, so it shows no stall-free run.
  const artifacts = artifactsOf(space, [
    { job: "Web", runs: [{ cases: [attempt(1, 10, { state: "failed" }), attempt(2, 20)] }] },
  ]);

  const output = compareRun(space, artifacts, ["Web"]);
  const { cases } = JSON.parse(fs.readFileSync(space.history, "utf8"));

  assert.deepEqual(
    { notice: noticeLines(output), stored: [cases[id(1)].durations, cases[id(2)].durations] },
    {
      notice: [
        "::notice title=First-attempt test timings::incomplete: 0 flagged, 2 of 2 first attempts compared with their own median, 1 of 1 test runs complete (1 first attempts failed within their median)",
      ],
      stored: [
        [10, 10, 10],
        [20, 20, 20, 20],
      ],
    },
  );
});

test("a stalled first attempt stays out of its case's history, so the next stall still shows, and a case that stays slow gets a new median once its old one expires", () => {
  const step = (history, cases) => {
    const assessment = assessWeb(history, cases);
    return { verdict: assessment.verdict, history: updateHistory(history, assessment) };
  };
  // One value of this short history is already high, so a stall stored beside it would move the
  // median by the gap between them.
  const short = parseHistory(
    JSON.stringify({
      version: 1,
      runs: 5,
      cases: {
        [id(1)]: { durations: [100, 100, 500], seen: 5 },
        [id(2)]: { durations: [20, 20, 20], seen: 5 },
      },
    }),
  );
  const first = step(short, [attempt(1, 15_500), attempt(2, 20)]);
  const second = step(first.history, [attempt(1, 15_200), attempt(2, 20)]);
  // Its last value is 29 covered runs old, so one more covered run that adds none expires it.
  const old = parseHistory(
    JSON.stringify({
      version: 1,
      runs: 30,
      cases: { [id(1)]: { durations: [100, 100, 100], seen: 1 } },
    }),
  );
  const expired = step(old, [attempt(1, 20_000)]);
  const renewed = [1, 2, 3].reduce(
    (current) => step(current.history, [attempt(1, 20_000)]),
    expired,
  );

  assert.deepEqual(
    {
      first: first.verdict,
      kept: [first.history.cases.get(id(1)), first.history.cases.get(id(2))],
      second: second.verdict,
      expired: [expired.verdict, expired.history.cases.has(id(1))],
      renewed: [
        renewed.history.cases.get(id(1))?.durations,
        assessWeb(renewed.history, [attempt(1, 20_000)]).verdict,
      ],
    },
    {
      first: "stall",
      kept: [
        { durations: [100, 100, 500], seen: 5 },
        { durations: [20, 20, 20, 20], seen: 6 },
      ],
      second: "stall",
      expired: ["stall", false],
      renewed: [[20_000, 20_000, 20_000], "clean"],
    },
  );
});

test("cases named alike are never compared and drop their history, so neither inherits a median once the other is gone", () => {
  // Case 1 alone had a 200 ms median. Then a slow case of its name joined it, and later the first
  // was removed, leaving the newcomer alone under that name.
  const history = parseHistory(
    JSON.stringify({
      version: 1,
      runs: 5,
      cases: {
        [id(1)]: { durations: [200, 200, 200], seen: 5 },
        [id(2)]: { durations: [20, 20, 20], seen: 5 },
      },
    }),
  );
  const alike = { distinct: false };
  const together = assessWeb(history, [
    attempt(1, 150, alike),
    attempt(1, 20_000, alike),
    attempt(2, 20),
  ]);
  const after = updateHistory(history, together);
  const alone = assessWeb(after ?? history, [attempt(1, 20_000), attempt(2, 20)]);

  assert.deepEqual(
    {
      together: [together.verdict, together.reasons, together.counts],
      kept: [after?.cases.has(id(1)), after?.cases.get(id(2))?.durations],
      alone: [alone.verdict, alone.counts],
    },
    {
      together: [
        "incomplete",
        ["2 first attempts without an identity of their own"],
        { flagged: 0, within: 1, unmeasured: 0, unknown: 0, ambiguous: 2 },
      ],
      kept: [false, [20, 20, 20, 20]],
      alone: ["incomplete", { flagged: 0, within: 1, unmeasured: 1, unknown: 0, ambiguous: 0 }],
    },
  );
});

test("a name two cases share drops its history even in a run too incomplete to add times, so the one left alone has no median to stall against", () => {
  const history = parseHistory(
    JSON.stringify({
      version: 1,
      runs: 5,
      cases: {
        [id(1)]: { durations: [200, 200, 200], seen: 5 },
        [id(2)]: { durations: [20, 20, 20], seen: 5 },
      },
    }),
  );
  const alike = { distinct: false };
  const nodeScope = runScope("node", ".");
  const cut = readCaseRun(
    JSON.stringify({ type: "start", runner: "node", scope: nodeScope }) + '\n{"type":"ca',
  );
  const together = assessTimings(
    [
      jobTimings("Web", [SCOPE, nodeScope], started, EXACT, [
        webRun([attempt(1, 150, alike), attempt(1, 20_000, alike), attempt(2, 20)]),
        cut,
      ]),
    ],
    ["Web"],
    history,
  );
  const after = updateHistory(history, together);
  const alone = assessWeb(after ?? history, [attempt(1, 20_000), attempt(2, 20)]);

  assert.deepEqual(
    {
      together: [together.covered, together.counts],
      after: after && { runs: after.runs, cases: [...after.cases] },
      alone: [alone.verdict, alone.counts],
    },
    {
      together: [false, { flagged: 0, within: 1, unmeasured: 0, unknown: 0, ambiguous: 2 }],
      after: { runs: 5, cases: [[id(2), { durations: [20, 20, 20], seen: 5 }]] },
      alone: ["incomplete", { flagged: 0, within: 1, unmeasured: 1, unknown: 0, ambiguous: 0 }],
    },
  );
});

test("a case without a valid time leaves the run incomplete though another case shares its name, so no time joins the history", () => {
  // Joined to the history, 500 ms would move case 1's median from 100 to 300 ms and let the next
  // run's 15,200 ms attempt pass as within it.
  const history = parseHistory(
    JSON.stringify({
      version: 1,
      runs: 5,
      cases: {
        [id(1)]: { durations: [100, 100, 500], seen: 5 },
        [id(2)]: { durations: [10, 10, 10], seen: 5 },
      },
    }),
  );
  const alike = { distinct: false };
  const first = assessWeb(history, [
    attempt(1, 500),
    attempt(2, 10, { ...alike, durationMs: null }),
    attempt(2, 10, alike),
  ]);
  const after = updateHistory(history, first);
  const next = assessWeb(after ?? history, [attempt(1, 15_200)]);

  assert.deepEqual(
    {
      first: [first.covered, first.counts],
      after: after && { runs: after.runs, cases: [...after.cases] },
      next: next.verdict,
    },
    {
      first: [false, { flagged: 0, within: 1, unmeasured: 0, unknown: 1, ambiguous: 1 }],
      after: { runs: 5, cases: [[id(1), { durations: [100, 100, 500], seen: 5 }]] },
      next: "stall",
    },
  );
});

test("a job reported twice gives no two cases one name, so its cases keep their history", () => {
  const history = parseHistory(
    JSON.stringify({
      version: 1,
      runs: 5,
      cases: { [id(1)]: { durations: [20, 20, 20], seen: 5 } },
    }),
  );
  const report = () => jobTimings("Web", [SCOPE], started, EXACT, [webRun([attempt(1, 20)])]);
  const twice = assessTimings([report(), report()], ["Web"], history);

  assert.deepEqual(
    { twice: [twice.covered, twice.counts], after: updateHistory(history, twice) },
    {
      twice: [false, { flagged: 0, within: 2, unmeasured: 0, unknown: 0, ambiguous: 0 }],
      after: undefined,
    },
  );
});

test("missing jobs, missing runs and unrecorded cases keep a run from qualifying or adding to the history, and shared identities from qualifying", (t) => {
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
        "::notice title=First-attempt test timings::incomplete: 0 flagged, 0 of 4 first attempts compared with their own median, 2 of 3 test runs complete (3 of 4 jobs reported timings; Server 1: 1 of 2 test runs reported; Web: 2 of 3 executed cases recorded; 2 first attempts without a median yet; 2 first attempts without an identity of their own)",
      ],
      history: false,
      output: false,
    },
  );
});

// Every job and test run reports and every case has a median, so only the last run's own defect
// can keep Server 1's 500 ms out of the history: there it would move the median from 100 to
// 300 ms, and the next run's 15,200 ms attempt would pass as within it.
const INVALID_TIMING = "1 first attempts without a valid start or duration";
for (const [name, last, reasons] of [
  [
    "a test run stopped after its start",
    { cases: [], end: null },
    "3 of 3 first attempts compared with their own median, 3 of 4 test runs complete (Other packages: ended before reporting its totals)",
  ],
  [
    "a test run that did not record every case it executed",
    { cases: [attempt(4, 20)], end: { executed: 2, missing: 1 } },
    "4 of 4 first attempts compared with their own median, 3 of 4 test runs complete (Other packages: 1 executed cases were not recorded; 1 of 2 executed cases recorded)",
  ],
  [
    "a case without its start",
    { cases: [attempt(4, 20, { startTime: null })] },
    `3 of 4 first attempts compared with their own median, 4 of 4 test runs complete (${INVALID_TIMING})`,
  ],
  [
    "a case without its duration",
    { cases: [attempt(4, 20, { durationMs: null })] },
    `3 of 4 first attempts compared with their own median, 4 of 4 test runs complete (${INVALID_TIMING})`,
  ],
  [
    "a case with a negative duration",
    { cases: [attempt(4, -1)] },
    `3 of 4 first attempts compared with their own median, 4 of 4 test runs complete (${INVALID_TIMING})`,
  ],
  [
    "a case with a start before 1970",
    { cases: [attempt(4, 20, { startTime: -1 })] },
    `3 of 4 first attempts compared with their own median, 4 of 4 test runs complete (${INVALID_TIMING})`,
  ],
  [
    "a case with a start before its job's",
    { cases: [attempt(4, 20, { startTime: started - 1 })] },
    `3 of 4 first attempts compared with their own median, 4 of 4 test runs complete (${INVALID_TIMING})`,
  ],
]) {
  test(`${name} adds nothing to the history, so the next stall is still flagged`, (t) => {
    const space = workspace(t);
    writeHistory(space.history, {
      1: [100, 100, 500],
      2: [10, 10, 10],
      3: [10, 10, 10],
      4: [20, 20, 20],
    });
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
          "::notice title=First-attempt test timings::stall: 1 flagged, 4 of 4 first attempts compared with their own median, 4 of 4 test runs complete",
        ],
      },
    );
  });
}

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
        "::notice title=First-attempt test timings::incomplete: 0 flagged, 0 of 2 first attempts compared with their own median, 2 of 2 test runs complete (1 of 2 jobs reported timings; 1 unexpected jobs reported timings; 2 first attempts without a median yet)",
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
        "::notice title=First-attempt test timings::incomplete: 0 flagged, 0 of 3 first attempts compared with their own median, 3 of 3 test runs complete (Other packages: 2 of 3 test runs reported; Other packages: 1 unexpected test runs reported; 3 first attempts without a median yet)",
      ],
      history: false,
    },
  );
});
