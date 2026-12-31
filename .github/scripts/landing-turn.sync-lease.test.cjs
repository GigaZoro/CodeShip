const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const {
  LEASE_REF,
  SYNC_LEASE_REF,
  SYNC_LEASE_TTL_MS,
  TURN_ENV,
  claimSyncLease,
  releaseSyncLease,
  verifyPush,
  testing: { acquireCheckoutSlot },
} = require("./landing-turn.cjs");
const {
  land,
  pushChecked,
  release,
  tryAcquire,
  withTurn,
} = require("./landing-turn.api.testkit.cjs");
const { ELSEWHERE, EMPTY_TREE, QUEUE_PREFIX, ZERO } = require("./landing-turn.env.testkit.cjs");
const { readLandings } = require("./landing-turn.records.testkit.cjs");
const { setup, setupGatedRepo } = require("./landing-turn.repo.testkit.cjs");
const { recordPass } = require("./check-changed-receipt.cjs");

// The pre-push hook is a process of its own, which reads the real clock: a lease taken at LIVE is
// live under it, one taken at LAPSED has expired, and one taken at AHEAD came from a wrong clock.
// oxlint-disable-next-line t3code/no-wall-clock-in-tests -- the hook's own process reads the real clock; nothing times anything.
const LIVE = Date.now();
const LIVE_EXPIRY = new Date(LIVE + SYNC_LEASE_TTL_MS).toISOString();
const LAPSED = Date.parse("2000-01-01T00:00:00Z");
const AHEAD = Date.parse("2999-01-01T00:00:00Z");
const RUN = "sync run";
// A tranche no feature branch holds.
const ELSEWHERE_UPSTREAM = "a".repeat(40);

/** A gated origin, a clone for the sync and one for a feature chat, and helpers to commit and push. */
function leaseFixture() {
  const env = setupGatedRepo();
  const { git, origin, cloneGated, commitChange } = env;
  const sync = cloneGated("sync");
  const feature = cloneGated("feature");
  const originMain = () => git(origin, "rev-parse", "main");
  /** Commits `file` in `dir` with the pass the push gate asks for, and returns the commit. */
  const ready = (dir, file) => {
    commitChange(dir, file, `Change ${file}`);
    return passFor(dir);
  };
  const passFor = (dir) => {
    recordPass(dir, git(dir, "rev-parse", "HEAD^{tree}"), originMain(), { epoch: null });
    return git(dir, "rev-parse", "HEAD");
  };
  const push = (dir, head) => pushChecked({ cwd: dir, remote: "origin", head });
  const claim = (options) => claimSyncLease({ cwd: sync, remote: "origin", run: RUN, ...options });
  return { ...env, sync, feature, originMain, ready, passFor, push, claim };
}

