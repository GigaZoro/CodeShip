const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const {
  LEASE_REF,
  testing: { acquireWorktreeLock },
} = require("./landing-turn.cjs");
const { land } = require("./landing-turn.api.testkit.cjs");
const {
  ACTIVE_TOKEN_ENV,
  WORKTREE_LOCK_MAX_AGE_MS,
  checkWorktreeLock,
  inspectWorktreeLock,
  main: checkLockMain,
  parseRefTransactionEntries,
  refTransactionTargetsLockedWorktree,
  worktreeLockCheckPath,
  worktreeLockPath,
} = require("./worktree-lock.cjs");
const { foreignGit, setup, setupGatedRepo } = require("./landing-turn.repo.testkit.cjs");

const FIXED_NOW = Date.parse("2026-11-28T12:00:00Z");

/** Replaces the second line of a tracked file, so two branches that both do it conflict there. */
function rewriteSecondLine(checkout, file, line) {
  const target = path.join(checkout, file);
  const lines = fs.readFileSync(target, "utf8").split("\n");
  lines[1] = line;
  fs.writeFileSync(target, lines.join("\n"));
}

// Files the lock hooks run from, which a rebase rewrites, conflict markers included.
for (const file of [".github/scripts/landing-turn.cjs", ".vite-hooks/reference-transaction"]) {
  test(`AB#8731: a landing whose under-turn rebase conflicts in ${file} stops cleanly with the conflict`, async () => {
    const { root, origin, git, cloneGated, commitChange } = setupGatedRepo({
      extraHooks: ["pre-commit", "pre-rebase", "reference-transaction"],
    });
    try {
      const dir = cloneGated("conflicted-lander");
      git(dir, "checkout", "-q", "-b", "feat-conflict");
      const comment = file.endsWith(".cjs") ? "//" : "#";
      rewriteSecondLine(dir, file, `${comment} the lander's line`);
      commitChange(dir, "mine.txt", "Mine");
      const tip = git(dir, "rev-parse", "HEAD");
      const mover = cloneGated("conflict-mover");
      rewriteSecondLine(mover, file, `${comment} main's line`);
      commitChange(mover, "theirs.txt", "Theirs");

      await assert.rejects(
        land({
          cwd: dir,
          remote: "origin",
          // Main moves during the pre-turn check, so the rebase that meets it runs under the turn.
          check: () => {
            git(mover, "push", "-q", "--no-verify", "origin", "HEAD:main");
            return true;
          },
        }),
        (error) => error.landingStatus === "conflict",
      );

      const rebaseDir = git(
        dir,
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "rebase-merge",
      );
      assert.equal(fs.existsSync(rebaseDir), false, "the rebase must be aborted, not left stopped");
      assert.equal(git(dir, "rev-parse", "HEAD"), tip);
      assert.equal(git(dir, "branch", "--show-current"), "feat-conflict");
      assert.equal(git(dir, "status", "--porcelain"), "");
      assert.equal(fs.existsSync(worktreeLockPath(dir)), false, "the lock must be released");
      assert.equal(git(origin, "for-each-ref", LEASE_REF), "", "the turn must be given back");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test("AB#8731: over conflicted landing scripts the lock still holds, and a dead lander's lock lets rebase --abort through", () => {
  const { root, git, cloneGated, commitChange } = setupGatedRepo({
    extraHooks: ["pre-commit", "pre-rebase", "reference-transaction"],
  });
  try {
    const scripts = [".github/scripts/landing-turn.cjs", ".github/scripts/worktree-lock.cjs"];
    const commitScripts = (checkout, owner, file) => {
      for (const script of scripts) rewriteSecondLine(checkout, script, `// ${owner}'s line`);
      commitChange(checkout, file, owner);
    };
    const dir = cloneGated("stopped");
    git(dir, "checkout", "-q", "-b", "feat");
    commitScripts(dir, "Mine", "mine.txt");
    const head = git(dir, "rev-parse", "HEAD");
    const mover = cloneGated("mover");
    commitScripts(mover, "Theirs", "theirs.txt");
    git(mover, "push", "-q", "--no-verify", "origin", "HEAD:main");
    git(dir, "fetch", "-q", "origin");
    assert.notEqual(foreignGit(dir, ["rebase", "origin/main"]).status, 0);
    assert.match(fs.readFileSync(path.join(dir, scripts[1]), "utf8"), /^<<<<<<< /m);

    const lockPath = worktreeLockPath(dir);
    const copyPath = worktreeLockCheckPath(lockPath);
    const lock = acquireWorktreeLock({ cwd: dir, branch: "feat", head });
    try {
      const refused = foreignGit(dir, ["update-ref", "--no-deref", "HEAD", head]);
      assert.notEqual(refused.status, 0);
      assert.match(refused.stderr, /refusing to modify worktree while a landing is active/);
      assert.doesNotMatch(refused.stderr, /SyntaxError/);

      // A lander from before the hooks ran a copy leaves none: only its own git gets by.
      fs.rmSync(copyPath);
      const probe = ["update-ref", "refs/heads/probe", head];
      const closed = foreignGit(dir, probe);
      assert.notEqual(closed.status, 0);
      assert.match(closed.stderr, /t3-landing-active\.json exists, but not the check/);
      const own = foreignGit(dir, probe, { [ACTIVE_TOKEN_ENV]: lock.token });
      assert.equal(own.status, 0, own.stderr);
    } finally {
      lock.release();
    }

    const died = spawnSync(process.execPath, [
      "-e",
      `require(${JSON.stringify(require.resolve("./landing-turn.cjs"))}).testing.acquireWorktreeLock(` +
        `${JSON.stringify({ cwd: dir, branch: "feat", head })}); process.kill(process.pid, "SIGKILL");`,
    ]);
    assert.notEqual(died.status, 0);
    assert.ok(fs.existsSync(lockPath), "the killed lander must leave its lock");
    assert.ok(fs.existsSync(copyPath), "the killed lander must leave its check");

    const aborted = foreignGit(dir, ["rebase", "--abort"]);
    assert.equal(aborted.status, 0, aborted.stderr);
    assert.equal(git(dir, "rev-parse", "HEAD"), head);
    assert.equal(git(dir, "branch", "--show-current"), "feat");
    assert.equal(git(dir, "status", "--porcelain"), "");
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(copyPath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#7681: inspectWorktreeLock auto-clears corrupt, expired, wrong-host, dead-pid, and recycled-pid locks while honoring live locks", () => {
  const { root, clone } = setup();
  try {
    const dir = clone("stale");
    const lockPath = worktreeLockPath(dir);
    const writeMarker = (value) =>
      fs.writeFileSync(lockPath, typeof value === "string" ? value : JSON.stringify(value));

    // 1. Corrupt JSON
    writeMarker("{not json");
    assert.deepEqual(inspectWorktreeLock({ cwd: dir, now: () => FIXED_NOW }), {
      locked: false,
      lockPath,
      clearedStale: "corrupt",
    });
    assert.equal(fs.existsSync(lockPath), false);

    // 2. Malformed marker (missing token / invalid pid)
    writeMarker({ pid: -1, token: "" });
    assert.deepEqual(inspectWorktreeLock({ cwd: dir, now: () => FIXED_NOW }), {
      locked: false,
      lockPath,
      clearedStale: "corrupt",
    });
    assert.equal(fs.existsSync(lockPath), false);

    // 3. Expired marker (> WORKTREE_LOCK_MAX_AGE_MS without a fresh updatedAt heartbeat)
    writeMarker({
      pid: process.pid,
      host: "host-a",
      hostScoped: true,
      started: "12345",
      token: "tok-expired",
      branch: "feat",
      head: "a".repeat(40),
      startedAt: new Date(FIXED_NOW - WORKTREE_LOCK_MAX_AGE_MS - 1000).toISOString(),
    });
    assert.deepEqual(
      inspectWorktreeLock({
        cwd: dir,
        now: () => FIXED_NOW,
        readHost: () => "host-a",
        probePid: () => "alive",
      }),
      { locked: false, lockPath, clearedStale: "expired" },
    );
    assert.equal(fs.existsSync(lockPath), false);

    // 3b. Active landing past startedAt + WORKTREE_LOCK_MAX_AGE_MS (e.g. 20m prep + 6h check)
    // stays locked when updatedAt was recently refreshed, and expires once updatedAt ages out.
    const refreshedMarker = {
      pid: process.pid,
      host: "host-a",
      hostScoped: true,
      started: "12345",
      token: "tok-refreshed",
      branch: "feat",
      head: "a".repeat(40),
      startedAt: new Date(FIXED_NOW - WORKTREE_LOCK_MAX_AGE_MS - 20 * 60_000).toISOString(),
      updatedAt: new Date(FIXED_NOW - 5 * 60_000).toISOString(),
    };
    writeMarker(refreshedMarker);
    const liveRefreshed = inspectWorktreeLock({
      cwd: dir,
      now: () => FIXED_NOW,
      readHost: () => "host-a",
      readStarted: () => "12345",
      probePid: () => "alive",
    });
    assert.equal(liveRefreshed.locked, true);
    assert.equal(fs.existsSync(lockPath), true);

    assert.deepEqual(
      inspectWorktreeLock({
        cwd: dir,
        now: () => FIXED_NOW + WORKTREE_LOCK_MAX_AGE_MS,
        readHost: () => "host-a",
        readStarted: () => "12345",
        probePid: () => "alive",
      }),
      { locked: false, lockPath, clearedStale: "expired" },
    );
    assert.equal(fs.existsSync(lockPath), false);

    // 3c. Malformed updatedAt is treated as expired rather than immortal.
    writeMarker({
      ...refreshedMarker,
      token: "tok-bad-updated",
      startedAt: new Date(FIXED_NOW - 1000).toISOString(),
      updatedAt: "not-a-timestamp",
    });
    assert.deepEqual(
      inspectWorktreeLock({
        cwd: dir,
        now: () => FIXED_NOW,
        readHost: () => "host-a",
        probePid: () => "alive",
      }),
      { locked: false, lockPath, clearedStale: "expired" },
    );
    assert.equal(fs.existsSync(lockPath), false);

    // 4. Host / boot mismatch
    writeMarker({
      pid: process.pid,
      host: "host-old-boot",
      hostScoped: true,
      started: "12345",
      token: "tok-host",
      branch: "feat",
      head: "a".repeat(40),
      startedAt: new Date(FIXED_NOW - 1000).toISOString(),
    });
    assert.deepEqual(
      inspectWorktreeLock({
        cwd: dir,
        now: () => FIXED_NOW,
        readHost: () => "host-new-boot",
        probePid: () => "alive",
      }),
      { locked: false, lockPath, clearedStale: "host-changed" },
    );
    assert.equal(fs.existsSync(lockPath), false);

    // 5. Dead PID (both mocked probe and real exited child process)
    writeMarker({
      pid: 999_999,
      host: "host-a",
      hostScoped: true,
      started: "12345",
      token: "tok-dead",
      branch: "feat",
      head: "a".repeat(40),
      startedAt: new Date(FIXED_NOW - 1000).toISOString(),
    });
    assert.deepEqual(
      inspectWorktreeLock({
        cwd: dir,
        now: () => FIXED_NOW,
        readHost: () => "host-a",
        probePid: () => "gone",
      }),
      { locked: false, lockPath, clearedStale: "dead-pid" },
    );
    assert.equal(fs.existsSync(lockPath), false);

    const exitedChild = spawnSync(
      process.execPath,
      ["-e", "process.stdout.write(String(process.pid))"],
      {
        encoding: "utf8",
      },
    );
    const deadPid = Number(exitedChild.stdout);
    writeMarker({
      pid: deadPid,
      host: "host-a",
      hostScoped: false,
      started: null,
      token: "tok-real-dead",
      branch: "feat",
      head: "a".repeat(40),
      startedAt: new Date(FIXED_NOW - 1000).toISOString(),
    });
    assert.deepEqual(inspectWorktreeLock({ cwd: dir, now: () => FIXED_NOW }), {
      locked: false,
      lockPath,
      clearedStale: "dead-pid",
    });
    assert.equal(fs.existsSync(lockPath), false);

    // 6. Recycled PID (alive, but process start time differs)
    writeMarker({
      pid: process.pid,
      host: "host-a",
      hostScoped: true,
      started: "old-start-ticks",
      token: "tok-reused",
      branch: "feat",
      head: "a".repeat(40),
      startedAt: new Date(FIXED_NOW - 1000).toISOString(),
    });
    assert.deepEqual(
      inspectWorktreeLock({
        cwd: dir,
        now: () => FIXED_NOW,
        platform: "linux",
        readHost: () => "host-a",
        probePid: () => "alive",
        readStarted: () => "new-start-ticks",
      }),
      { locked: false, lockPath, clearedStale: "pid-reused" },
    );
    assert.equal(fs.existsSync(lockPath), false);

    // 7. Live lock stays active and rejects foreign ref transactions on HEAD or branch, while ignoring remote refs.
    const liveMarker = {
      pid: process.pid,
      host: "host-a",
      hostScoped: true,
      started: "same-start",
      token: "tok-live",
      branch: "feat-x",
      head: "b".repeat(40),
      startedAt: new Date(FIXED_NOW - 1000).toISOString(),
    };
    writeMarker(liveMarker);
    const liveState = inspectWorktreeLock({
      cwd: dir,
      now: () => FIXED_NOW,
      platform: "linux",
      readHost: () => "host-a",
      probePid: () => "alive",
      readStarted: () => "same-start",
    });
    assert.equal(liveState.locked, true);
    assert.equal(fs.existsSync(lockPath), true);

    assert.deepEqual(
      parseRefTransactionEntries("0000 1111 refs/remotes/origin/main\n1111 2222 HEAD\n"),
      [
        { oldOid: "0000", newOid: "1111", ref: "refs/remotes/origin/main" },
        { oldOid: "1111", newOid: "2222", ref: "HEAD" },
      ],
    );
    assert.equal(
      refTransactionTargetsLockedWorktree(
        [
          { oldOid: "0".repeat(40), newOid: "1".repeat(40), ref: "refs/remotes/origin/main" },
          { oldOid: "0".repeat(40), newOid: "1".repeat(40), ref: "refs/heads/other" },
        ],
        liveMarker,
      ),
      false,
    );
    assert.equal(
      refTransactionTargetsLockedWorktree(
        [{ oldOid: "0".repeat(40), newOid: "1".repeat(40), ref: "refs/heads/feat-x" }],
        liveMarker,
      ),
      true,
    );
    assert.equal(
      refTransactionTargetsLockedWorktree(
        [{ oldOid: "0".repeat(40), newOid: "1".repeat(40), ref: "HEAD" }],
        liveMarker,
      ),
      true,
    );

    assert.equal(
      checkWorktreeLock({
        cwd: dir,
        now: () => FIXED_NOW,
        platform: "linux",
        readHost: () => "host-a",
        probePid: () => "alive",
        readStarted: () => "same-start",
        refTransaction: true,
        stdin: "0000 1111 refs/remotes/origin/main\n",
      }).ok,
      true,
    );
    assert.throws(
      () =>
        checkWorktreeLock({
          cwd: dir,
          now: () => FIXED_NOW,
          platform: "linux",
          readHost: () => "host-a",
          probePid: () => "alive",
          readStarted: () => "same-start",
          refTransaction: true,
          stdin: "0000 1111 refs/heads/feat-x\n",
        }),
      /refusing to modify worktree while a landing is active/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#7681: the hooks' lock check enforces lock exit codes and ref-transaction filtering", (t) => {
  const { root, git, clone, commit } = setup();
  try {
    const dir = clone("cli-lock");
    commit(dir, "work.txt");
    const head = git(dir, "rev-parse", "HEAD");
    const branch = git(dir, "branch", "--show-current");
    const errors = [];
    t.mock.method(console, "error", (line) => errors.push(line));

    assert.equal(checkLockMain([], { cwd: dir }), 0);
    assert.equal(checkLockMain(["--bad-flag"], { cwd: dir }), 2);

    const lock = acquireWorktreeLock({ cwd: dir, branch, head });
    try {
      assert.equal(checkLockMain([], { cwd: dir, env: {} }), 1);
      assert.match(errors.at(-1) ?? "", /refusing to modify worktree while a landing is active/);
      assert.equal(
        checkLockMain([], {
          cwd: dir,
          env: { [ACTIVE_TOKEN_ENV]: lock.token },
        }),
        0,
      );
      assert.equal(
        checkLockMain(["--ref-transaction"], {
          cwd: dir,
          env: {},
          stdin: "0000 1111 refs/remotes/origin/main\n",
        }),
        0,
      );
      assert.equal(
        checkLockMain(["--ref-transaction"], {
          cwd: dir,
          env: {},
          stdin: `0000 1111 refs/heads/${branch}\n`,
        }),
        1,
      );
    } finally {
      lock.release();
    }
    assert.equal(checkLockMain([], { cwd: dir, env: {} }), 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#13915: acquireWorktreeLock renews updatedAt across preparation and a 6h check so concurrent lock checks keep blocking", () => {
  const { root, git, clone, commit } = setup();
  try {
    const dir = clone("long-lander");
    commit(dir, "change.txt");
    const head = git(dir, "rev-parse", "HEAD");
    const branch = git(dir, "branch", "--show-current");
    let wall = Date.parse("2026-12-21T00:00:00Z");
    const lock = acquireWorktreeLock({
      cwd: dir,
      branch,
      head,
      now: () => wall,
      renewIntervalMs: 0,
      readHost: () => "host-a",
      readStarted: () => "proc-1",
      probePid: () => "alive",
    });
    try {
      const initial = JSON.parse(fs.readFileSync(lock.lockPath, "utf8"));
      assert.equal(initial.updatedAt, initial.startedAt);

      // Simulate 20m prep + 6h progressing pre-turn check with periodic renewals along the way.
      wall += 20 * 60_000;
      assert.equal(lock.renew(), true);
      wall += WORKTREE_LOCK_MAX_AGE_MS - 10 * 60_000;
      assert.equal(lock.renew(), true);
      wall += 10 * 60_000;

      // Now 6h20m past startedAt (> WORKTREE_LOCK_MAX_AGE_MS), concurrent lock check still blocks.
      assert.throws(
        () =>
          checkWorktreeLock({
            cwd: dir,
            env: {},
            now: () => wall,
            readHost: () => "host-a",
            readStarted: () => "proc-1",
            probePid: () => "alive",
          }),
        /refusing to modify worktree while a landing is active/,
      );

      // Renewal must never overwrite a lock owned by another token.
      const foreign = { ...initial, token: "foreign-token" };
      fs.writeFileSync(lock.lockPath, JSON.stringify(foreign));
      assert.equal(lock.renew(), false);
      assert.equal(JSON.parse(fs.readFileSync(lock.lockPath, "utf8")).token, "foreign-token");
      // Restore own token so release cleans up normally.
      fs.writeFileSync(lock.lockPath, JSON.stringify(lock.marker));
    } finally {
      lock.release();
    }
    assert.equal(lock.renew(), false);
    assert.equal(fs.existsSync(lock.lockPath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
