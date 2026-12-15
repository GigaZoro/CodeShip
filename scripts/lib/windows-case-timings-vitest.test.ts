// @effect-diagnostics nodeBuiltinImport:off - Runs a real Vitest process on a fixture folder.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  CASE_TIMINGS_ENV,
  EXACT_ORIGIN,
  assessTimings,
  emptyHistory,
  jobTimings,
  readCaseRun,
  repoPath,
  runProblems,
  runScope,
  updateHistory,
  type CaseHistory,
  type CaseRun,
} from "./windows-case-timings.ts";

const root = NodePath.resolve(NodeURL.fileURLToPath(import.meta.url), "../../..");
const reporterModule = NodeURL.pathToFileURL(
  NodePath.join(root, "scripts/lib/windows-case-timings-vitest.ts"),
).href;
const vitestNodeModule = NodeURL.pathToFileURL(
  NodePath.join(root, "node_modules/vite-plus/dist/test/node.js"),
).href;
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true, force: true });
});

function fixtureFolder(files: Record<string, string>, config = "") {
  const directory = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "case-timings-vitest-")),
  );
  folders.push(directory);
  const records = NodePath.join(directory, "records");
  // vp runs only inside a package.
  NodeFS.writeFileSync(
    NodePath.join(directory, "package.json"),
    JSON.stringify({ name: "fixture", private: true, type: "module" }),
  );
  NodeFS.writeFileSync(
    NodePath.join(directory, "vite.config.mjs"),
    `import { caseTimingReporters } from ${JSON.stringify(reporterModule)};
export default { test: { globals: true, retry: 1, include: ["*.test.js"], ${config}...caseTimingReporters() } };`,
  );
  for (const [name, text] of Object.entries(files)) {
    NodeFS.writeFileSync(NodePath.join(directory, name), text);
  }
  return (enabled = true, args: ReadonlyArray<string> = []) => {
    NodeFS.rmSync(records, { recursive: true, force: true });
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: "", CI: "", GITHUB_ACTIONS: "" };
    delete env[CASE_TIMINGS_ENV];
    if (enabled) env[CASE_TIMINGS_ENV] = records;
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(root, "node_modules/vite-plus/dist/bin.js"), "test", "run", ...args],
      { cwd: directory, env, encoding: "utf8", timeout: 120_000 },
    );
    const names = NodeFS.existsSync(records) ? NodeFS.readdirSync(records) : [];
    return {
      folder: directory,
      status: result.status,
      output: result.stdout + result.stderr,
      names,
      text: names.map((name) => NodeFS.readFileSync(NodePath.join(records, name), "utf8")).join(""),
    };
  };
}

// A fixed start before any real run, as a job's start precedes its tests.
const JOB_START = Date.UTC(2020, 0, 1);
const mediansFor = (run: CaseRun): CaseHistory => ({
  runs: 3,
  cases: new Map(run.cases.map(({ id }) => [id, { durations: [0, 0, 0], seen: 3 }])),
});
const assessWeb = (run: CaseRun, history: CaseHistory) =>
  assessTimings([jobTimings("Web", [run.scope], JOB_START, EXACT_ORIGIN, [run])], ["Web"], history);

const fixture = {
  "a.test.js": `
let attempts = 0;
test("flaky first attempt", () => {
  attempts++;
  if (attempts === 1) throw new Error("FIRST ATTEMPT SECRET");
});
test("same name", () => {});
test("same name", () => {});
test.skip("skipped case", () => {});
test("fails", () => { throw new Error("FAILURE SECRET"); });
test("environment is cleared", () => {
  if (process.env.${CASE_TIMINGS_ENV} !== undefined) throw new Error("records leaked into tests");
});
`,
  "b.test.js": `throw new Error("LOAD SECRET");`,
};

