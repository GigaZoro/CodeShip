const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const { LEASE_REF, claimSyncLease, releaseSyncLease } = require("./landing-turn.cjs");
const { land } = require("./landing-turn.api.testkit.cjs");
const { QUEUE_PREFIX } = require("./landing-turn.env.testkit.cjs");
const { readLandings } = require("./landing-turn.records.testkit.cjs");
const { setup, setupGatedRepo } = require("./landing-turn.repo.testkit.cjs");
const { recordPass } = require("./check-changed-receipt.cjs");
const { inspectWorktreeLock } = require("./worktree-lock.cjs");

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
