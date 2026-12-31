const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { setup } = require("./landing-turn.repo.testkit.cjs");
const { WindowsRunUnwanted } = require("./windows-check.cjs");
const { main, stoppedBy } = require("./windows-tests.cjs");

/** A checkout whose main holds `before`, with a topic commit that writes `after` (null deletes a file). */
function topic(t, { before = {}, after = {} }) {
  const { root, origin, git, clone } = setup();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = clone("lander");
  const save = (files) => {
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(cwd, file);
      if (content === null) fs.rmSync(target);
      else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      }
    }
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "--allow-empty", "-m", "change");
    return git(cwd, "rev-parse", "HEAD");
  };
  const base = save(before);
  git(cwd, "push", "-q", "origin", "HEAD:main");
  git(cwd, "fetch", "-q", "origin");
  const commit = save(after);
  const checks = [];
  const passed = { status: "passed", url: "https://example.invalid/run" };
  const run = async (args, result = passed, { signal, onCheck = () => {} } = {}) => {
    const lines = [];
    const code = await main(args, {
      cwd,
      log: (line) => lines.push(JSON.parse(line)),
      signal,
      windowsCheck: async ({ ref, signal: given, ...check }) => {
        checks.push({ ...check, pushed: git(origin, "rev-parse", ref) });
        onCheck(given);
        return result;
      },
    });
    return {
      code,
      line: lines[0],
      refs: git(origin, "for-each-ref", "refs/heads/landing-win-check"),
    };
  };
  return { cwd, git, base, commit, checks, run };
}

test("runs the test files a commit edits, on that commit, and drops its temporary ref", async (t) => {
  const { base, commit, checks, run } = topic(t, {
    before: {
      "src/kept.test.ts": "1",
      "src/edited.test.ts": "1",
      "src/deleted.test.ts": "1",
      "src/old-name.test.ts": "the same content under both names",
      "src/code.ts": "1",
    },
    after: {
      "src/edited.test.ts": "2",
      "src/deleted.test.ts": null,
      "src/old-name.test.ts": null,
      "src/new-name.test.ts": "the same content under both names",
      "src/code.ts": "2",
      ".github/scripts/added.test.cjs": "1",
      ".repos/vendor/added.test.ts": "1",
    },
  });
  const tests = [".github/scripts/added.test.cjs", "src/edited.test.ts", "src/new-name.test.ts"];
  assert.deepEqual(await run([commit.slice(0, 12)]), {
    code: 0,
    line: { commit, tests, status: "passed", url: "https://example.invalid/run" },
    refs: "",
  });
  assert.deepEqual(checks, [
    { commit, base, tests: tests.map((file) => ":edited:" + file), pushed: commit },
  ]);
});

test("adds each test file named with --file once, also when the commit edits none", async (t) => {
  const { commit, checks, run } = topic(t, {
    before: { "src/a.test.ts": "1", "src/b.test.ts": "1" },
    after: { "src/a.test.ts": "2" },
  });
  await run([commit, "--file", "src/b.test.ts", "--file", "src/a.test.ts"]);
  await run([`${commit}~1`, "--file", "src/b.test.ts"]);
  assert.deepEqual(
    checks.map(({ tests }) => tests),
    [["src/a.test.ts", "src/b.test.ts"], ["src/b.test.ts"]],
  );
});

test("a commit that edits no test file has nothing to run and passes", async (t) => {
  const { commit, checks, run } = topic(t, { after: { "src/code.ts": "1" } });
  const { code, line } = await run([commit]);
  assert.deepEqual([code, line.status, line.tests, checks], [0, "none", [], []]);
});

test("refuses a commit main already holds, whose own edits it cannot see", async (t) => {
  const { base, checks, run } = topic(t, { before: { "src/landed.test.ts": "1" } });
  const { code, line } = await run([base]);
  assert.deepEqual([code, line.status, line.tests, checks], [3, "unreadable", [], []]);
  assert.match(line.reason, /already on origin\/main.*--file/s);
  // GitHub starts one run for a push, on its last commit, so this command finds nothing for the others.
  assert.match(line.reason, /last commit of the push.*node \.github\/scripts\/windows-check\.cjs/s);
});

test("reads main from the remote, also when a local branch has the name origin/main", async (t) => {
  const { cwd, git, commit, checks, run } = topic(t, { after: { "src/a.test.ts": "1" } });
  git(cwd, "branch", "origin/main", commit);
  const { code } = await run([commit]);
  assert.deepEqual([code, checks.map(({ tests }) => tests)], [0, [[":edited:src/a.test.ts"]]]);
});

test("a run that did not pass exits 3 with its failures", async (t) => {
  const { commit, run } = topic(t, { after: { "src/a.test.ts": "1" } });
  const failed = {
    status: "failed",
    url: "https://example.invalid/run",
    failures: ["src/a.test.ts:1 boom"],
  };
  const { code, line } = await run([commit], failed);
  assert.deepEqual([code, line], [3, { commit, tests: ["src/a.test.ts"], ...failed }]);
});

test("a check that ran none of the commit's test files exits 3", async (t) => {
  const { commit, run } = topic(t, { after: { "src/a.test.ts": "1" } });
  const none = { status: "none", url: null, reason: "GitHub skips the Windows check." };
  const { code, line } = await run([commit], none);
  assert.deepEqual([code, line], [3, { commit, tests: ["src/a.test.ts"], ...none }]);
});

test("a stopped command asks for its run to be cancelled and drops its temporary ref", async (t) => {
  const { commit, run } = topic(t, { after: { "src/a.test.ts": "1" } });
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    const target = new EventEmitter();
    const reasons = [];
    const { code, refs } = await run(
      [commit],
      { status: "aborted", url: null, reason: "Windows check aborted." },
      {
        signal: stoppedBy(target),
        onCheck: (signal) => {
          target.emit(name);
          reasons.push(signal.reason);
        },
      },
    );
    assert.ok(reasons[0] instanceof WindowsRunUnwanted, name);
    assert.deepEqual([code, refs], [3, ""], name);
  }
});

test("refuses a --file that is no test file of the commit before it asks GitHub", async (t) => {
  const { commit, checks, run } = topic(t, { after: { "src/code.ts": "1", "src/a.test.ts": "1" } });
  for (const file of ["src/missing.test.ts", "src/code.ts", "src"]) {
    const { code, line } = await run([commit, "--file", file]);
    assert.deepEqual([code, line.status], [3, "unreadable"], file);
    assert.match(line.reason, new RegExp(`: ${file.replaceAll(".", "\\.")}\\.`));
  }
  assert.deepEqual(checks, []);
});

test("asks for a rebase when the commit's workflow cannot run named tests", async (t) => {
  const { commit, checks, run } = topic(t, {
    after: {
      ".github/workflows/windows-check-fork.yml": "on:\n  workflow_dispatch:\n",
      "src/a.test.ts": "1",
    },
  });
  const { code, line } = await run([commit]);
  assert.deepEqual([code, line.status, checks], [3, "unreadable", []]);
  assert.match(line.reason, /rebase it onto origin\/main/);
});