test("a live sync lease refuses a push that touches a leased path, naming its expiry, and takes a disjoint one", async () => {
  const { root, ready, push, claim, feature, originMain } = leaseFixture();
  try {
    const claimed = claim({
      upstream: ELSEWHERE_UPSTREAM,
      paths: ["contested.txt"],
      now: () => LIVE,
    });
    assert.deepEqual(claimed, { held: true, expiresAt: LIVE_EXPIRY });
    const before = originMain();

    const touching = ready(feature, "contested.txt");
    await assert.rejects(
      push(feature, touching),
      (error) =>
        error.message.includes(LIVE_EXPIRY) &&
        error.message.includes("contested.txt") &&
        /upstream sync/.test(error.message),
    );
    assert.equal(originMain(), before);

    fs.rmSync(path.join(feature, "contested.txt"));
    const disjoint = ready(feature, "disjoint.txt");
    await push(feature, disjoint);
    assert.equal(originMain(), disjoint);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lease expiring further ahead than a fresh one would blocks nothing", async () => {
  const { root, ready, push, claim, feature, originMain } = leaseFixture();
  try {
    claim({ upstream: ELSEWHERE_UPSTREAM, paths: ["contested.txt"], now: () => AHEAD });
    const head = ready(feature, "contested.txt");
    await push(feature, head);
    assert.equal(originMain(), head);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a push that moves a leased file away touches it", async () => {
  const { root, git, ready, push, passFor, claim, feature, originMain } = leaseFixture();
  try {
    await push(feature, ready(feature, "old name.txt"));
    claim({ upstream: ELSEWHERE_UPSTREAM, paths: ["old name.txt"], now: () => LIVE });
    const before = originMain();
    git(feature, "mv", "old name.txt", "new name.txt");
    fs.writeFileSync(
      path.join(feature, "docs", "release-notes.d", "2026-11-27-move.md"),
      "## 2026-11-27 — Move\n\n- Moved a file.\n",
    );
    git(feature, "add", ".");
    git(feature, "commit", "-qm", "move");

    await assert.rejects(push(feature, passFor(feature)), /old name\.txt/);
    assert.equal(originMain(), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an expired sync lease blocks nothing, and the next tranche takes it over", async () => {
  const { root, git, origin, ready, push, claim, feature, originMain } = leaseFixture();
  try {
    claim({
      upstream: ELSEWHERE_UPSTREAM,
      paths: ["contested.txt"],
      blockAll: true,
      now: () => LAPSED,
    });
    const head = ready(feature, "contested.txt");
    await push(feature, head);
    assert.equal(originMain(), head);

    const next = claim({ upstream: "b".repeat(40), paths: [], now: () => LIVE });
    assert.equal(next.held, true);
    const data = JSON.parse(
      git(origin, "show", "-s", "--format=%B", SYNC_LEASE_REF).split("\n")[0],
    );
    // The new tranche inherits nothing from the lapsed one.
    assert.deepEqual([data.upstream, data.paths, data.block_all], ["b".repeat(40), [], false]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the sync's own push, which carries the lease's upstream commit, is taken on a leased path", async () => {
  const { root, git, ready, push, passFor, claim, sync, originMain } = leaseFixture();
  try {
    git(sync, "checkout", "-qb", "upstream-side");
    fs.writeFileSync(path.join(sync, "contested.txt"), "upstream\n");
    git(sync, "add", ".");
    git(sync, "commit", "-qm", "upstream change");
    const upstream = git(sync, "rev-parse", "HEAD");
    git(sync, "checkout", "-q", "main");
    ready(sync, "sync-note.txt");
    git(sync, "merge", "--no-ff", "-q", upstream, "-m", "sync");
    const head = passFor(sync);
    claim({ upstream, paths: ["contested.txt"], blockAll: true, now: () => LIVE });

    await push(sync, head);
    assert.equal(originMain(), head);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lease that blocks all refuses a disjoint push, through renewals that do not name the flag", async () => {
  const { root, ready, push, claim, feature, originMain } = leaseFixture();
  try {
    claim({ upstream: ELSEWHERE_UPSTREAM, paths: [], blockAll: true, now: () => LIVE });
    claim({ upstream: ELSEWHERE_UPSTREAM, paths: ["contested.txt"], now: () => LIVE });
    const before = originMain();
    const head = ready(feature, "disjoint.txt");

    await assert.rejects(
      push(feature, head),
      (error) =>
        error.message.includes(LIVE_EXPIRY) && /every other push to main/.test(error.message),
    );
    assert.equal(originMain(), before);

    claim({
      upstream: ELSEWHERE_UPSTREAM,
      paths: ["contested.txt"],
      blockAll: false,
      now: () => LIVE,
    });
    await push(feature, head);
    assert.equal(originMain(), head);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("land stops before any check when the sync lease covers its change, and lands once the sync releases it", async () => {
  const { root, ready, claim, sync, feature, originMain } = leaseFixture();
  try {
    claim({ upstream: ELSEWHERE_UPSTREAM, paths: ["contested.txt"], now: () => LIVE });
    const head = ready(feature, "contested.txt");
    const before = originMain();
    let checks = 0;
    const reports = [];
    const landing = () =>
      land({
        cwd: feature,
        remote: "origin",
        check: () => {
          checks += 1;
          return true;
        },
        report: (text) => reports.push(text),
      });

    const refused = await landing();
    assert.deepEqual(refused, {
      status: "sync-lease",
      head,
      expiresAt: LIVE_EXPIRY,
      paths: ["contested.txt"],
    });
    assert.equal(checks, 0);
    assert.ok(reports.some((text) => text.includes(LIVE_EXPIRY)));
    assert.equal(originMain(), before);

    assert.equal(
      releaseSyncLease({ cwd: sync, remote: "origin", upstream: ELSEWHERE_UPSTREAM, run: RUN }),
      true,
    );
    assert.equal((await landing()).status, "landed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a sync lease taken while a lander checks stops it under its turn, which it gives back", async () => {
  const { root, git, origin, ready, claim, feature, originMain } = leaseFixture();
  try {
    ready(feature, "contested.txt");
    const before = originMain();
    const result = await land({
      cwd: feature,
      remote: "origin",
      check: () => {
        claim({ upstream: ELSEWHERE_UPSTREAM, paths: ["contested.txt"], now: () => LIVE });
        return true;
      },
      report: () => {},
    });
    assert.equal(result.status, "sync-lease");
    assert.equal(originMain(), before);
    assert.equal(git(origin, "for-each-ref", "--format=%(refname)", LEASE_REF), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the sync lease lasts its TTL from the last renewal, and only its own tranche takes or releases it while live", async () => {
  const { root, git, origin, clone, commit } = setup();
  try {
    const sync = clone("sync");
    const feature = clone("feature");
    const base = git(feature, "rev-parse", "HEAD");
    commit(feature, "contested.txt");
    const head = git(feature, "rev-parse", "HEAD");
    const epoch = Date.parse("2026-01-01T00:00:00Z");
    let wall = epoch;
    const claim = (upstream) =>
      claimSyncLease({
        cwd: sync,
        remote: origin,
        upstream,
        run: RUN,
        paths: ["contested.txt"],
        now: () => wall,
      });
    // A feature chat's push, holding main's turn as the hook requires first.
    const gate = () =>
      withTurn({ cwd: feature, remote: origin, now: () => wall }, (turn) =>
        verifyPush({
          cwd: feature,
          remote: origin,
          env: { [TURN_ENV]: turn },
          updates: [
            { localSha: head, remoteRef: "refs/heads/main", remoteSha: base },
            { localSha: ZERO, remoteRef: LEASE_REF },
          ],
          now: () => wall,
        }),
      );

    assert.equal(claim(ELSEWHERE_UPSTREAM).held, true);
    wall = epoch + SYNC_LEASE_TTL_MS / 2;
    const renewed = claim(ELSEWHERE_UPSTREAM);
    assert.equal(renewed.expiresAt, new Date(wall + SYNC_LEASE_TTL_MS).toISOString());
    wall = epoch + SYNC_LEASE_TTL_MS;
    await assert.rejects(gate(), /upstream sync/);
    const held = git(origin, "rev-parse", SYNC_LEASE_REF);
    assert.deepEqual(claim("b".repeat(40)), { held: false, expiresAt: renewed.expiresAt });
    assert.equal(
      releaseSyncLease({ cwd: sync, remote: origin, upstream: "b".repeat(40), run: RUN }),
      false,
    );
    assert.equal(git(origin, "rev-parse", SYNC_LEASE_REF), held);

    wall = Date.parse(renewed.expiresAt);
    await gate();
    assert.equal(claim("b".repeat(40)).held, true);
    assert.equal(
      releaseSyncLease({ cwd: sync, remote: origin, upstream: "b".repeat(40), run: RUN }),
      true,
    );
    assert.equal(git(origin, "for-each-ref", "--format=%(refname)", SYNC_LEASE_REF), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a renewal reads the lease its clone wrote without fetching it, and fetches one another clone wrote", () => {
  const { root, git, origin, clone } = setup();
  const trace = path.join(root, "git-trace.jsonl");
  try {
    const sync = clone("sync");
    const other = clone("other");
    const claim = (cwd) =>
      claimSyncLease({
        cwd,
        remote: origin,
        upstream: ELSEWHERE_UPSTREAM,
        run: RUN,
        paths: ["contested.txt"],
      });
    claim(sync);
    const own = git(origin, "rev-parse", SYNC_LEASE_REF);
    process.env.GIT_TRACE2_EVENT = trace;

    claim(sync);
    const renewed = git(origin, "rev-parse", SYNC_LEASE_REF);
    claim(other);

    const fetches = fs
      .readFileSync(trace, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter(({ event, argv }) => event === "start" && argv.includes("fetch"))
      .map(({ argv }) => argv.at(-1));
    assert.deepEqual(
      [own, renewed].map((sha) => fetches.filter((fetched) => fetched === sha).length),
      [0, 1],
    );
  } finally {
    delete process.env.GIT_TRACE2_EVENT;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a tranche of thousands of paths fits in the lease", () => {
  const { root, git, origin, clone } = setup();
  try {
    const sync = clone("sync");
    // Past what one command line holds on Windows.
    const paths = Array.from({ length: 3000 }, (_, index) => `apps/server/src/file-${index}.ts`);
    assert.equal(
      claimSyncLease({ cwd: sync, remote: origin, upstream: ELSEWHERE_UPSTREAM, run: RUN, paths })
        .held,
      true,
    );
    const [line] = git(origin, "show", "-s", "--format=%B", SYNC_LEASE_REF).split("\n");
    assert.deepEqual(JSON.parse(line).paths, paths);

    // A git that fails before reading more than a pipe holds of them still names its own error.
    assert.equal(
      releaseSyncLease({ cwd: sync, remote: origin, upstream: ELSEWHERE_UPSTREAM, run: RUN }),
      true,
    );
    const broken = clone("broken");
    git(broken, "config", "core.repositoryformatversion", "1");
    git(broken, "config", "extensions.landingTurnTest", "true");
    const upstream = "b".repeat(40);
    const manyMore = Array.from({ length: 20 }, () => paths).flat();
    assert.throws(
      () => claimSyncLease({ cwd: broken, remote: origin, upstream, run: RUN, paths: manyMore }),
      /git commit-tree failed: .*landingturntest/s,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function claimContested(sync, origin, paths = ["contested.txt"], options = {}) {
  assert.equal(
    claimSyncLease({
      cwd: sync,
      remote: origin,
      upstream: ELSEWHERE_UPSTREAM,
      run: RUN,
      paths,
      now: () => LIVE,
      ...options,
    }).held,
    true,
  );
}

test("a queued lander leaves main's queue when a sync lease covers its path, while disjoint and unreadable leases keep its place", async () => {
  const { root, git, origin, clone, commit } = setup();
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

    // Part 1: sync lease taken during preWaitCheck stops before queueing while holder still holds the turn.
    let claimed = false;
    const refused = await land({
      cwd: lander,
      remote: origin,
      check: () => {
        if (!claimed) {
          claimed = true;
          claimContested(sync, origin);
        }
        return true;
      },
      // The wait's poll blocks the event loop while it runs git; leave enough pause for watchForConflict.
      pollMs: 1_000,
      maxWaitMs: 30_000,
      conflictWatchMs: 50,
      report: () => {},
    });
    assert.equal(refused.status, "sync-lease");
    assert.deepEqual(refused.paths, ["contested.txt"]);
    assert.equal(git(origin, "rev-parse", LEASE_REF), holding);
    assert.equal(git(origin, "for-each-ref", "--format=%(refname)", QUEUE_PREFIX), "");

    // Part 2: sync lease taken *during* the queue wait itself aborts the wait and leaves main's queue.
    assert.equal(
      releaseSyncLease({ cwd: sync, remote: origin, upstream: ELSEWHERE_UPSTREAM, run: RUN }),
      true,
    );
    let looks = 0;
    const abortedMidQueue = await land({
      cwd: lander,
      remote: origin,
      check: () => true,
      pollMs: 1_000,
      maxWaitMs: 30_000,
      conflictWatchMs: 50,
      onConflictLook: () => {
        looks += 1;
        if (looks === 1) claimContested(sync, origin);
      },
      report: () => {},
    });
    assert.equal(abortedMidQueue.status, "sync-lease");
    assert.deepEqual(abortedMidQueue.paths, ["contested.txt"]);
    assert.equal(git(origin, "rev-parse", LEASE_REF), holding);
    assert.equal(git(origin, "for-each-ref", "--format=%(refname)", QUEUE_PREFIX), "");
    assert.equal(readLandings(lander, git).at(-1).stage, "waiting");

    // Part 3: a disjoint sync lease and an unreadable sync lease commit both leave the queued lander waiting until the holder finishes.
    assert.equal(
      releaseSyncLease({ cwd: sync, remote: origin, upstream: ELSEWHERE_UPSTREAM, run: RUN }),
      true,
    );
    claimContested(sync, origin, ["other.txt"]);
    let disjointLooks = 0;
    const landed = await land({
      cwd: lander,
      remote: origin,
      check: () => true,
      pollMs: 1_000,
      maxWaitMs: 30_000,
      conflictWatchMs: 50,
      onConflictLook: () => {
        disjointLooks += 1;
        if (disjointLooks === 1) {
          // Replace the sync lease ref with a non-JSON commit to verify unreadable leases never abort the wait.
          const corrupt = git(sync, "commit-tree", EMPTY_TREE, "-m", "not-json");
          git(sync, "push", "-qf", "origin", `${corrupt}:${SYNC_LEASE_REF}`);
        } else if (disjointLooks === 2) {
          release({ cwd: holder, remote: origin }, holding);
        }
      },
      report: () => {},
    });
    assert.equal(landed.status, "landed");
    assert.ok(disjointLooks >= 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a sync lease taken while preWaitCheck and preWaitWindowsCheck run aborts both promptly and records sync-lease", async (t) => {
  const { root, git, origin, clone, commit } = setup();
  try {
    const sync = clone("sync");
    const lander = clone("lander");
    commit(lander, "contested.txt");
    const localStarted = Promise.withResolvers();
    const winStarted = Promise.withResolvers();
    let localAborted = false;
    let winAborted = false;
    let claimed = false;
    const maybeClaim = () => {
      if (claimed) return;
      claimed = true;
      claimContested(sync, origin);
    };

    const result = await land({
      cwd: lander,
      remote: origin,
      conflictWatchMs: 20,
      check: (_turn, _base, _budget, _dir, signal, checkoutContext) =>
        new Promise((resolve) => {
          localStarted.resolve();
          void winStarted.promise.then(maybeClaim);
          signal.addEventListener(
            "abort",
            () => {
              localAborted = true;
              // Mirror executeCheck recording "stopped" on abort so we verify runLanding clears it for sync-lease.
              checkoutContext.recordCheckFailure?.({ failedStep: "stopped" });
              checkoutContext.recordFailedSteps?.([{ name: "suite apps/server", outcome: "FAIL" }]);
              resolve(false);
            },
            { once: true },
          );
          t.signal.addEventListener("abort", () => resolve(false), { once: true });
        }),
      windowsCheck: ({ signal }) =>
        new Promise((resolve) => {
          winStarted.resolve();
          void localStarted.promise.then(maybeClaim);
          signal.addEventListener(
            "abort",
            () => {
              winAborted = true;
              resolve({ status: "aborted", url: null, reason: "Windows check aborted." });
            },
            { once: true },
          );
          t.signal.addEventListener(
            "abort",
            () => resolve({ status: "aborted", url: null, reason: "test aborted" }),
            { once: true },
          );
        }),
      report: () => {},
    });

    assert.equal(result.status, "sync-lease");
    assert.equal(localAborted, true);
    assert.equal(winAborted, true);
    const [record] = readLandings(lander, git);
    assert.equal(record.status, "sync-lease");
    assert.equal(record.failedStep, "guard");
    assert.equal(record.failedSteps, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a sync lease aborts localSlotWait and stops right after acquiring a waited slot without running checks", async () => {
  const { root, origin, clone, commit } = setup();
  try {
    const sync = clone("sync");
    const lander = clone("lander");
    commit(lander, "contested.txt");
    const heldSlot = await acquireCheckoutSlot({ cwd: lander, role: "preWait", warmLimit: 1 });
    let clock = 0;
    let checks = 0;
    let polls = 0;
    try {
      const result = await land({
        cwd: lander,
        remote: origin,
        warmLimit: 1,
        localSlotPollMs: 10,
        waitClock: () => clock,
        waitSlot: async () => {
          polls += 1;
          if (polls === 1) {
            claimContested(sync, origin);
            clock += 60_000;
          } else if (polls >= 5) {
            heldSlot.release();
          }
        },
        check: () => {
          checks += 1;
          return true;
        },
        report: () => {},
      });
      assert.equal(result.status, "sync-lease");
      assert.equal(checks, 0);
    } finally {
      heldSlot.release();
    }

    // Also cover the post-slot-wait sync-lease check when the slot frees before rebaseWhileWaiting polls.
    assert.equal(
      releaseSyncLease({ cwd: sync, remote: origin, upstream: ELSEWHERE_UPSTREAM, run: RUN }),
      true,
    );
    const heldSlot2 = await acquireCheckoutSlot({ cwd: lander, role: "preWait", warmLimit: 1 });
    let checks2 = 0;
    let releasedInWait = false;
    try {
      const afterWait = await land({
        cwd: lander,
        remote: origin,
        warmLimit: 1,
        localSlotPollMs: 10,
        waitClock: () => 0,
        waitSlot: async () => {
          if (!releasedInWait) {
            releasedInWait = true;
            claimContested(sync, origin);
            heldSlot2.release();
          }
        },
        check: () => {
          checks2 += 1;
          return true;
        },
        report: () => {},
      });
      assert.equal(afterWait.status, "sync-lease");
      assert.equal(checks2, 0);
    } finally {
      heldSlot2.release();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a sync lease prevents a new speculative check and aborts an active one while leaving main's queue", async (t) => {
  const { root, git, origin, clone, commit } = setup();
  try {
    const sync = clone("sync");
    const holder = clone("holder");
    const lander = clone("lander");
    commit(holder, "holder.txt");
    const candidate = git(holder, "rev-parse", "HEAD");
    commit(lander, "contested.txt");

    let holding = null;
    let holding2 = null;
    let releaseHolder = null;
    let releaseHolder2 = null;
    t.signal.addEventListener(
      "abort",
      () => {
        releaseHolder?.resolve();
        releaseHolder2?.resolve();
      },
      { once: true },
    );
    try {
      // Part 1: sync lease taken while speculative check is running aborts it promptly and leaves queue.
      const specStarted = Promise.withResolvers();
      const specAborted = Promise.withResolvers();
      const firstPublished = Promise.withResolvers();
      releaseHolder = Promise.withResolvers();
      const specSettled = Promise.withResolvers();
      let checkCalls = 0;

      holding = withTurn(
        { cwd: holder, remote: origin, runId: "holder", machine: ELSEWHERE },
        async (_turn, _signal, _pushMain, publishCandidate) => {
          assert.equal(publishCandidate(candidate), true);
          firstPublished.resolve();
          await releaseHolder.promise;
        },
      );

      await Promise.race([firstPublished.promise, holding]);
      const waiting = land({
        cwd: lander,
        remote: origin,
        // The first poll sees the candidate. Let the lease watcher interrupt its check
        // before polling the unchanged holder again, regardless of Git process startup time.
        sleep: async () => assert.equal((await specSettled.promise).checkingStarted, true),
        maxWaitMs: 30_000,
        conflictWatchMs: 50,
        onSpeculativeSettled: (info) => specSettled.resolve(info),
        check: (_turn, base, _budget, _dir, signal) => {
          checkCalls += 1;
          if (base !== candidate) return true;
          specStarted.resolve();
          return new Promise((resolve) => {
            signal.addEventListener(
              "abort",
              () => {
                specAborted.resolve(true);
                resolve(false);
              },
              { once: true },
            );
            t.signal.addEventListener("abort", () => resolve(false), { once: true });
          });
        },
        report: () => {},
      });
      void waiting.catch(() => {});

      await Promise.race([specStarted.promise, waiting]);
      claimContested(sync, origin);
      const result = await waiting;
      assert.equal(await specAborted.promise, true);
      assert.equal(result.status, "sync-lease");
      assert.equal((await specSettled.promise).passed, false);
      assert.equal(checkCalls, 2);
      assert.equal(git(origin, "for-each-ref", "--format=%(refname)", QUEUE_PREFIX), "");

      // Part 2: sync lease taken before a candidate is published prevents speculativeCheck from starting at all.
      releaseHolder.resolve();
      await holding;
      holding = null;
      assert.equal(
        releaseSyncLease({ cwd: sync, remote: origin, upstream: ELSEWHERE_UPSTREAM, run: RUN }),
        true,
      );
      const lander2 = clone("lander2");
      commit(lander2, "contested.txt");
      const readyToPublish = Promise.withResolvers();
      const published = Promise.withResolvers();
      releaseHolder2 = Promise.withResolvers();
      holding2 = withTurn(
        { cwd: holder, remote: origin, runId: "holder-2", machine: ELSEWHERE },
        async (_turn, _signal, _pushMain, publishCandidate) => {
          await readyToPublish.promise;
          assert.equal(publishCandidate(candidate), true);
          published.resolve();
          await releaseHolder2.promise;
        },
      );
      let specChecks = 0;
      let triggered = false;
      const spec2Settled = Promise.withResolvers();
      const result2 = await land({
        cwd: lander2,
        remote: origin,
        maxWaitMs: 30_000,
        // Long conflictWatchMs so startSpeculative's own sync-lease check is what blocks speculation.
        conflictWatchMs: 60_000,
        onSpeculativeSettled: (info) => spec2Settled.resolve(info),
        sleep: async () => {
          if (!triggered) {
            triggered = true;
            claimContested(sync, origin);
            readyToPublish.resolve();
            await published.promise;
            return;
          }
          await spec2Settled.promise;
        },
        check: (_turn, base) => {
          if (base === candidate) specChecks += 1;
          return true;
        },
        report: () => {},
      });
      releaseHolder2.resolve();
      await holding2;
      holding2 = null;
      assert.equal(result2.status, "sync-lease");
      assert.equal(specChecks, 0);
      assert.equal((await spec2Settled.promise).checkingStarted, false);
      assert.equal(readLandings(lander2, git).at(-1).speculativeChecks["sync-lease"], 1);
    } finally {
      releaseHolder?.resolve();
      releaseHolder2?.resolve();
      await holding?.catch(() => {});
      await holding2?.catch(() => {});
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a sync lease taken during an under-turn check aborts it and releases main's turn", async (t) => {
  const { root, git, origin, clone, commit } = setup();
  try {
    const sync = clone("sync");
    const mover = clone("mover");
    const lander = clone("lander");
    commit(lander, "contested.txt");
    let pushed = false;
    let underTurnAborted = false;

    const result = await land({
      cwd: lander,
      remote: origin,
      conflictWatchMs: 20,
      check: (turn, _base, _budget, _dir, signal) => {
        if (turn === null) {
          if (!pushed) {
            pushed = true;
            commit(mover, "unrelated.txt");
            git(mover, "push", "-q", "origin", "HEAD:main");
          }
          return true;
        }
        claimContested(sync, origin);
        return new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              underTurnAborted = true;
              resolve(false);
            },
            { once: true },
          );
          t.signal.addEventListener("abort", () => resolve(false), { once: true });
        });
      },
      report: () => {},
    });

    assert.equal(underTurnAborted, true);
    assert.equal(result.status, "sync-lease");
    assert.equal(git(origin, "for-each-ref", "--format=%(refname)", LEASE_REF), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a sync lease taken during an under-turn Windows check aborts it and releases main's turn", async (t) => {
  const { root, git, origin, clone, commit } = setup();
  try {
    const sync = clone("sync");
    const mover = clone("mover");
    const lander = clone("lander");
    commit(lander, "contested.txt");
    let pushed = false;
    let winCalls = 0;
    let underTurnWinAborted = false;
    const winStarted = Promise.withResolvers();
    let awaitingVerify = false;

    const result = await land({
      cwd: lander,
      remote: origin,
      conflictWatchMs: 20,
      after: (ms, run) => {
        const timer = setTimeout(run, ms);
        const claimOnFinish = awaitingVerify;
        if (claimOnFinish) awaitingVerify = false;
        return () => {
          clearTimeout(timer);
          // Claim only after underTurnCheck and verifyUnchanged have both finished, so land is solely awaiting Windows.
          if (claimOnFinish) claimContested(sync, origin);
        };
      },
      check: async (turn) => {
        if (turn === null) {
          if (!pushed) {
            pushed = true;
            commit(mover, "unrelated.txt");
            git(mover, "push", "-q", "origin", "HEAD:main");
          }
          return true;
        }
        await winStarted.promise;
        awaitingVerify = true;
        return true;
      },
      windowsCheck: ({ signal }) => {
        winCalls += 1;
        if (winCalls === 1) {
          return Promise.resolve({ status: "passed", url: null, reason: "ok" });
        }
        winStarted.resolve();
        return new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              underTurnWinAborted = true;
              resolve({ status: "aborted", url: null, reason: "Windows check aborted." });
            },
            { once: true },
          );
          t.signal.addEventListener(
            "abort",
            () => resolve({ status: "aborted", url: null, reason: "test aborted" }),
            { once: true },
          );
        });
      },
      report: () => {},
    });

    assert.equal(winCalls, 2);
    assert.equal(underTurnWinAborted, true);
    assert.equal(result.status, "sync-lease");
    assert.equal(git(origin, "for-each-ref", "--format=%(refname)", LEASE_REF), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a sync lease taken while a promoted speculative check runs under the turn aborts it and releases main's turn", async (t) => {
  const { root, git, origin, clone, commit } = setup();
  try {
    const sync = clone("sync");
    const holder = clone("holder");
    const lander = clone("lander");
    commit(holder, "holder.txt");
    const candidate = git(holder, "rev-parse", "HEAD");
    commit(lander, "contested.txt");

    const specStarted = Promise.withResolvers();
    const promoted = Promise.withResolvers();
    const pushHolder = Promise.withResolvers();
    let abortedAfterPromotion = false;
    t.signal.addEventListener("abort", () => pushHolder.resolve(), { once: true });

    const holding = withTurn(
      { cwd: holder, remote: origin, runId: "holder", machine: ELSEWHERE },
      async (_turn, _signal, pushMain, publishCandidate) => {
        assert.equal(publishCandidate(candidate), true);
        await pushHolder.promise;
        assert.equal(await pushMain("main", candidate), true);
      },
    );

    const landing = land({
      cwd: lander,
      remote: origin,
      pollMs: 1_500,
      maxWaitMs: 30_000,
      conflictWatchMs: 50,
      check: (_turn, base, _budget, _dir, signal, checkoutContext) => {
        if (base !== candidate) return true;
        checkoutContext.onPromotion?.(() => promoted.resolve());
        specStarted.resolve();
        return new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              abortedAfterPromotion = true;
              resolve(false);
            },
            { once: true },
          );
          t.signal.addEventListener("abort", () => resolve(false), { once: true });
        });
      },
      report: () => {},
    });
    void landing.catch(() => {});

    try {
      await Promise.race([specStarted.promise, landing]);
      pushHolder.resolve();
      await holding;
      await Promise.race([promoted.promise, landing]);
      claimContested(sync, origin);
      const result = await landing;
      assert.equal(abortedAfterPromotion, true);
      assert.equal(result.status, "sync-lease");
      assert.equal(git(origin, "rev-parse", "main"), candidate);
      assert.equal(git(origin, "for-each-ref", "--format=%(refname)", LEASE_REF), "");
    } finally {
      pushHolder.resolve();
      await holding.catch(() => {});
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
