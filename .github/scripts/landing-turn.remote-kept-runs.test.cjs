const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_PRESERVED,
  cli,
  recordRebasedHead,
  runGit,
  sweepRemoteLandings,
  teardownRemoteRun,
  writeRunMeta,
} = require("./remote-landing-cleanup.cjs");
const { WORKTREE_LOCK_FILE } = require("./worktree-lock.cjs");
const { checkoutFixture } = require("./landing-turn.repo.testkit.cjs");

const DEAD_PID = "99999999";
const DAY_MS = 24 * 60 * 60 * 1000;

/** A clone with runs whose wrapper died, all submitted at `first`. */
function runsFixture() {
  const fixture = checkoutFixture();
  const { root, dir, first, git } = fixture;
  const tmpBase = path.join(root, "remote-tmp");
  fs.mkdirSync(tmpBase);
  const nowMs = fs.statSync(tmpBase).mtimeMs;
  const common = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const hasRef = (ref) => git(dir, "for-each-ref", ref) !== "";

  const makeRun = ({ meta = true, tip = first, staged = true, checkout = true, pid } = {}) => {
    const branch = `remote-land-${randomUUID()}`;
    const tmpRef = `refs/tmp/${branch}`;
    const runDir = path.join(tmpBase, `t3-${branch}`);
    const wt = path.join(runDir, branch);
    fs.mkdirSync(runDir);
    fs.writeFileSync(path.join(runDir, "pid"), `${pid ?? DEAD_PID}\n`);
    fs.writeFileSync(path.join(runDir, "out.log"), "output\n");
    if (meta) writeRunMeta({ remoteDir: dir, runDir, branch, tmpRef, tip });
    if (staged) git(dir, "update-ref", tmpRef, first);
    if (checkout) git(dir, "worktree", "add", "-q", "-b", branch, wt, first);
    return { name: branch, branch, tmpRef, runDir, wt };
  };
  const sweep = (days) => {
    const warnings = [];
    const code = sweepRemoteLandings({
      remoteDir: dir,
      tmpDirs: [tmpBase],
      now: () => nowMs + days * DAY_MS,
      sweepOldLogs: true,
      warn: (message) => warnings.push(message),
    });
    return { code, warnings };
  };
  return { ...fixture, tmpBase, nowMs, common, hasRef, makeRun, sweep };
}

