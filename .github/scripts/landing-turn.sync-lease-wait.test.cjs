const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const {
  LEASE_REF,
  TURN_MAX_MS,
  claimSyncLease,
  releaseSyncLease,
  testing: { acquireCheckoutSlot, shellQuote },
} = require("./landing-turn.cjs");
const { land, release, tryAcquire } = require("./landing-turn.api.testkit.cjs");
const { ELSEWHERE, QUEUE_PREFIX } = require("./landing-turn.env.testkit.cjs");
const { readLandings } = require("./landing-turn.records.testkit.cjs");
const { setup, setupGatedRepo } = require("./landing-turn.repo.testkit.cjs");
const { signalServer } = require("./landing-turn.signals.testkit.cjs");
const { recordPass } = require("./check-changed-receipt.cjs");
const { inspectWorktreeLock } = require("./worktree-lock.cjs");
const { landingCheckoutsRoot } = require("../../packages/shared/src/machineCheckPolicy.ts");
const { claimWorkspaceCapacity } = require("../../packages/shared/src/workspaceCapacity.ts");

// The pre-push hook is a process of its own, which reads the real clock: a lease taken at LIVE is live under it.
// oxlint-disable-next-line t3code/no-wall-clock-in-tests -- the hook's own process reads the real clock; nothing times anything.
const LIVE = Date.now();
const RUN = "sync run";
const ELSEWHERE_UPSTREAM = "a".repeat(40);

