const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const {
  STAGING_REF_PREFIX,
  TURN_MAX_MS,
  overlappingWorktrees,
  testing: {
    buildRemoteAttachCommand,
    buildRemoteLandCommand,
    buildRemoteStopCommand,
    sweepCheckouts,
  },
} = require("./landing-turn.cjs");
const { checkoutFixture, setup } = require("./landing-turn.repo.testkit.cjs");
const { runShell } = require("./landing-turn.signals.testkit.cjs");
const { POSIX_ONLY } = require("./landing-turn.env.testkit.cjs");

const DEAD_PID = "99999999";

function setMtime(target, ms) {
  const sec = ms / 1000;
  fs.utimesSync(target, sec, sec);
}

test("AB#9100: overlappingWorktrees ignores remote-land worktrees while reporting real local worktrees", () => {
  const { root, git, clone, commit } = setup();
  try {
    const repo = clone("repo");
    const base = git(repo, "rev-parse", "HEAD");
    git(repo, "switch", "-q", "-c", "cs/current");
    commit(repo, "shared.txt");

    const realWt = path.join(root, "real-feature");
    git(repo, "worktree", "add", "-q", "-b", "cs/other-feature", realWt, base);
    commit(realWt, "shared.txt");

    const remoteRunDir = path.join(root, "t3-remote-land-abc123");
    const remoteWt = path.join(remoteRunDir, "worktree");
    fs.mkdirSync(remoteRunDir, { recursive: true });
    git(repo, "worktree", "add", "-q", "-b", "remote-land-abc123", remoteWt, base);
    commit(remoteWt, "shared.txt");

    const legacyRunDir = path.join(root, "t3-remote-land-aB3_xZ");
    const legacyWt = path.join(legacyRunDir, "worktree");
    fs.mkdirSync(legacyRunDir, { recursive: true });
    git(repo, "worktree", "add", "-q", "-b", "remote-land-legacy99", legacyWt, base);
    commit(legacyWt, "shared.txt");

    const overlaps = overlappingWorktrees({ cwd: repo, base });
    assert.deepEqual(
      overlaps.map((entry) => entry.branch),
      ["cs/other-feature"],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#9100: sweepCheckouts cleans dead/pre-AB#8993/dangling remote-land worktrees and orphan refs while preserving live, user-locked, foreign, and unrelated entries", async () => {
  const { root, dir, first, git, listed, poolFolder } = checkoutFixture();
  try {
    const tmpBase = path.join(root, "remote-tmp");
    fs.mkdirSync(tmpBase, { recursive: true });
    const common = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;

    // 1. Dead post-AB#8993 remote-land run with an interrupted "initializing" lock: worktree, registration, branch and
    //    tmp ref go right away; out.log/err.log stay until the keep window expires.
    const deadDir = path.join(tmpBase, "t3-remote-land-dead1");
    const deadWt = path.join(deadDir, "worktree");
    fs.mkdirSync(deadDir, { recursive: true });
    fs.writeFileSync(path.join(deadDir, "pid"), `${DEAD_PID}\n`);
    fs.writeFileSync(path.join(deadDir, "remote-dir"), `${dir}\n`);
    fs.writeFileSync(path.join(deadDir, "out.log"), "some output\n");
    fs.writeFileSync(path.join(deadDir, "err.log"), "some err\n");
    git(dir, "update-ref", "refs/tmp/remote-land-dead1", first);
    git(dir, "worktree", "add", "-q", "-B", "remote-land-dead1", deadWt, first);
    git(dir, "worktree", "lock", "--reason", "initializing", deadWt);
    const nowMs = fs.statSync(deadDir).mtimeMs;

    // 2. Pre-AB#8993 remote-land run (mktemp suffix, no pid/out.log/exit, different branch UUID, older than TURN_MAX_MS).
    const legacyDir = path.join(tmpBase, "t3-remote-land-aB3_xZ");
    const legacyWt = path.join(legacyDir, "worktree");
    fs.mkdirSync(legacyDir, { recursive: true });
    git(dir, "update-ref", "refs/tmp/remote-land-legacyuuid", first);
    git(dir, "worktree", "add", "-q", "-B", "remote-land-legacyuuid", legacyWt, first);
    const oldEnough = nowMs - TURN_MAX_MS - hourMs;
    setMtime(path.join(legacyWt, ".git"), oldEnough);
    setMtime(legacyDir, oldEnough);

    // 3. Dangling remote-land registration whose tmp folder already vanished (e.g. cleared /tmp or old find -exec rm).
    const goneDir = path.join(tmpBase, "t3-remote-land-gone1");
    const goneWt = path.join(goneDir, "worktree");
    fs.mkdirSync(goneDir, { recursive: true });
    git(dir, "update-ref", "refs/tmp/remote-land-gone1", first);
    git(dir, "worktree", "add", "-q", "-B", "remote-land-gone1", goneWt, first);
    fs.rmSync(goneDir, { recursive: true, force: true });

    // 4. Orphan refs with no worktree: old one goes, fresh loose ref (< 5 min) stays to protect in-flight fetch.
    git(dir, "update-ref", "refs/heads/remote-land-orphanold", first);
    git(dir, "update-ref", "refs/tmp/remote-land-orphanold", first);
    for (const rel of ["refs/heads/remote-land-orphanold", "refs/tmp/remote-land-orphanold"]) {
      setMtime(path.join(common, rel), nowMs - 10 * 60 * 1000);
    }
    git(dir, "update-ref", "refs/tmp/remote-land-freshfetch", first);

    // 5. Live remote-land run: alive pid -> everything stays.
    const liveDir = path.join(tmpBase, "t3-remote-land-live1");
    const liveWt = path.join(liveDir, "worktree");
    fs.mkdirSync(liveDir, { recursive: true });
    fs.writeFileSync(path.join(liveDir, "pid"), `${process.pid}\n`);
    fs.writeFileSync(path.join(liveDir, "remote-dir"), `${dir}\n`);
    fs.writeFileSync(path.join(liveDir, "out.log"), "running\n");
    git(dir, "update-ref", "refs/tmp/remote-land-live1", first);
    git(dir, "worktree", "add", "-q", "-B", "remote-land-live1", liveWt, first);

    // 6. User-locked remote-land worktrees (with reason and with empty reason): preserved even when pid is dead.
    const lockedReasonDir = path.join(tmpBase, "t3-remote-land-lockreason");
    const lockedReasonWt = path.join(lockedReasonDir, "worktree");
    fs.mkdirSync(lockedReasonDir, { recursive: true });
    fs.writeFileSync(path.join(lockedReasonDir, "pid"), `${DEAD_PID}\n`);
    fs.writeFileSync(path.join(lockedReasonDir, "remote-dir"), `${dir}\n`);
    git(dir, "worktree", "add", "-q", "-B", "remote-land-lockreason", lockedReasonWt, first);
    git(dir, "worktree", "lock", "--reason", "debugging", lockedReasonWt);

    const lockedEmptyDir = path.join(tmpBase, "t3-remote-land-lockempty");
    const lockedEmptyWt = path.join(lockedEmptyDir, "worktree");
    fs.mkdirSync(lockedEmptyDir, { recursive: true });
    fs.writeFileSync(path.join(lockedEmptyDir, "pid"), `${DEAD_PID}\n`);
    fs.writeFileSync(path.join(lockedEmptyDir, "remote-dir"), `${dir}\n`);
    git(dir, "worktree", "add", "-q", "-B", "remote-land-lockempty", lockedEmptyWt, first);
    git(dir, "worktree", "lock", lockedEmptyWt);

    // 7. Unrelated missing worktree registration: must NOT be pruned.
    const unrelated = path.join(root, "unrelated-missing");
    git(dir, "worktree", "add", "-q", "--detach", unrelated, first);
    fs.rmSync(unrelated, { recursive: true, force: true });

    // 8. Foreign-clone run dir in the same tmpBase: must NEVER be touched by this clone's sweep.
    const foreignClone = path.join(root, "foreign-clone");
    git(root, "init", "-q", "-b", "main", foreignClone);
    const foreignDir = path.join(tmpBase, "t3-remote-land-foreign1");
    fs.mkdirSync(foreignDir, { recursive: true });
    fs.writeFileSync(path.join(foreignDir, "remote-dir"), `${foreignClone}\n`);
    fs.writeFileSync(path.join(foreignDir, "exit"), "0\n");
    setMtime(path.join(foreignDir, "exit"), nowMs - 10 * dayMs);
    setMtime(foreignDir, nowMs - 10 * dayMs);

    // 9. Relative gitdir remote-land worktree (Git 2.48+ when supported).
    const relDir = path.join(tmpBase, "t3-remote-land-rel1");
    const relWt = path.join(relDir, "worktree");
    fs.mkdirSync(relDir, { recursive: true });
    fs.writeFileSync(path.join(relDir, "pid"), `${DEAD_PID}\n`);
    fs.writeFileSync(path.join(relDir, "remote-dir"), `${dir}\n`);
    git(
      dir,
      "-c",
      "worktree.useRelativePaths=true",
      "worktree",
      "add",
      "-q",
      "-B",
      "remote-land-rel1",
      relWt,
      first,
    );

    const folder = poolFolder();
    fs.mkdirSync(folder, { recursive: true });

    await sweepCheckouts(dir, folder, () => nowMs, 1, { tmpDirs: [tmpBase] });

    const listedAfter = listed();
    const branches = git(dir, "branch", "--list", "remote-land-*")
      .split("\n")
      .map((line) => line.replace(/^[+* ]+/, "").trim())
      .filter(Boolean)
      .sort();
    const tmpRefs = git(dir, "for-each-ref", "--format=%(refname)", "refs/tmp/remote-land-*")
      .split("\n")
      .filter(Boolean)
      .sort();

    // Dead, pre-AB#8993, dangling, and relative-gitdir remote-land worktrees were cleaned up.
    assert.equal(fs.existsSync(deadWt), false);
    assert.equal(listedAfter.includes(path.resolve(deadWt)), false);
    assert.equal(
      fs.existsSync(path.join(deadDir, "out.log")),
      true,
      "dead run logs stay until keep window expires",
    );
    assert.equal(fs.existsSync(legacyDir), false, "logless pre-AB#8993 run folder is removed");
    assert.equal(listedAfter.includes(path.resolve(legacyWt)), false);
    assert.equal(listedAfter.includes(path.resolve(goneWt)), false);
    assert.equal(fs.existsSync(relWt), false);
    assert.equal(listedAfter.includes(path.resolve(relWt)), false);

    // Live, user-locked, unrelated, and foreign-clone entries were preserved.
    assert.equal(listedAfter.includes(path.resolve(liveWt)), true);
    assert.equal(listedAfter.includes(path.resolve(lockedReasonWt)), true);
    assert.equal(listedAfter.includes(path.resolve(lockedEmptyWt)), true);
    assert.equal(
      listedAfter.includes(path.resolve(unrelated)),
      true,
      "unrelated stale registration must not be pruned",
    );
    assert.equal(fs.existsSync(foreignDir), true, "foreign clone run dir must not be touched");

    assert.deepEqual(branches, [
      "remote-land-live1",
      "remote-land-lockempty",
      "remote-land-lockreason",
    ]);
    assert.deepEqual(tmpRefs, ["refs/tmp/remote-land-freshfetch", "refs/tmp/remote-land-live1"]);

    // Once the keep window passes, the dead run's log folder is removed too, while foreign clone still stays.
    await sweepCheckouts(dir, folder, () => nowMs + 3 * dayMs, 1, { tmpDirs: [tmpBase] });
    assert.equal(fs.existsSync(deadDir), false);
    assert.equal(fs.existsSync(foreignDir), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "AB#9100: POSIX remote run cleanup, detached sweep, and dead-run stop clean only their own registrations without pruning unrelated worktrees",
  POSIX_ONLY,
  async () => {
    const { root, git, clone } = setup();
    try {
      const seed = clone("seed-stub");
      const stubDir = path.join(seed, ".github", "scripts");
      fs.mkdirSync(stubDir, { recursive: true });
      fs.writeFileSync(
        path.join(stubDir, "landing-turn.cjs"),
        'console.log(JSON.stringify({ status: "check-failed" })); process.exit(1);\n',
      );
      git(seed, "add", ".");
      git(seed, "commit", "-qm", "stub lander");
      const tip = git(seed, "rev-parse", "HEAD");
      const stagingRef = `${STAGING_REF_PREFIX}cleanup-test`;
      git(seed, "push", "-q", "origin", `${tip}:${stagingRef}`);

      const remoteCheckout = clone("remote-checkout");
      const remoteTmp = path.join(root, "remote-tmp");
      fs.mkdirSync(remoteTmp, { recursive: true });

      const listed = () =>
        git(remoteCheckout, "worktree", "list", "--porcelain")
          .split("\n")
          .filter((line) => line.startsWith("worktree "))
          .map((line) => path.resolve(line.slice("worktree ".length)));

      // Unrelated stale worktree registration: must survive remote run cleanup, detached sweep, and stop.
      const unrelated = path.join(root, "unrelated-stale");
      git(remoteCheckout, "worktree", "add", "-q", "--detach", unrelated, tip);
      fs.rmSync(unrelated, { recursive: true, force: true });

      // Dead leftover remote-land run owned by remoteCheckout (with initializing lock) + expired log-only folder.
      const staleDir = path.join(remoteTmp, "t3-remote-land-stale99");
      const staleWt = path.join(staleDir, "worktree");
      fs.mkdirSync(staleDir, { recursive: true });
      fs.writeFileSync(path.join(staleDir, "pid"), `${DEAD_PID}\n`);
      fs.writeFileSync(path.join(staleDir, "remote-dir"), `${remoteCheckout}\n`);
      fs.writeFileSync(path.join(staleDir, "out.log"), "old\n");
      git(remoteCheckout, "update-ref", "refs/tmp/remote-land-stale99", tip);
      git(remoteCheckout, "worktree", "add", "-q", "-B", "remote-land-stale99", staleWt, tip);
      git(remoteCheckout, "worktree", "lock", "--reason", "initializing", staleWt);

      const expiredDir = path.join(remoteTmp, "t3-remote-land-expired99");
      fs.mkdirSync(expiredDir, { recursive: true });
      fs.writeFileSync(path.join(expiredDir, "exit"), "0\n");
      const longExpired = Date.parse("2020-01-01T00:00:00Z");
      setMtime(path.join(expiredDir, "exit"), longExpired);
      setMtime(expiredDir, longExpired);

      // User-locked remote-land worktree: must survive detached sweep.
      const lockedDir = path.join(remoteTmp, "t3-remote-land-locked99");
      const lockedWt = path.join(lockedDir, "worktree");
      fs.mkdirSync(lockedDir, { recursive: true });
      fs.writeFileSync(path.join(lockedDir, "pid"), `${DEAD_PID}\n`);
      fs.writeFileSync(path.join(lockedDir, "remote-dir"), `${remoteCheckout}\n`);
      git(remoteCheckout, "worktree", "add", "-q", "-B", "remote-land-locked99", lockedWt, tip);
      git(remoteCheckout, "worktree", "lock", "--reason", "keep", lockedWt);

      const remoteEnv = {
        ...process.env,
        HOME: root,
        TMPDIR: remoteTmp,
        PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
      };

      // 1. Launch real remote run and follow it through the attach script until it writes its exit code.
      const launched = await runShell(
        buildRemoteLandCommand({ remoteDir: remoteCheckout, stagingRef, tip, runId: "run1" }),
        remoteEnv,
      );
      assert.equal(launched.code, 0, launched.stderr);
      const runDir = path.join(remoteTmp, "t3-remote-land-run1");
      const attached = await runShell(
        buildRemoteAttachCommand("t3-remote-land-run1", { out: 0, err: 0 }),
        remoteEnv,
      );
      assert.equal(attached.code, 0, attached.stderr);
      const exitFile = path.join(runDir, "exit");
      assert.equal(
        fs.existsSync(exitFile),
        true,
        `remote run did not finish; err=${fs.existsSync(path.join(runDir, "err.log")) ? fs.readFileSync(path.join(runDir, "err.log"), "utf8") : ""}`,
      );
      assert.equal(fs.readFileSync(exitFile, "utf8").trim(), "1");

      // Own worktree/branch/ref, dead stale worktree/branch/ref, and expired folder are gone.
      assert.equal(fs.existsSync(path.join(runDir, "worktree")), false);
      assert.equal(fs.existsSync(staleWt), false);
      assert.equal(fs.existsSync(expiredDir), false);
      assert.equal(listed().includes(path.resolve(staleWt)), false);
      assert.equal(listed().includes(path.resolve(path.join(runDir, "worktree"))), false);
      assert.equal(git(remoteCheckout, "for-each-ref", "refs/tmp/remote-land-*"), "");
      assert.deepEqual(
        git(remoteCheckout, "branch", "--list", "remote-land-*")
          .split("\n")
          .map((line) => line.replace(/^[+* ]+/, "").trim())
          .filter(Boolean),
        ["remote-land-locked99"],
      );
      // Unrelated stale worktree and user-locked remote-land worktree both survived.
      assert.equal(
        listed().includes(path.resolve(unrelated)),
        true,
        "remote cleanup must not run global worktree prune",
      );
      assert.equal(listed().includes(path.resolve(lockedWt)), true);

      // 2. Dead-run REMOTE_STOP_SHELL (process died without writing exit) cleans git registration, branch, and ref.
      const crashedName = "t3-remote-land-crashed1";
      const crashedDir = path.join(remoteTmp, crashedName);
      const crashedWt = path.join(crashedDir, "worktree");
      fs.mkdirSync(crashedDir, { recursive: true });
      fs.writeFileSync(path.join(crashedDir, "pid"), `${DEAD_PID}\n`);
      fs.writeFileSync(path.join(crashedDir, "remote-dir"), `${remoteCheckout}\n`);
      git(remoteCheckout, "update-ref", "refs/tmp/remote-land-crashed1", tip);
      git(remoteCheckout, "worktree", "add", "-q", "-B", "remote-land-crashed1", crashedWt, tip);
      git(remoteCheckout, "worktree", "lock", "--reason", "initializing", crashedWt);

      const stopped = await runShell(buildRemoteStopCommand(crashedName), remoteEnv);
      assert.equal(stopped.code, 0, stopped.stderr);
      assert.equal(fs.existsSync(crashedDir), false);
      assert.equal(listed().includes(path.resolve(crashedWt)), false);
      assert.equal(git(remoteCheckout, "branch", "--list", "remote-land-crashed1"), "");
      assert.equal(git(remoteCheckout, "for-each-ref", "refs/tmp/remote-land-crashed1"), "");
      assert.equal(listed().includes(path.resolve(unrelated)), true);

      // 3. Dead-run REMOTE_STOP_SHELL preserves a user-locked remote-land worktree.
      const lockedStop = await runShell(
        buildRemoteStopCommand("t3-remote-land-locked99"),
        remoteEnv,
      );
      assert.equal(lockedStop.code, 0, lockedStop.stderr);
      assert.equal(fs.existsSync(lockedWt), true);
      assert.equal(listed().includes(path.resolve(lockedWt)), true);
      assert.equal(
        git(remoteCheckout, "branch", "--list", "remote-land-locked99").trim(),
        "+ remote-land-locked99",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
