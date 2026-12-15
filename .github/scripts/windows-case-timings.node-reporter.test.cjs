const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const {
  CASE_TIMINGS_ENV,
  assessTimings,
  caseDigest,
  fileDigest,
  jobTimings,
  parseHistory,
  readCaseRun,
  repoPath,
  runProblems,
  runScope,
  updateHistory,
} = require("../../scripts/lib/windows-case-timings.ts");
const { EXACT, childEnv, workspace } = require("./windows-case-timings.testkit.cjs");

// node --test imports a reporter path as a URL, and reads a Windows drive letter as its scheme.
const nodeReporter = pathToFileURL(
  path.join(__dirname, "../../scripts/lib/windows-case-timings-node.ts"),
).href;

// Writes the fixture files into the workspace and runs node --test on its *.test.cjs and *.test.mjs
// files with the case-timings reporter after any `reporters`, as the Windows workflow runs it.
function nodeTest(space, files, { reporters = [], records } = {}) {
  const directory = records ?? path.join(space.temp, "windows-case-timings");
  for (const [name, source] of Object.entries(files)) {
    fs.writeFileSync(path.join(space.work, name), source);
  }
  const result = spawnSync(
    process.execPath,
    [
      "--test",
      ...reporters,
      `--test-reporter=${nodeReporter}`,
      "--test-reporter-destination=stdout",
      ...Object.keys(files).filter((name) => /\.test\.[cm]js$/.test(name)),
    ],
    {
      cwd: space.work,
      encoding: "utf8",
      env: childEnv({ [CASE_TIMINGS_ENV]: directory }),
      timeout: 120_000,
    },
  );
  const written = fs.existsSync(directory) ? fs.readdirSync(directory) : [];
  const text = written.length ? fs.readFileSync(path.join(directory, written[0]), "utf8") : "";
  return { result, written: written.length, text, run: readCaseRun(text) };
}

// A fixed start before any real run, as a job's start precedes its tests.
const JOB_START = Date.UTC(2020, 0, 1);

// A median for each of these cases, so that only how the assessed run went can keep it from qualifying.
const mediansFor = (cases) => ({
  runs: 3,
  cases: new Map(cases.map(({ id }) => [id, { durations: [0, 0, 0], seen: 3 }])),
});

const assessRun = (run, history) =>
  assessTimings(
    [jobTimings("Other packages", [run.scope], JOB_START, EXACT, [run])],
    ["Other packages"],
    history,
  );