// One row for each way a sweep keeps a run of this clone. A new way to keep one needs its row here.
const KEPT_RUNS = {
  "a file its landing did not commit": {
    why: /its checkout has changes or files/,
    make: ({ makeRun }) => {
      const run = makeRun();
      fs.writeFileSync(path.join(run.wt, "notes.txt"), "keep me\n");
      return run;
    },
  },
  "a detached checkout": {
    why: /its checkout is no longer on remote-land-/,
    make: ({ git, makeRun }) => {
      const run = makeRun();
      git(run.wt, "checkout", "-q", "--detach");
      return run;
    },
  },
  "a detached checkout whose run folder is gone": {
    why: /its checkout is no longer on remote-land-/,
    make: ({ git, makeRun }) => {
      const run = makeRun();
      git(run.wt, "checkout", "-q", "--detach");
      fs.rmSync(run.runDir, { recursive: true });
      return run;
    },
  },
  "a detached checkout in the oldest layout": {
    why: /its checkout is not on a remote landing branch/,
    make: ({ git, dir, first, tmpBase }) => {
      const runDir = path.join(tmpBase, "t3-remote-land-aB3_xZ");
      fs.mkdirSync(runDir);
      git(dir, "worktree", "add", "-q", "--detach", path.join(runDir, "worktree"), first);
      // A run that old wrote no pid or logs, so its folder's age decides whether it can still start.
      return { name: path.basename(runDir) };
    },
  },
  "a checkout in the older layout on another branch": {
    why: /its checkout is on another branch/,
    make: ({ git, dir, first, makeRun }) => {
      const run = makeRun({ meta: false, staged: false, checkout: false });
      const wt = path.join(run.runDir, "worktree");
      git(dir, "worktree", "add", "-q", "-b", `other-${run.branch}`, wt, first);
      return run;
    },
  },
  "checkouts in both layouts": {
    why: /it holds checkouts of two layouts/,
    make: ({ makeRun }) => {
      const run = makeRun();
      fs.mkdirSync(path.join(run.runDir, "worktree"));
      return run;
    },
  },
  "a checkout someone locked": {
    why: /its checkout is locked or in use/,
    make: ({ git, dir, makeRun }) => {
      const run = makeRun();
      git(dir, "worktree", "lock", "--reason", "debugging", run.wt);
      return run;
    },
  },
  "a landing that outlived its wrapper": {
    why: /its checkout is locked or in use/,
    make: ({ git, makeRun }) => {
      const run = makeRun();
      const entry = git(run.wt, "rev-parse", "--absolute-git-dir");
      fs.writeFileSync(path.join(entry, WORKTREE_LOCK_FILE), JSON.stringify({ pid: process.pid }));
      return run;
    },
  },
  "a process under the wrapper's pid": {
    why: new RegExp(`process ${process.pid} from its pid file still runs`),
    make: ({ makeRun }) => makeRun({ pid: process.pid }),
  },
  "a standalone repository in place of its checkout": {
    why: /its checkout is not the one this clone registered/,
    make: ({ git, root, makeRun }) => {
      const run = makeRun();
      fs.rmSync(run.wt, { recursive: true });
      git(root, "init", "-q", run.wt);
      return run;
    },
  },
  "a folder in place of its checkout": {
    why: /its checkout is not registered in this clone/,
    make: ({ git, dir, makeRun }) => {
      const run = makeRun();
      git(dir, "worktree", "remove", run.wt);
      fs.mkdirSync(run.wt);
      return run;
    },
  },
  "a registration Git did not finish": {
    why: /Git did not finish registering its checkout/,
    make: ({ common, makeRun }) => {
      const run = makeRun({ checkout: false });
      fs.mkdirSync(path.join(common, "worktrees", run.branch), { recursive: true });
      return run;
    },
  },
  "a registration Git did not finish, with no run folder": {
    why: /Git did not finish registering its checkout/,
    make: ({ common }) => {
      const name = `remote-land-${randomUUID()}`;
      fs.mkdirSync(path.join(common, "worktrees", name), { recursive: true });
      return { name };
    },
  },
  "a branch another worktree checked out": {
    why: /another worktree holds its branch/,
    make: ({ git, dir, root, makeRun }) => {
      const run = makeRun();
      git(dir, "worktree", "remove", run.wt);
      git(dir, "worktree", "add", "-q", path.join(root, `borrowed-${run.branch}`), run.branch);
      return run;
    },
  },
  "a checkout whose branch someone deleted": {
    why: /its branch was deleted or moved away from its checkout/,
    make: ({ git, dir, makeRun }) => {
      const run = makeRun();
      git(dir, "update-ref", "-d", `refs/heads/${run.branch}`);
      return run;
    },
  },
  "a commit its landing did not record": {
    why: /its branch holds [0-9a-f]{40}, a commit the run did not record/,
    make: ({ git, makeRun }) => {
      const run = makeRun();
      git(run.wt, "commit", "--allow-empty", "-qm", "later work");
      return run;
    },
  },
  "a malformed record of its rebase": {
    why: /its rebased-head record is malformed/,
    make: ({ makeRun }) => {
      const run = makeRun();
      fs.writeFileSync(path.join(run.runDir, "rebased"), "HEAD\n");
      return run;
    },
  },
  "a staging ref that moved": {
    why: /its refs do not match the commit it was given/,
    make: ({ git, dir, second, makeRun }) => {
      const run = makeRun();
      git(dir, "update-ref", run.tmpRef, second);
      return run;
    },
  },
  "a record that names another run": {
    why: /its meta\.json does not describe this run/,
    make: ({ dir, first, makeRun }) => {
      const run = makeRun({ meta: false });
      const { runDir } = run;
      const branch = `remote-land-${randomUUID()}`;
      writeRunMeta({ remoteDir: dir, runDir, branch, tmpRef: `refs/tmp/${branch}`, tip: first });
      return run;
    },
  },
  "a branch and no record at all": {
    why: /nothing records the commit it was given/,
    make: ({ git, dir, makeRun }) => {
      const run = makeRun({ meta: false, staged: false, checkout: false });
      git(dir, "update-ref", `refs/heads/${run.branch}`, "refs/remotes/origin/main");
      return run;
    },
  },
  "a branch and a record without its commit": {
    why: /nothing records the commit it was given/,
    make: ({ git, dir, makeRun }) => {
      const run = makeRun({ tip: undefined, meta: false, staged: false, checkout: false });
      const { runDir, branch, tmpRef } = run;
      writeRunMeta({ remoteDir: dir, runDir, branch, tmpRef });
      git(dir, "update-ref", `refs/heads/${branch}`, "refs/remotes/origin/main");
      return run;
    },
  },
  "a file in its folder that no landing writes": {
    why: /its folder holds files no landing writes/,
    make: ({ makeRun }) => {
      const run = makeRun();
      fs.writeFileSync(path.join(run.runDir, "user-notes.txt"), "keep me\n");
      return run;
    },
  },
  ...(typeof process.getuid === "function" && {
    "a folder another account may write": {
      why: /its folder is not one only this account can write/,
      make: ({ makeRun }) => {
        const run = makeRun();
        fs.chmodSync(run.runDir, 0o777);
        return run;
      },
    },
  }),
};