describe("the Vitest case timing reporter", () => {
  it("records each executed case's first attempt without names, paths or errors", () => {
    const { folder, status, output, names, text } = fixtureFolder(fixture)();
    const run = readCaseRun(text);

    expect({
      status,
      defaultReport: output.includes("FAILURE SECRET"),
      files: names.length,
      runner: run.runner,
      ranFrom: run.scope === runScope("vitest", repoPath(folder)),
      cases: run.cases.map(({ state, retried, clock, shared }) => ({
        state,
        retried,
        clock,
        shared,
      })),
      distinct: new Set(run.cases.map(({ id }) => id)).size,
      end: run.end,
      problems: runProblems(run),
      leaks: ["SECRET", "same name", "a.test.js", "skipped"].filter((raw) => text.includes(raw)),
    }).toEqual({
      status: 1,
      defaultReport: true,
      files: 1,
      runner: "vitest",
      ranFrom: true,
      cases: [
        { state: "failed", retried: true, clock: "exact", shared: false },
        { state: "passed", retried: false, clock: "exact", shared: true },
        { state: "passed", retried: false, clock: "exact", shared: true },
        { state: "failed", retried: true, clock: "exact", shared: false },
        { state: "passed", retried: false, clock: "exact", shared: false },
      ],
      distinct: 4,
      end: {
        files: 2,
        executed: 5,
        missing: 0,
        unfinished: 0,
        moduleErrors: 1,
        errors: 0,
        dropped: 0,
        interrupted: false,
      },
      problems: ["1 test files reported errors outside their tests"],
      leaks: [],
    });
  });

  it("counts a suite whose hook failed against the run, though Vitest skips its cases", () => {
    const { text } = fixtureFolder({
      "c.test.js": `
describe("setup fails", () => {
  beforeAll(() => { throw new Error("HOOK SECRET"); });
  test("never runs", () => {});
});
`,
      "d.test.js": `describe("plain", () => { test("fails in a suite", () => { throw new Error("x"); }); });`,
    })();
    const run = readCaseRun(text);

    expect({ end: run.end, problems: runProblems(run) }).toEqual({
      end: {
        files: 2,
        executed: 1,
        missing: 0,
        unfinished: 0,
        moduleErrors: 1,
        errors: 0,
        dropped: 0,
        interrupted: false,
      },
      problems: ["1 test files reported errors outside their tests"],
    });
  });

  it("times a first attempt as Vitest ran it, hooks included, but an expected failure's pass not at all", () => {
    const { status, text } = fixtureFolder({
      "hooks.test.js": `
const attempts = new Map();
const attempt = (name) => {
  attempts.set(name, (attempts.get(name) ?? 0) + 1);
  return attempts.get(name);
};
describe("lifecycle", () => {
  beforeEach((context) => {
    const name = context.task.name;
    const count = attempt(name);
    if (name === "setup fails" || name.endsWith("expected failure whose setup fails")) {
      throw new Error("HOOK SECRET");
    }
    if (name === "body fails, then its retry's setup" && count === 2) throw new Error("HOOK SECRET");
    if (name === "cleanup fails") return () => { throw new Error("HOOK SECRET"); };
  });
  aroundEach(async (runTest, context) => {
    if (context.task.name === "around fails") throw new Error("HOOK SECRET");
    await runTest();
  });
  test("setup fails", () => {});
  test("body fails, then its retry's setup", () => {
    if (attempts.get("body fails, then its retry's setup") === 1) throw new Error("BODY SECRET");
  });
  test("cleanup fails", () => {});
  test("around fails", () => {});
  test.fails("expected failure whose setup fails", () => { throw new Error("BODY SECRET"); });
  // Vitest's runtime reads the option as truthy, a label included.
  test("labelled expected failure whose setup fails", { fails: "known issue" }, () => {
    throw new Error("BODY SECRET");
  });
  test("passes", () => {});
});
`,
    })();
    const run = readCaseRun(text);
    // With a median for every case, only how its first attempts ended can keep the run from qualifying.
    const history = mediansFor(run);
    const assessment = assessWeb(run, history);

    expect({
      status,
      cases: run.cases.map(({ state, retried, durationMs }) => ({
        state,
        retried,
        timed: Number.isFinite(durationMs),
      })),
      problems: runProblems(run),
      verdict: assessment.verdict,
      reasons: assessment.reasons,
      counts: assessment.counts,
      history: updateHistory(history, assessment),
      leaks: ["SECRET", "setup", "passes", "lifecycle"].filter((raw) => text.includes(raw)),
    }).toEqual({
      status: 1,
      cases: [
        { state: "failed", retried: true, timed: true },
        // Its retry's failed setup leaves the first attempt's own time.
        { state: "failed", retried: true, timed: true },
        { state: "failed", retried: true, timed: true },
        { state: "failed", retried: true, timed: true },
        // A throwing hook passes an expected failure as its body does, so its time is unknown.
        { state: "passed", retried: false, timed: false },
        { state: "passed", retried: false, timed: false },
        { state: "passed", retried: false, timed: true },
      ],
      problems: [],
      verdict: "incomplete",
      reasons: [
        "4 first attempts failed within their median",
        "2 first attempts without a valid start or duration",
      ],
      counts: { flagged: 0, within: 5, unmeasured: 0, unknown: 2, ambiguous: 0 },
      history: undefined,
      leaks: [],
    });
  });

  it("counts a run that found no test files against the run, whether Vitest passes it or not", () => {
    const run = fixtureFolder({ "notes.txt": "no tests here" });
    // Web and Desktop pass --passWithNoTests, so an empty discovery there exits 0.
    const outcomes = [run(), run(true, ["--passWithNoTests"])].map(({ status, text }) => {
      const parsed = readCaseRun(text);
      return { status, files: parsed.end?.files, problems: runProblems(parsed) };
    });

    expect(outcomes).toEqual([
      { status: 1, files: 0, problems: ["found no test files"] },
      { status: 0, files: 0, problems: ["found no test files"] },
    ]);
  });

  it("counts a test file the run found but never reported as unfinished, though Vitest passes the run", () => {
    // Stands in for a pool that loses a file: the run started with it, and it never reports.
    const { status, text } = fixtureFolder(
      {
        "kept.test.js": 'test("kept", () => {});',
        "dropped.test.js": 'test("dropped", () => {});',
        "sequencer.mjs": `import { BaseSequencer } from ${JSON.stringify(vitestNodeModule)};
export default class extends BaseSequencer {
  async sort(files) {
    return super.sort(files.filter((file) => !file.moduleId.endsWith("dropped.test.js")));
  }
}
`,
      },
      'sequence: { sequencer: (await import("./sequencer.mjs")).default }, ',
    )();
    const run = readCaseRun(text);

    expect({ status, end: run.end, problems: runProblems(run) }).toEqual({
      status: 0,
      end: {
        files: 2,
        executed: 1,
        missing: 0,
        unfinished: 1,
        moduleErrors: 0,
        errors: 0,
        dropped: 0,
        interrupted: false,
      },
      problems: ["1 cases or test files did not finish"],
    });
  });

  it("counts a case whose retry skipped itself after its first attempt ran as executed", () => {
    const { status, text } = fixtureFolder({
      "e.test.js": `
let attempts = 0;
test("skips its retry", (context) => {
  attempts++;
  if (attempts === 1) throw new Error("x");
  context.skip();
});
`,
    })();
    const run = readCaseRun(text);

    expect({
      status,
      cases: run.cases.map(({ state, retried }) => ({ state, retried })),
      end: run.end,
      problems: runProblems(run),
    }).toEqual({
      status: 0,
      cases: [{ state: "failed", retried: true }],
      end: {
        files: 1,
        executed: 1,
        missing: 0,
        unfinished: 0,
        moduleErrors: 0,
        errors: 0,
        dropped: 0,
        interrupted: false,
      },
      problems: [],
    });
  });

  it("gives a case the same identity in every run and leaves timings off without the variable", () => {
    const run = fixtureFolder({ "a.test.js": fixture["a.test.js"] });
    const ids = () => readCaseRun(run().text).cases.map(({ id }) => id);
    const first = ids();
    const second = ids();
    const off = run(false);

    expect({ same: second, records: off.names, status: off.status }).toEqual({
      same: first,
      records: [],
      status: 1,
    });
  });

  it("keeps apart cases whose suites differ though their full names match, whichever a run registers", () => {
    const suites = {
      nested: 'describe("X > Y", () => { test("Z", () => {}); });',
      flat: 'describe("X", () => { test("Y > Z", () => {}); });',
    };
    const run = fixtureFolder({ "names.test.js": suites.nested });
    const nested = run();
    // As a platform or a flag can register one suite or the other in the same file.
    NodeFS.writeFileSync(NodePath.join(nested.folder, "names.test.js"), suites.flat);
    const flat = run();
    const [first, second] = [readCaseRun(nested.text), readCaseRun(flat.text)];
    const assessment = assessWeb(second, mediansFor(first));

    expect({
      cases: [first.cases.length, second.cases.length],
      counts: assessment.counts,
    }).toEqual({
      cases: [1, 1],
      counts: { flagged: 0, within: 0, unmeasured: 1, unknown: 0, ambiguous: 0 },
    });
  });

  it("leaves a case unmeasured while a case or suite beside it or around it shares its name, whichever of them a run registers or skips", () => {
    const base = `test("sync", () => {});
describe("group", () => { test("inner", () => {}); });
test("unique", () => {});
`;
    const run = fixtureFolder({ "names.test.js": base });
    const first = run();
    const single = readCaseRun(first.text);
    // A platform or a flag can register or skip a case with the name of another before it.
    const runWith = (extra: string) => {
      NodeFS.writeFileSync(NodePath.join(first.folder, "names.test.js"), extra + base);
      return run().text;
    };
    const doubledText = runWith(
      'test("sync", () => {});\ndescribe("group", () => { test("inner", () => {}); });\n',
    );
    const doubled = readCaseRun(doubledText);
    const skipped = readCaseRun(
      runWith(
        'test.skip("sync", () => {});\ndescribe.skip("group", () => { test("inner", () => {}); });\n',
      ),
    );
    const history = mediansFor(single);
    const ids = (each: CaseRun) => [...new Set(each.cases.map(({ id }) => id))].toSorted();
    const outcome = (each: CaseRun) => {
      const assessment = assessWeb(each, history);
      return {
        cases: each.cases.length,
        counts: assessment.counts,
        verdict: assessment.verdict,
        extends: updateHistory(history, assessment) !== undefined,
      };
    };

    expect({
      single: outcome(single),
      doubled: outcome(doubled),
      skipped: outcome(skipped),
      sameIdentities: [ids(doubled), ids(skipped)],
      leaks: ["sync", "group", "inner"].filter((raw) => doubledText.includes(raw)),
    }).toEqual({
      single: {
        cases: 3,
        counts: { flagged: 0, within: 3, unmeasured: 0, unknown: 0, ambiguous: 0 },
        verdict: "clean",
        extends: true,
      },
      doubled: {
        cases: 5,
        counts: { flagged: 0, within: 1, unmeasured: 0, unknown: 0, ambiguous: 4 },
        verdict: "incomplete",
        extends: false,
      },
      skipped: {
        cases: 3,
        counts: { flagged: 0, within: 1, unmeasured: 0, unknown: 0, ambiguous: 2 },
        verdict: "incomplete",
        extends: false,
      },
      sameIdentities: [ids(single), ids(single)],
      leaks: [],
    });
  });

  it("leaves a job whose cases were all skipped unmeasured, so it neither qualifies the run nor extends the history", () => {
    const { status, text } = fixtureFolder({
      "skipped.test.js": 'test.skip("skipped", () => {});',
    })();
    const run = readCaseRun(text);
    const history = emptyHistory();
    const assessment = assessWeb(run, history);

    expect({
      status,
      problems: runProblems(run),
      verdict: assessment.verdict,
      reasons: assessment.reasons,
      history: updateHistory(history, assessment),
    }).toEqual({
      status: 0,
      problems: [],
      verdict: "incomplete",
      reasons: ["Web: no first attempts recorded"],
      history: undefined,
    });
  });
});