test("node --test records first attempts through its reporter and keeps its own report and exit status", (t) => {
  const space = workspace(t);
  const { result, written, text, run } = nodeTest(
    space,
    {
      "a.test.cjs": `const { describe, test } = require("node:test");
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
      "b.test.cjs": 'throw new Error("LOAD SECRET");\n',
    },
    { reporters: ["--test-reporter=spec", "--test-reporter-destination=stdout"] },
  );
  const file = repoPath(path.join(space.work, "a.test.cjs"));

  assert.deepEqual(
    {
      status: result.status,
      spec: result.stdout.includes("FAILURE SECRET"),
      written,
      runner: run.runner,
      states: run.cases.map(({ state }) => state).toSorted(),
      ranFrom: run.scope === runScope("node", repoPath(space.work)),
      clocks: [...new Set(run.cases.map(({ clock }) => clock))],
      distinct: new Set(run.cases.map(({ id }) => id)).size,
      twin: run.cases.some(({ id }) => id === caseDigest("node", file, [["skipped twin", 1, 2]])),
      end: run.end,
      leaks: ["SECRET", "same name", "a.test.cjs", "skipped"].filter((raw) => text.includes(raw)),
    },
    {
      status: 1,
      spec: true,
      written: 1,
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
  const { result, run } = nodeTest(space, {
    "hook.test.cjs": `const { after, describe, test } = require("node:test");
describe("cleanup fails", () => {
  after(() => { throw new Error("HOOK SECRET"); });
  test("passes", () => {});
});
`,
    "plain.test.cjs": `const { describe, test } = require("node:test");
describe("plain", () => { test("fails in a suite", () => { throw new Error("x"); }); });
`,
  });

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

test("node --test records a test whose own hook failed with no time, so the hook can neither flag it nor qualify the run", (t) => {
  const space = workspace(t);
  const { result, text, run } = nodeTest(space, {
    "setup.test.cjs": `const { before, test } = require("node:test");
before(() => { throw new Error("SETUP SECRET"); });
test("first", () => {});
test("second", () => {});
`,
    "each.test.cjs": `const { afterEach, beforeEach, describe, test } = require("node:test");
describe("each", () => {
  beforeEach((t) => { if (t.name === "setup fails") throw new Error("SETUP SECRET"); });
  afterEach((t) => { if (t.name === "teardown fails") throw new Error("TEARDOWN SECRET"); });
  test("setup fails", () => {});
  test("teardown fails", () => {});
  test("sibling", () => {});
});
`,
  });
  const cases = Object.entries({
    first: "setup.test.cjs",
    second: "setup.test.cjs",
    "each > setup fails": "each.test.cjs",
    "each > teardown fails": "each.test.cjs",
    "each > sibling": "each.test.cjs",
  }).map(([name, file]) => [
    name,
    caseDigest(
      "node",
      repoPath(path.join(space.work, file)),
      name.split(" > ").map((level) => [level, 0, 1]),
    ),
  ]);
  // With a median for every test, nothing but the hooks' failures can keep the run from qualifying.
  const history = parseHistory(
    JSON.stringify({
      version: 1,
      runs: 3,
      cases: Object.fromEntries(cases.map(([, id]) => [id, { durations: [0, 0, 0], seen: 3 }])),
    }),
  );
  const assessment = assessRun(run, history);

  assert.deepEqual(
    {
      status: result.status,
      timed: Object.fromEntries(
        cases.map(([name, id]) => [
          name,
          Number.isFinite(run.cases.find((record) => record.id === id)?.durationMs),
        ]),
      ),
      end: run.end,
      problems: runProblems(run),
      verdict: assessment.verdict,
      counts: assessment.counts,
      history: updateHistory(history, assessment),
      leaks: ["SECRET", "setup", "sibling"].filter((raw) => text.includes(raw)),
    },
    {
      status: 1,
      timed: {
        first: false,
        second: false,
        "each > setup fails": false,
        "each > teardown fails": false,
        "each > sibling": true,
      },
      end: {
        files: 2,
        executed: 5,
        missing: 0,
        unfinished: 0,
        moduleErrors: 2,
        errors: 0,
        dropped: 0,
        interrupted: false,
      },
      problems: ["2 test files reported errors outside their tests"],
      verdict: "incomplete",
      counts: { flagged: 0, within: 1, unmeasured: 0, unknown: 4, ambiguous: 0 },
      history: undefined,
      leaks: [],
    },
  );
});

test("node --test records an expected failure with no time, as a failed hook passes it too, and an aborted test as failed", (t) => {
  const space = workspace(t);
  const { result, text, run } = nodeTest(space, {
    "expects.test.cjs": `const { beforeEach, describe, test } = require("node:test");
describe("expected", () => {
  beforeEach((t) => { if (t.name === "setup fails") throw new Error("SETUP SECRET"); });
  test("setup fails", { expectFailure: true }, () => { throw new Error("BODY SECRET"); });
  test("body fails", { expectFailure: true }, () => { throw new Error("BODY SECRET"); });
});
test("aborted", { signal: AbortSignal.abort() }, () => {});
test("passes", () => {});
`,
  });
  const history = mediansFor(run.cases);
  const assessment = assessRun(run, history);

  assert.deepEqual(
    {
      status: result.status,
      cases: run.cases.map(({ state, durationMs }) => ({
        state,
        timed: Number.isFinite(durationMs),
      })),
      end: run.end,
      verdict: assessment.verdict,
      reasons: assessment.reasons,
      history: updateHistory(history, assessment),
      leaks: ["SECRET", "setup", "aborted"].filter((raw) => text.includes(raw)),
    },
    {
      status: 1,
      cases: [
        { state: "passed", timed: false },
        { state: "passed", timed: false },
        { state: "failed", timed: true },
        { state: "passed", timed: true },
      ],
      end: {
        files: 1,
        executed: 4,
        missing: 0,
        unfinished: 0,
        moduleErrors: 0,
        errors: 0,
        dropped: 0,
        interrupted: false,
      },
      verdict: "incomplete",
      reasons: [
        "1 first attempts failed within their median",
        "2 first attempts without a valid start or duration",
      ],
      history: undefined,
      leaks: [],
    },
  );
});

test("node --test reads a directive given as a label or an empty string as node does", (t) => {
  const space = workspace(t);
  const { result, text, run } = nodeTest(space, {
    "labels.test.cjs": `const { beforeEach, describe, test } = require("node:test");
describe("labelled", () => {
  beforeEach(() => { throw new Error("SETUP SECRET"); });
  test("expects", { expectFailure: "known issue" }, () => {});
});
test("empty skip", { skip: "" }, () => {});
test("empty todo", { todo: "" }, () => {});
test("passes", () => {});
`,
  });
  const history = mediansFor(run.cases);
  const assessment = assessRun(run, history);

  assert.deepEqual(
    {
      status: result.status,
      cases: run.cases.map(({ state, durationMs }) => ({
        state,
        timed: Number.isFinite(durationMs),
      })),
      end: run.end,
      verdict: assessment.verdict,
      reasons: assessment.reasons,
      counts: assessment.counts,
      history: updateHistory(history, assessment),
      leaks: ["SECRET", "known issue", "expects", "empty"].filter((raw) => text.includes(raw)),
    },
    {
      status: 0,
      cases: [
        { state: "passed", timed: false },
        { state: "passed", timed: true },
      ],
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
      verdict: "incomplete",
      reasons: ["1 first attempts without a valid start or duration"],
      counts: { flagged: 0, within: 1, unmeasured: 0, unknown: 1, ambiguous: 0 },
      history: undefined,
      leaks: [],
    },
  );
});

test("node --test counts a skipped or todo test that failed, by a hook or its own body, against the run without timing it", (t) => {
  // Its totals count such a test as neither passed nor failed, and only a failed hook fails the run.
  const files = {
    "control.test.cjs": `const { test } = require("node:test");
test("passes", () => {});
test.skip("skipped", () => {});
test("skips itself", (t) => t.skip());
test("todo passes", { todo: true }, () => {});
`,
    "hook.test.cjs": `const { afterEach, describe, test } = require("node:test");
test("passes", () => {});
describe("cleanup", () => {
  afterEach(() => { throw new Error("HOOK SECRET"); });
  test("skips itself", (t) => t.skip());
  test("marks itself todo", (t) => t.todo());
});
`,
    "body.test.cjs": `const { test } = require("node:test");
test("passes", () => {});
test("todo fails", { todo: true }, () => { throw new Error("BODY SECRET"); });
test("skips, then fails", (t) => { t.skip(); throw new Error("BODY SECRET"); });
`,
  };
  const outcomes = Object.entries(files).map(([name, source]) => {
    const { result, text, run } = nodeTest(workspace(t), { [name]: source });
    const history = mediansFor(run.cases);
    const assessment = assessRun(run, history);
    return {
      status: result.status,
      recorded: run.cases.length,
      moduleErrors: run.end?.moduleErrors,
      verdict: assessment.verdict,
      extendsHistory: updateHistory(history, assessment) !== undefined,
      leaks: ["SECRET", "passes", "skip", "todo", "cleanup"].filter((raw) => text.includes(raw)),
    };
  });

  assert.deepEqual(outcomes, [
    {
      status: 0,
      recorded: 1,
      moduleErrors: 0,
      verdict: "clean",
      extendsHistory: true,
      leaks: [],
    },
    {
      status: 1,
      recorded: 1,
      moduleErrors: 1,
      verdict: "incomplete",
      extendsHistory: false,
      leaks: [],
    },
    {
      status: 0,
      recorded: 1,
      moduleErrors: 1,
      verdict: "incomplete",
      extendsHistory: false,
      leaks: [],
    },
  ]);
});

test("node --test gives each test or suite named like another beside it a new identity when one of them is registered or dropped, and keeps it when one is skipped", (t) => {
  const space = workspace(t);
  // A platform or a flag can register or skip a test with the name of another, and real suites
  // name tests alike too, as `it.each` without a placeholder or a suite declared twice does.
  const runWith = (records, extra) =>
    nodeTest(
      space,
      {
        "names.test.cjs": `const { describe, test } = require("node:test");
${extra}
test("sync", () => {});
describe("group", () => { test("inner", () => {}); });
describe("X > Y", () => { test("Z", () => {}); });
describe("X", () => { test("Y > Z", () => {}); });
`,
      },
      { records: path.join(space.temp, records) },
    );
  const single = runWith("single", "").run;
  const doubled = runWith(
    "doubled",
    'test("sync", () => {});\ndescribe("group", () => { test("inner", () => {}); });',
  );
  const skipped = runWith(
    "skipped",
    'test.skip("sync", () => {});\ndescribe.skip("group", () => { test("inner", () => {}); });',
  ).run;
  const outcome = (run, earlier) => {
    const history = mediansFor(earlier.cases);
    const assessment = assessRun(run, history);
    return {
      distinct: new Set(run.cases.map(({ id }) => id)).size,
      counts: assessment.counts,
      verdict: assessment.verdict,
      extends: updateHistory(history, assessment) !== undefined,
    };
  };

  assert.deepEqual(
    {
      doubledAfterSingle: outcome(doubled.run, single),
      skippedAfterSingle: outcome(skipped, single),
      skippedAfterDoubled: outcome(skipped, doubled.run),
      leaks: ["sync", "group", "inner"].filter((raw) => doubled.text.includes(raw)),
    },
    {
      // Only the two cases whose names nothing beside them shares keep their medians.
      doubledAfterSingle: {
        distinct: 6,
        counts: { flagged: 0, within: 2, unmeasured: 4, unknown: 0, ambiguous: 0 },
        verdict: "incomplete",
        extends: true,
      },
      skippedAfterSingle: {
        distinct: 4,
        counts: { flagged: 0, within: 2, unmeasured: 2, unknown: 0, ambiguous: 0 },
        verdict: "incomplete",
        extends: true,
      },
      skippedAfterDoubled: {
        distinct: 4,
        counts: { flagged: 0, within: 4, unmeasured: 0, unknown: 0, ambiguous: 0 },
        verdict: "clean",
        extends: true,
      },
      leaks: [],
    },
  );
});

test("node --test counts a test that its time limit or an abort stopped as node does: recorded as a failed first attempt that did not finish", (t) => {
  const space = workspace(t);
  const { result, text, run } = nodeTest(space, {
    "stopped.test.cjs": `const { test } = require("node:test");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
test("times out", { timeout: 5 }, () => wait(50));
const controller = new AbortController();
test("aborted", { signal: controller.signal }, () => {
  setTimeout(() => controller.abort(new Error("ABORT SECRET")), 5);
  return wait(50);
});
test("passes", () => {});
`,
  });
  const history = mediansFor(run.cases);
  const assessment = assessRun(run, history);

  assert.deepEqual(
    {
      status: result.status,
      cases: run.cases.map(({ state, durationMs }) => ({
        state,
        timed: Number.isFinite(durationMs),
      })),
      end: run.end,
      problems: runProblems(run),
      verdict: assessment.verdict,
      history: updateHistory(history, assessment),
      leaks: ["SECRET", "times out", "aborted"].filter((raw) => text.includes(raw)),
    },
    {
      status: 1,
      cases: [
        { state: "failed", timed: true },
        { state: "failed", timed: true },
        { state: "passed", timed: true },
      ],
      end: {
        files: 1,
        executed: 3,
        missing: 0,
        unfinished: 2,
        moduleErrors: 0,
        errors: 0,
        dropped: 0,
        interrupted: false,
      },
      problems: ["2 cases or test files did not finish"],
      verdict: "incomplete",
      history: undefined,
      leaks: [],
    },
  );
});

test("node --test tells a test named after its file, even at its first line, from the file's own result", (t) => {
  const space = workspace(t);
  const { result, run } = nodeTest(space, {
    "named.test.cjs": `const { test } = require("node:test");
test(__filename, () => {});
test(require("node:path").basename(__filename), () => {});
`,
    // The import is hoisted, so this test has its file's name, line and column, as the file's own
    // result does.
    "hoisted.test.mjs": `test(process.argv[1], () => {});
import { test } from "node:test";
`,
  });
  const history = mediansFor(run.cases);
  const assessment = assessRun(run, history);

  assert.deepEqual(
    {
      status: result.status,
      states: run.cases.map(({ state }) => state),
      end: run.end,
      problems: runProblems(run),
      verdict: assessment.verdict,
      extends: updateHistory(history, assessment)?.runs,
    },
    {
      status: 0,
      states: ["passed", "passed", "passed"],
      end: {
        files: 2,
        executed: 3,
        missing: 0,
        unfinished: 0,
        moduleErrors: 0,
        errors: 0,
        dropped: 0,
        interrupted: false,
      },
      problems: [],
      verdict: "clean",
      extends: 4,
    },
  );
});

test("node --test counts a file's own result against the run, as a worker that exits in its first test reports one as a file with no tests does", (t) => {
  const space = workspace(t);
  const { result, run } = nodeTest(space, {
    "exits.test.cjs": `const { test } = require("node:test");
test("exits", async () => { await new Promise((resolve) => setImmediate(resolve)); process.exit(0); });
test("never runs", () => {});
`,
    "empty.test.cjs": "// Defines no tests.\n",
    "fine.test.cjs": 'require("node:test").test("fine", () => {});\n',
  });
  const history = mediansFor(run.cases);
  const assessment = assessRun(run, history);

  assert.deepEqual(
    {
      status: result.status,
      end: run.end,
      verdict: assessment.verdict,
      history: updateHistory(history, assessment),
    },
    {
      status: 0,
      end: {
        files: 3,
        executed: 1,
        missing: 0,
        unfinished: 0,
        moduleErrors: 2,
        errors: 0,
        dropped: 0,
        interrupted: false,
      },
      verdict: "incomplete",
      history: undefined,
    },
  );
});

test("node --test counts a failed hook of the file itself against the run, without the test before it", (t) => {
  const space = workspace(t);
  const { result, text, run } = nodeTest(space, {
    "teardown.test.cjs": `const { after, test } = require("node:test");
test("passes", () => {});
after(() => { throw new Error("TEARDOWN SECRET"); });
`,
  });
  const history = mediansFor(run.cases);
  const assessment = assessRun(run, history);

  assert.deepEqual(
    {
      status: result.status,
      cases: run.cases.map(({ state, durationMs }) => ({
        state,
        timed: Number.isFinite(durationMs),
      })),
      end: run.end,
      verdict: assessment.verdict,
      counts: assessment.counts,
      history: updateHistory(history, assessment),
      leaks: ["SECRET", "passes", "teardown"].filter((raw) => text.includes(raw)),
    },
    {
      status: 1,
      cases: [{ state: "passed", timed: true }],
      end: {
        files: 1,
        executed: 1,
        missing: 0,
        unfinished: 0,
        moduleErrors: 1,
        errors: 0,
        dropped: 0,
        interrupted: false,
      },
      verdict: "incomplete",
      counts: { flagged: 0, within: 1, unmeasured: 0, unknown: 0, ambiguous: 0 },
      history: undefined,
      leaks: [],
    },
  );
});

test("node --test counts a file whose worker exited mid-test as unfinished, though its totals leave it out", (t) => {
  const space = workspace(t);
  const { result, run } = nodeTest(space, {
    "exits.test.cjs": `const { test } = require("node:test");
test("passes", () => {});
test("fails", () => { throw new Error("x"); });
test("exits", async () => { await new Promise((resolve) => setImmediate(resolve)); process.exit(0); });
`,
    "fine.test.cjs": 'require("node:test").test("fine", () => {});\n',
  });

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
  const { result, run } = nodeTest(space, {
    "helper.cjs": `const { describe, test } = require("node:test");
exports.check = (name) => test(name, () => {});
exports.group = (name, body) => describe(name, body);
`,
    "a.test.cjs": `const { describe, test } = require("node:test");
const { check, group } = require("./helper.cjs");
describe("outer", () => { check("via helper"); });
group("helper group", () => { test("inside", () => {}); });
`,
  });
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
        caseDigest("node", file, [
          ["outer", 0, 1],
          ["via helper", 0, 1],
        ]),
        caseDigest("node", file, [
          ["helper group", 0, 1],
          ["inside", 0, 1],
        ]),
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

  const { result, written } = nodeTest(
    space,
    { "c.test.cjs": 'require("node:test").test("passes", () => {});\n' },
    { records: path.join(blocked, "records") },
  );

  assert.deepEqual(
    { status: result.status, stdout: result.stdout, stderr: result.stderr, written },
    { status: 0, stdout: "", stderr: "", written: 0 },
  );
});