test("AB#9100: a sweep names every run of this clone it keeps past the log window, and why", () => {
  const fixture = runsFixture();
  const { root, git, makeRun, sweep } = fixture;
  try {
    const kept = Object.entries(KEPT_RUNS).map(([label, { why, make }]) => ({
      label,
      why,
      name: make(fixture).name,
    }));

    // Nothing ties these to this clone: another clone's run, and a stop that arrived before its launch.
    const foreignClone = path.join(root, "foreign-clone");
    git(root, "init", "-q", foreignClone);
    const foreign = makeRun({ meta: false, staged: false, checkout: false });
    writeRunMeta({ ...foreign, remoteDir: foreignClone });
    const unclaimed = makeRun({ meta: false, staged: false, checkout: false });

    assert.deepEqual(sweep(0), { code: EXIT_OK, warnings: [] });

    const { code, warnings } = sweep(3);
    assert.equal(code, EXIT_OK, warnings.join("\n"));
    for (const { label, why, name } of kept) {
      const own = warnings.filter((message) => message.includes(name));
      assert.equal(own.length, 1, `${label}: ${own.length} warnings\n${warnings.join("\n")}`);
      assert.match(own[0], why, label);
      // Callers print "landing: could not <message>", so each message reads as that clause.
      assert.match(
        own[0],
        /^clean remote run \S+: .+; kept for over 2 days, inspect it and remove it by hand$/,
      );
    }
    assert.equal(warnings.length, kept.length, warnings.join("\n"));
    for (const { runDir } of [foreign, unclaimed]) assert.equal(fs.existsSync(runDir), true);
    // A warning is all a sweep does about them: the same runs are reported again.
    assert.deepEqual(sweep(30).warnings.sort(), warnings.sort());
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#9100: a run whose own cleanup failed keeps its records, so a later sweep finishes it", () => {
  const { root, dir, first, git, hasRef, makeRun, sweep } = runsFixture();
  try {
    const rebasedRun = () => {
      const run = makeRun();
      git(run.wt, "commit", "--allow-empty", "-qm", "rebased tip");
      recordRebasedHead(run.runDir, git(run.wt, "rev-parse", "HEAD"));
      return run;
    };
    // The wrapper's own `one` cleanup, then the lander's `remove-dir` once it has read the exit code.
    const finish = ({ runDir, branch, tmpRef }, execGit = runGit) => {
      const warnings = [];
      const code = teardownRemoteRun({
        remoteDir: dir,
        runDir,
        branch,
        tmpRef,
        tip: first,
        execGit,
        warn: (message) => warnings.push(message),
      });
      fs.writeFileSync(path.join(runDir, "exit"), "1\n");
      return { code, warnings };
    };

    const clean = rebasedRun();
    assert.deepEqual(finish(clean), { code: EXIT_OK, warnings: [] });
    assert.equal(cli(["remove-dir", "", clean.runDir]), EXIT_OK);
    assert.equal(fs.existsSync(clean.runDir), false);

    const failed = rebasedRun();
    const { code, warnings } = finish(failed, (cwd, args, options) =>
      args[0] === "update-ref"
        ? { ok: false, status: 1, stdout: "", stderr: "cannot lock ref" }
        : runGit(cwd, args, options),
    );
    assert.equal(code, EXIT_FAILED);
    assert.match(warnings.join("\n"), /cannot lock ref/);
    assert.equal(cli(["remove-dir", "", failed.runDir]), EXIT_PRESERVED);
    assert.equal(hasRef(`refs/heads/${failed.branch}`), true);

    assert.deepEqual(sweep(0), { code: EXIT_OK, warnings: [] });
    assert.equal(hasRef(`refs/heads/${failed.branch}`), false);
    assert.equal(hasRef(failed.tmpRef), false);
    // The folder's logs stay for the log window, as after any run nobody read to its end.
    assert.equal(fs.existsSync(failed.runDir), true);
    assert.deepEqual(sweep(3), { code: EXIT_OK, warnings: [] });
    assert.equal(fs.existsSync(failed.runDir), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