test("land waits outside main's queue, slots, and worktree lock across a lease renewal, then lands once released", async () => {
  const env = setupGatedRepo();
  const { root, git, origin, cloneGated, commitChange } = env;
  try {
    const sync = cloneGated("sync");
    const feature = cloneGated("feature");
    const originMain = () => git(origin, "rev-parse", "main");
    let wall = LIVE;
    let awake = 0;
    const claim = () =>
      assert.equal(
        claimSyncLease({
          cwd: sync,
          remote: "origin",
          upstream: ELSEWHERE_UPSTREAM,
          run: RUN,
          paths: ["contested.txt"],
          now: () => wall,
        }).held,
        true,
      );
    claim();
    commitChange(feature, "contested.txt", "Change contested.txt");
    recordPass(feature, git(feature, "rev-parse", "HEAD^{tree}"), originMain());
    const head = git(feature, "rev-parse", "HEAD");
    let polls = 0;
    let lockDuringWait = null;
    let queueDuringWait = null;
    let leaseDuringWait = null;
    let checks = 0;

    const result = await land({
      cwd: feature,
      remote: "origin",
      now: () => wall,
      awakeClock: () => awake,
      syncWaitMaxMs: 60_000,
      syncWaitPollMs: 10,
      onSyncWaitPoll: () => {
        polls += 1;
        awake += 500;
        if (polls === 1) {
          lockDuringWait = inspectWorktreeLock({ cwd: feature }).locked;
          queueDuringWait = git(origin, "for-each-ref", "--format=%(refname)", QUEUE_PREFIX);
          leaseDuringWait = git(origin, "for-each-ref", "--format=%(refname)", LEASE_REF);
          // Renew the lease forward; the lander must keep waiting instead of giving up.
          wall += 60_000;
          claim();
        } else if (polls === 2) {
          assert.equal(
            releaseSyncLease({
              cwd: sync,
              remote: "origin",
              upstream: ELSEWHERE_UPSTREAM,
              run: RUN,
            }),
            true,
          );
        }
      },
      check: () => {
        checks += 1;
        return true;
      },
      report: () => {},
    });

    assert.equal(result.status, "landed");
    assert.equal(originMain(), head);
    assert.equal(polls, 2);
    assert.equal(checks, 1);
    assert.equal(lockDuringWait, false);
    assert.equal(queueDuringWait, "");
    assert.equal(leaseDuringWait, "");
    const [record] = readLandings(feature, git);
    assert.equal(record.status, "landed");
    assert.equal(record.phases.syncLeaseWait, 1000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("land resumes once an active sync lease expires, and returns sync-lease when its awake wait budget runs out", async () => {
  const { root, git, origin, clone, commit } = setup();
  try {
    const sync = clone("sync");
    const lander = clone("lander");
    commit(lander, "contested.txt");
    const head = git(lander, "rev-parse", "HEAD");
    const epoch = Date.parse("2026-01-01T00:00:00Z");

    // Part 1: awake wait budget exhausted while lease remains live.
    let wall = epoch;
    let awake = 0;
    const claimed = claimSyncLease({
      cwd: sync,
      remote: origin,
      upstream: ELSEWHERE_UPSTREAM,
      run: RUN,
      paths: ["contested.txt"],
      now: () => wall,
    });
    assert.equal(claimed.held, true);
    let exhaustedPolls = 0;
    const timedOut = await land({
      cwd: lander,
      remote: origin,
      now: () => wall,
      awakeClock: () => awake,
      syncWaitMaxMs: 2000,
      syncWaitPollMs: 10,
      onSyncWaitPoll: () => {
        exhaustedPolls += 1;
        awake += 1000;
      },
      check: () => assert.fail("must not check while sync lease never clears"),
      report: () => {},
    });
    assert.deepEqual(timedOut, {
      status: "sync-lease",
      head,
      expiresAt: claimed.expiresAt,
      paths: ["contested.txt"],
    });
    assert.equal(exhaustedPolls, 2);
    assert.equal(readLandings(lander, git).at(-1).phases.syncLeaseWait, 2000);

    // Part 2: fake wall clock advances past lease expiry -> wait clears and lander lands.
    let expiryPolls = 0;
    const landed = await land({
      cwd: lander,
      remote: origin,
      now: () => wall,
      awakeClock: () => awake,
      syncWaitMaxMs: 60_000,
      syncWaitPollMs: 10,
      onSyncWaitPoll: () => {
        expiryPolls += 1;
        awake += 500;
        wall = Date.parse(claimed.expiresAt);
      },
      check: () => true,
      report: () => {},
    });
    assert.equal(landed.status, "landed");
    assert.equal(expiryPolls, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("when main moves while waiting for a sync lease, land rebases cleanly, carries syncLeaseWait, and stops on conflict", async () => {
  const { root, git, origin, clone, commit } = setup();
  try {
    const sync = clone("sync");
    const lander = clone("lander");
    commit(lander, "contested.txt");
    assert.equal(
      claimSyncLease({
        cwd: sync,
        remote: origin,
        upstream: ELSEWHERE_UPSTREAM,
        run: RUN,
        paths: ["contested.txt"],
        now: () => LIVE,
      }).held,
      true,
    );
    let awake = 0;
    let carried;
    let newMain;
    const rebased = await land({
      cwd: lander,
      remote: origin,
      awakeClock: () => awake,
      syncWaitMaxMs: 5000,
      syncWaitPollMs: 10,
      onRebased: (state) => (carried = state),
      onSyncWaitPoll: () => {
        awake += 3000;
        commit(sync, "sync-disjoint.txt");
        git(sync, "push", "-q", "origin", "HEAD:main");
        newMain = git(origin, "rev-parse", "main");
        releaseSyncLease({ cwd: sync, remote: origin, upstream: ELSEWHERE_UPSTREAM, run: RUN });
      },
      check: () => assert.fail("must rebase before checking against moved main"),
      report: () => {},
    });
    assert.equal(rebased.status, "rebased");
    assert.equal(rebased.base, newMain);
    assert.equal(JSON.parse(carried).phases.syncLeaseWait, 3000);

    // Relaunched land-rebased inherits the already-spent 3000 ms budget, so 2000 ms more hits the 5000 ms cap.
    assert.equal(
      claimSyncLease({
        cwd: sync,
        remote: origin,
        upstream: "b".repeat(40),
        run: "sync-2",
        paths: ["contested.txt"],
        now: () => LIVE,
      }).held,
      true,
    );
    let relaunchedPolls = 0;
    const capped = await land({
      cwd: lander,
      remote: origin,
      rebased: { base: rebased.base, head: rebased.head },
      carried,
      awakeClock: () => awake,
      syncWaitMaxMs: 5000,
      syncWaitPollMs: 10,
      onSyncWaitPoll: () => {
        relaunchedPolls += 1;
        awake += 1000;
      },
      check: () => assert.fail("must stop when carried sync wait budget runs out"),
      report: () => {},
    });
    assert.equal(capped.status, "sync-lease");
    assert.equal(relaunchedPolls, 2);
    assert.equal(readLandings(lander, git).at(-1).phases.syncLeaseWait, 5000);
    assert.equal(
      releaseSyncLease({ cwd: sync, remote: origin, upstream: "b".repeat(40), run: "sync-2" }),
      true,
    );

    // Conflicting commit pushed by sync while waiting produces a clean conflict once released.
    const conflictLander = clone("conflict-lander");
    git(conflictLander, "reset", "-q", "--hard", newMain);
    fs.writeFileSync(path.join(conflictLander, "shared.txt"), "feature\n");
    git(conflictLander, "add", ".");
    git(conflictLander, "commit", "-qm", "feature change");
    assert.equal(
      claimSyncLease({
        cwd: sync,
        remote: origin,
        upstream: "c".repeat(40),
        run: "sync-3",
        paths: ["shared.txt"],
        now: () => LIVE,
      }).held,
      true,
    );
    await assert.rejects(
      land({
        cwd: conflictLander,
        remote: origin,
        syncWaitMaxMs: 60_000,
        syncWaitPollMs: 10,
        onSyncWaitPoll: () => {
          fs.writeFileSync(path.join(sync, "shared.txt"), "upstream\n");
          git(sync, "add", ".");
          git(sync, "commit", "-qm", "sync change");
          git(sync, "push", "-q", "origin", "HEAD:main");
          releaseSyncLease({ cwd: sync, remote: origin, upstream: "c".repeat(40), run: "sync-3" });
        },
        check: () => true,
        report: () => {},
      }),
      (error) => error.landingStatus === "conflict" && error.conflictFiles.includes("shared.txt"),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("orphaned and head-moved stop a sync-lease wait promptly without leaking locks", async () => {
  const { root, origin, clone, commit } = setup();
  try {
    const sync = clone("sync");
    const lander = clone("lander");
    commit(lander, "contested.txt");
    assert.equal(
      claimSyncLease({
        cwd: sync,
        remote: origin,
        upstream: ELSEWHERE_UPSTREAM,
        run: RUN,
        paths: ["contested.txt"],
        now: () => LIVE,
      }).held,
      true,
    );

    // Part 1: starter ends while sleeping on a long syncWaitPollMs -> starterPollMs wakes promptly as orphaned.
    let checks = 0;
    let isOrphan = false;
    const orphanResult = await land({
      cwd: lander,
      remote: origin,
      syncWaitMaxMs: 60_000,
      syncWaitPollMs: 60_000,
      starterPollMs: 10,
      orphaned: () => {
        checks += 1;
        if (checks >= 2) isOrphan = true;
        return isOrphan;
      },
      check: () => assert.fail("must not check"),
      report: () => {},
    });
    assert.equal(orphanResult.status, "orphaned");
    assert.equal(inspectWorktreeLock({ cwd: lander }).locked, false);

    // Part 2: HEAD moves in the unlocked worktree during sync wait -> exits promptly as head-moved.
    let moved = false;
    let headChecks = 0;
    const movedResult = await land({
      cwd: lander,
      remote: origin,
      syncWaitMaxMs: 60_000,
      syncWaitPollMs: 60_000,
      starterPollMs: 10,
      orphaned: () => {
        headChecks += 1;
        if (!moved && headChecks >= 2) {
          moved = true;
          commit(lander, "extra.txt");
        }
        return false;
      },
      check: () => assert.fail("must not check"),
      report: () => {},
    });
    assert.equal(movedResult.status, "head-moved");
    assert.equal(inspectWorktreeLock({ cwd: lander }).locked, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resuming after a sync-lease wait on unchanged main reuses the earlier Windows pass", async () => {
  const { root, origin, clone, commit } = setup();
  try {
    const sync = clone("sync");
    const holder = clone("holder");
    const lander = clone("lander");
    commit(lander, "contested.txt");
    const holding = tryAcquire({
      cwd: holder,
      remote: origin,
      runId: "holder",
      machine: ELSEWHERE,
    });
    assert.ok(holding);
    let winCalls = 0;
    let looks = 0;
    let syncPolls = 0;

    const result = await land({
      cwd: lander,
      remote: origin,
      pollMs: 1_000,
      maxWaitMs: 30_000,
      conflictWatchMs: 50,
      syncWaitMaxMs: 60_000,
      syncWaitPollMs: 10,
      check: () => true,
      windowsCheck: () => {
        winCalls += 1;
        return Promise.resolve({ status: "passed", url: null, reason: "ok" });
      },
      onConflictLook: () => {
        looks += 1;
        if (looks === 1) {
          assert.equal(
            claimSyncLease({
              cwd: sync,
              remote: origin,
              upstream: ELSEWHERE_UPSTREAM,
              run: RUN,
              paths: ["contested.txt"],
              now: () => LIVE,
            }).held,
            true,
          );
        }
      },
      onSyncWaitPoll: () => {
        syncPolls += 1;
        if (syncPolls === 1) {
          assert.equal(
            releaseSyncLease({ cwd: sync, remote: origin, upstream: ELSEWHERE_UPSTREAM, run: RUN }),
            true,
          );
          release({ cwd: holder, remote: origin }, holding);
        }
      },
      report: () => {},
    });

    assert.equal(result.status, "landed");
    assert.equal(syncPolls, 1);
    assert.equal(winCalls, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a sync-lease wait keeps no private checkout", async () => {
  const { root, origin, clone, commit } = setup();
  try {
    const sync = clone("sync");
    const lander = clone("lander");
    commit(lander, "contested.txt");
    const lease = { cwd: sync, remote: origin, upstream: ELSEWHERE_UPSTREAM, run: RUN };
    let checkout = null;
    let keptDuringWait = null;

    const result = await land({
      cwd: lander,
      remote: origin,
      syncWaitMaxMs: 60_000,
      syncWaitPollMs: 10,
      check: (_turn, _base, _budgetSeconds, directory) => {
        if (checkout === null) {
          checkout = directory;
          assert.equal(fs.existsSync(checkout), true);
          const claimed = claimSyncLease({ ...lease, paths: ["contested.txt"], now: () => LIVE });
          assert.equal(claimed.held, true);
        }
        return true;
      },
      onSyncWaitPoll: () => {
        if (keptDuringWait !== null) return;
        keptDuringWait = fs.existsSync(checkout);
        assert.equal(releaseSyncLease(lease), true);
      },
      report: () => {},
    });

    assert.equal(result.status, "landed");
    assert.equal(keptDuringWait, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a sync-lease wait leaves its disk space to other work and claims it again before it resumes", async () => {
  const { root, origin, git, clone, commit } = setup();
  const otherWork = new Map();
  const releaseOther = async () => {
    for (const claim of otherWork.values()) await claim.release();
    otherWork.clear();
  };
  try {
    const sync = clone("sync");
    const lander = clone("lander");
    commit(lander, "contested.txt");
    const main = git(origin, "rev-parse", "main");
    const lease = { cwd: sync, remote: origin, upstream: ELSEWHERE_UPSTREAM, run: RUN };
    const GiB = 1024 ** 3;
    const statfs = () => ({ bavail: 50, bsize: GiB });
    // All of the free space, which only a volume nobody else has a claim on can give.
    const everything = {
      id: String(fs.statSync(root, { bigint: true }).dev),
      freeBytes: 50 * GiB,
      peakBytes: 49 * GiB,
      rollbackBytes: GiB,
    };
    const capacity = path.join(landingCheckoutsRoot(root, process.env, "linux"), "capacity");
    const claimEverything = () =>
      claimWorkspaceCapacity([everything], otherWork, capacity, new Map());
    let claiming = null;
    let refusedDuringCheck = null;
    let refusedDuringWait;

    const result = await land({
      cwd: lander,
      remote: origin,
      statfs,
      syncWaitMaxMs: 60_000,
      syncWaitPollMs: 10,
      check: async () => {
        refusedDuringCheck = await claimEverything();
        const claimed = claimSyncLease({ ...lease, paths: ["contested.txt"], now: () => LIVE });
        assert.equal(claimed.held, true);
        return true;
      },
      onSyncWaitPoll: () => {
        claiming ??= claimEverything().then((refusal) => {
          refusedDuringWait = refusal;
          assert.equal(releaseSyncLease(lease), true);
        });
      },
      report: () => {},
    });
    await claiming;

    assert.notEqual(refusedDuringCheck, null, "the running landing holds its space");
    assert.equal(refusedDuringWait, null, "the waiting landing holds none");
    assert.equal(result.status, "low-disk");
    assert.equal(git(origin, "rev-parse", "main"), main);
    assert.equal(inspectWorktreeLock({ cwd: lander }).locked, false);

    await releaseOther();
    const retried = await land({
      cwd: lander,
      remote: origin,
      statfs,
      check: () => true,
      report: () => {},
    });
    assert.equal(retried.status, "landed");
  } finally {
    await releaseOther();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a short origin outage after preWaitCheck or during localSlotWait does not abort the landing", async () => {
  const { root, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    commit(lander, "feature.txt");
    let reconnected = false;

    const result = await land({
      cwd: lander,
      remote: "origin",
      failingMs: 60_000,
      pollMs: 50,
      check: () => {
        // Break origin reads right before heldAfterPreWait runs.
        git(lander, "config", "remote.origin.uploadpack", "false");
        return true;
      },
      sleep: async () => {
        if (!reconnected) {
          reconnected = true;
          git(lander, "config", "--unset", "remote.origin.uploadpack");
        }
      },
      report: () => {},
    });

    assert.equal(result.status, "landed");
    assert.equal(reconnected, true);

    // Part 2: a brief origin outage during localSlotWait's rebaseWhileWaiting poll also recovers and lands.
    const lander2 = clone("lander2");
    commit(lander2, "slot-outage.txt");
    const heldSlot = await acquireCheckoutSlot({ cwd: lander2, role: "preWait", warmLimit: 1 });
    let clock = 0;
    let slotPolls = 0;
    try {
      const slotResult = await land({
        cwd: lander2,
        remote: "origin",
        warmLimit: 1,
        localSlotPollMs: 10,
        waitClock: () => clock,
        waitSlot: async () => {
          slotPolls += 1;
          if (slotPolls === 1) {
            git(lander2, "config", "remote.origin.uploadpack", "false");
            clock += 60_000;
          } else if (slotPolls === 2) {
            git(lander2, "config", "--unset", "remote.origin.uploadpack");
            heldSlot.release();
          }
        },
        check: () => true,
        report: () => {},
      });
      assert.equal(slotResult.status, "landed");
      assert.ok(slotPolls >= 2);
    } finally {
      heldSlot.release();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("origin failures during sync-lease wait log once and recover on a short blip, and end with the real error after failingMs", async () => {
  const { root, git, clone, commit } = setup();
  try {
    const sync = clone("sync");
    assert.equal(
      claimSyncLease({
        cwd: sync,
        remote: "origin",
        upstream: ELSEWHERE_UPSTREAM,
        run: RUN,
        paths: ["contested.txt"],
        now: () => LIVE,
      }).held,
      true,
    );

    // Part 1: sustained outage past failingMs fails with the real RemoteFailure instead of stale sync-lease.
    const lander = clone("lander");
    commit(lander, "contested.txt");
    let awake = 0;
    const reports = [];
    let polls = 0;
    await assert.rejects(
      land({
        cwd: lander,
        remote: "origin",
        awakeClock: () => awake,
        failingMs: 1_000,
        syncWaitMaxMs: 60_000,
        syncWaitPollMs: 10,
        onSyncWaitPoll: () => {
          polls += 1;
          if (polls === 1) {
            git(lander, "config", "remote.origin.uploadpack", "false");
          } else {
            awake += 1_000;
          }
        },
        check: () => assert.fail("must not check during outage"),
        report: (text) => reports.push(text),
      }),
      /git ls-remote failed/,
    );
    assert.ok(reports.some((line) => /Trying again while waiting for the sync lease/.test(line)));
    assert.ok(
      reports.some((line) => /origin kept failing while waiting for the sync lease/.test(line)),
    );

    // Part 2: short blip during wait logs once, then recovers and lands once origin and lease clear.
    const lander2 = clone("lander2");
    commit(lander2, "contested.txt");
    let awake2 = 0;
    const reports2 = [];
    let polls2 = 0;
    const recovered = await land({
      cwd: lander2,
      remote: "origin",
      awakeClock: () => awake2,
      failingMs: 60_000,
      syncWaitMaxMs: 120_000,
      syncWaitPollMs: 10,
      onSyncWaitPoll: () => {
        polls2 += 1;
        awake2 += 500;
        if (polls2 === 1) {
          git(lander2, "config", "remote.origin.uploadpack", "false");
        } else if (polls2 === 2) {
          git(lander2, "config", "--unset", "remote.origin.uploadpack");
          assert.equal(
            releaseSyncLease({
              cwd: sync,
              remote: "origin",
              upstream: ELSEWHERE_UPSTREAM,
              run: RUN,
            }),
            true,
          );
        }
      },
      check: () => true,
      report: (text) => reports2.push(text),
    });
    assert.equal(recovered.status, "landed");
    assert.equal(
      reports2.filter((line) => /Trying again while waiting for the sync lease/.test(line)).length,
      1,
    );

    // Part 3: wait budget running out while origin is failing throws the real RemoteFailure (never stale sync-lease).
    assert.equal(
      claimSyncLease({
        cwd: sync,
        remote: "origin",
        upstream: "d".repeat(40),
        run: "sync-budget-outage",
        paths: ["contested-budget.txt"],
        now: () => LIVE,
      }).held,
      true,
    );
    const lander3 = clone("lander3");
    commit(lander3, "contested-budget.txt");
    let awake3 = 0;
    const reports3 = [];
    let polls3 = 0;
    await assert.rejects(
      land({
        cwd: lander3,
        remote: "origin",
        awakeClock: () => awake3,
        failingMs: 60_000,
        syncWaitMaxMs: 1_000,
        syncWaitPollMs: 10,
        onSyncWaitPoll: () => {
          polls3 += 1;
          if (polls3 === 1) {
            git(lander3, "config", "remote.origin.uploadpack", "false");
          } else {
            awake3 += 1_000;
          }
        },
        check: () => assert.fail("must not check when budget expires during outage"),
        report: (text) => reports3.push(text),
      }),
      /git ls-remote failed/,
    );
    assert.ok(reports3.some((line) => /wait budget ran out while origin was failing/.test(line)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("losing the turn while reading the sync lease under the turn or at push returns lost-turn", async () => {
  const { root, git, origin, clone, commit } = setup();
  const wrapper = path.join(root, "pause-uploadpack.js");
  fs.writeFileSync(
    wrapper,
    [
      'const { spawnSync } = require("node:child_process");',
      'const fs = require("node:fs");',
      "const [armFile, originDir, signalScript, port, ...rest] = process.argv.slice(2);",
      "if (fs.existsSync(armFile)) {",
      '  const hasLease = spawnSync("git", ["-C", originDir, "rev-parse", "--verify", "-q", "refs/heads/landing-lease/main"]).status === 0;',
      "  if (hasLease) {",
      '    const left = Number(fs.readFileSync(armFile, "utf8").trim()) - 1;',
      "    if (left <= 0) {",
      "      fs.rmSync(armFile, { force: true });",
      '      spawnSync(process.execPath, [signalScript, port, "pause-sync-read"], { stdio: "ignore" });',
      "      process.exit(1);",
      "    }",
      "    fs.writeFileSync(armFile, String(left));",
      "  }",
      "}",
      'const run = spawnSync("git", ["upload-pack", ...rest], { stdio: "inherit" });',
      "process.exit(run.status ?? 1);",
    ].join("\n"),
  );
  let onPause = () => {};
  const signals = await signalServer(root, (name, answer) => {
    if (name === "pause-sync-read") {
      onPause();
      return;
    }
    answer();
  });
  try {
    const epoch = Date.parse("2026-01-01T00:00:00Z");
    const configureUploadPack = (dir, armFile) => {
      const cmd = [
        process.execPath,
        wrapper,
        armFile,
        origin,
        signals.args("pause-sync-read")[0],
        String(signals.port),
      ]
        .map((arg) => shellQuote(arg.replaceAll("\\", "/")))
        .join(" ");
      git(dir, "config", "remote.origin.uploadpack", cmd);
    };

    // Case 1: turn lost during heldUnderTurn's remoteRefsAsync (ls-remote).
    // Once LEASE_REF exists: call 1 = fetchMain, call 2 = heldUnderTurn ls-remote.
    const lander1 = clone("lander1");
    commit(lander1, "one.txt");
    const arm1 = path.join(root, "arm-under-turn");
    configureUploadPack(lander1, arm1);
    let wall1 = epoch;
    let renew1 = () => {};
    onPause = () => {
      wall1 = epoch + TURN_MAX_MS;
      renew1();
    };
    const res1 = await land({
      cwd: lander1,
      remote: "origin",
      now: () => wall1,
      every: (_ms, tick) => {
        renew1 = tick;
        return () => {};
      },
      check: () => {
        fs.writeFileSync(arm1, "2");
        return true;
      },
      report: () => {},
    });
    assert.equal(res1.status, "lost-turn");
    assert.equal(git(origin, "for-each-ref", "--format=%(refname)", LEASE_REF), "");

    // Case 2: turn lost during heldAtPush's remoteRefsAsync (ls-remote).
    // After finalize returns: call 1 = verifyUnchanged ls-remote, call 2 = heldAtPush ls-remote.
    const lander2 = clone("lander2");
    commit(lander2, "two.txt");
    const arm2 = path.join(root, "arm-at-push");
    configureUploadPack(lander2, arm2);
    let wall2 = epoch;
    let renew2 = () => {};
    onPause = () => {
      wall2 = epoch + TURN_MAX_MS;
      renew2();
    };
    const res2 = await land({
      cwd: lander2,
      remote: "origin",
      now: () => wall2,
      every: (_ms, tick) => {
        renew2 = tick;
        return () => {};
      },
      check: () => true,
      finalize: () => {
        fs.writeFileSync(arm2, "2");
        return true;
      },
      report: () => {},
    });
    assert.equal(res2.status, "lost-turn");
    assert.equal(git(origin, "for-each-ref", "--format=%(refname)", LEASE_REF), "");

    // Case 3: turn lost during heldAtPush's readHolderAsync (git fetch of sync lease commit).
    // After finalize returns: call 1 = verifyUnchanged, call 2 = heldAtPush ls-remote, call 3 = readHolderAsync fetch.
    const sync = clone("sync");
    const lander3 = clone("lander3");
    commit(lander3, "three.txt");
    const arm3 = path.join(root, "arm-read-holder");
    configureUploadPack(lander3, arm3);
    let wall3 = epoch;
    let renew3 = () => {};
    onPause = () => {
      wall3 = epoch + TURN_MAX_MS;
      renew3();
    };
    const res3 = await land({
      cwd: lander3,
      remote: "origin",
      now: () => wall3,
      every: (_ms, tick) => {
        renew3 = tick;
        return () => {};
      },
      check: () => true,
      finalize: () => {
        assert.equal(
          claimSyncLease({
            cwd: sync,
            remote: "origin",
            upstream: ELSEWHERE_UPSTREAM,
            run: RUN,
            paths: ["other.txt"],
            now: () => wall3,
          }).held,
          true,
        );
        fs.writeFileSync(arm3, "3");
        return true;
      },
      report: () => {},
    });
    assert.equal(res3.status, "lost-turn");
    assert.equal(git(origin, "for-each-ref", "--format=%(refname)", LEASE_REF), "");
  } finally {
    await signals.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
