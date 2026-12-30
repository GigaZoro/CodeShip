const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");

const { land } = require("./landing-turn.api.testkit.cjs");
const { readLandings } = require("./landing-turn.records.testkit.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");

const PASSED = { status: "passed", url: null };
const UNANSWERED = { status: "none", url: null, reason: "skipped" };
const REJECTED = { status: "failed", url: null, failures: [] };

/** A check that always passes and lists what it was asked to check, as `<tree> <base>`. */
function listingCheck(git, onCheck = () => {}) {
  const checked = [];
  const check = (turn, base, _budget, directory) => {
    checked.push(`${git(directory, "rev-parse", "HEAD^{tree}")} ${base}`);
    onCheck(turn, checked.length);
    return true;
  };
  return { check, checked };
}

/**
 * One landing whose Windows check answers only once the local check ran, or was reported as not running again: an
 * earlier rejection would stop the local check before it starts. `check` stands for the local check's answer.
 */
function landAfterLocalCheck(options, check, windows) {
  const settled = Promise.withResolvers();
  return land({
    ...options,
    check: (...args) => {
      const passed = check(...args);
      setImmediate(settled.resolve);
      return passed;
    },
    windowsCheck: async () => {
      await settled.promise;
      return windows;
    },
    report: (line) => {
      if (line.includes("does not run again")) settled.resolve();
    },
  });
}

test("AB#9668: a candidate that passed before the wait is not checked again by the next landing", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    commit(lander, "lander.txt");
    const { check, checked } = listingCheck(git);
    const landing = (windows) =>
      landAfterLocalCheck({ cwd: lander, remote: "origin" }, check, windows);

    assert.equal((await landing(REJECTED)).status, "windows-check-failed");
    assert.equal((await landing(PASSED)).status, "landed");

    assert.equal(checked.length, 1);
    assert.equal(git(origin, "rev-parse", "main"), git(lander, "rev-parse", "HEAD"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#9668: a candidate that passed under the turn is not checked again by the next landing", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    const mover = clone("mover");
    commit(lander, "lander.txt");
    commit(mover, "mover.txt");
    const underTurnDone = Promise.withResolvers();
    const { check, checked } = listingCheck(git, (turn, count) => {
      // Main moves during the check before the wait, so the turn has a new candidate to check.
      if (count === 1) git(mover, "push", "-q", "origin", "HEAD:main");
      // After the lander has seen the pass.
      if (turn) setImmediate(underTurnDone.resolve);
    });
    let windowsRuns = 0;
    // Windows rejects only the candidate rebased under the turn, after its local check passed.
    const windowsCheck = async () => {
      windowsRuns += 1;
      if (windowsRuns !== 2) return PASSED;
      await underTurnDone.promise;
      return REJECTED;
    };
    const landing = () =>
      land({ cwd: lander, remote: "origin", check, windowsCheck, report: () => {} });

    assert.equal((await landing()).status, "windows-check-failed");
    assert.equal((await landing()).status, "landed");

    assert.equal(checked.length, 2);
    assert.equal(new Set(checked).size, 2);
    assert.equal(git(origin, "rev-parse", "main"), git(lander, "rev-parse", "HEAD"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#15348: Windows is asked once for the same code against the same main, and again when main moved", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    const mover = clone("mover");
    commit(lander, "lander.txt");
    const windowsBases = [];
    const landing = ({ finalized, onWindows = () => {} }) =>
      land({
        cwd: lander,
        remote: "origin",
        check: () => true,
        windowsCheck: async ({ base }) => {
          windowsBases.push(base);
          onWindows();
          return PASSED;
        },
        finalize: () => finalized,
        report: () => {},
      });
    const firstBase = git(origin, "rev-parse", "main");

    assert.equal((await landing({ finalized: false })).status, "finalize-failed");
    assert.equal((await landing({ finalized: false })).status, "finalize-failed");
    assert.deepEqual(windowsBases, [firstBase]);
    assert.deepEqual(readLandings(lander, git).at(-1).reusedChecks, ["windows", "preWait"]);

    commit(lander, "changed.txt");
    assert.equal((await landing({ finalized: false })).status, "finalize-failed");
    assert.deepEqual(windowsBases, [firstBase, firstBase]);
    const tree = git(lander, "rev-parse", "HEAD^{tree}");
    git(mover, "commit", "--allow-empty", "-qm", "move main");
    git(mover, "push", "-q", "origin", "HEAD:main");
    git(lander, "pull", "-q", "--rebase", "origin", "main");
    assert.equal((await landing({ finalized: true })).status, "landed");
    assert.equal(git(lander, "rev-parse", "HEAD^{tree}"), tree);
    assert.deepEqual(windowsBases, [firstBase, firstBase, git(mover, "rev-parse", "HEAD")]);
    assert.equal(readLandings(lander, git).at(-1).reusedChecks, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#15348: a Windows answer that is no pass is asked for again", async () => {
  const { root, clone, commit } = setup();
  try {
    const lander = clone("lander");
    commit(lander, "lander.txt");
    let windowsRuns = 0;
    const answers = [UNANSWERED, REJECTED, PASSED];
    const landing = (finalized) =>
      land({
        cwd: lander,
        remote: "origin",
        check: () => true,
        windowsCheck: async () => answers[windowsRuns++],
        finalize: () => finalized,
        report: () => {},
      });
    assert.equal((await landing(false)).status, "finalize-failed");
    assert.equal((await landing(true)).status, "windows-check-failed");
    assert.equal((await landing(true)).status, "landed");
    assert.equal(windowsRuns, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#9668: a changed candidate and a failed check are checked again", async () => {
  const { root, clone, commit } = setup();
  try {
    const lander = clone("lander");
    commit(lander, "lander.txt");
    let runs = 0;
    const landing = (passes, windows) =>
      landAfterLocalCheck(
        { cwd: lander, remote: "origin" },
        () => {
          runs += 1;
          return passes;
        },
        windows,
      );

    assert.equal((await landing(false, UNANSWERED)).status, "check-failed");
    assert.equal((await landing(true, REJECTED)).status, "windows-check-failed");
    commit(lander, "fix.txt");
    assert.equal((await landing(true, REJECTED)).status, "windows-check-failed");

    assert.equal(runs, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
