const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const {
  LEASE_REF,
  runManagedWindowsCheck,
  testing: { acquireCheckoutSlot },
} = require("./landing-turn.cjs");
const { land } = require("./landing-turn.api.testkit.cjs");
const { ZERO } = require("./landing-turn.env.testkit.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");
const { signalServer } = require("./landing-turn.signals.testkit.cjs");

test("land pushes to a temporary ref, runs Windows check alongside local check, refuses push on failure, and deletes the temporary ref", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    const base = git(origin, "rev-parse", "main");
    commit(lander, "feature.txt");
    const tip = git(lander, "rev-parse", "HEAD");

    // 1. Failing Windows check refuses push to main, even when local check passes, and deletes the temp ref.
    let sawTempRefOnOrigin = false;
    let ranInParallel = false;
    let markWinStarted;
    const winStarted = new Promise((resolve) => {
      markWinStarted = resolve;
    });
    let releaseWin;
    const winGate = new Promise((resolve) => {
      releaseWin = resolve;
    });
    let localFinished = false;
    const reports = [];
    const failed = await land({
      cwd: lander,
      remote: origin,
      report: (msg) => reports.push(msg),
      check: async () => {
        await winStarted;
        localFinished = true;
        releaseWin();
        return true;
      },
      windowsCheck: async ({ commit: checkedCommit, base: checkedBase, ref }) => {
        assert.equal(checkedCommit, tip);
        assert.equal(checkedBase, base);
        assert.match(ref, /^refs\/heads\/landing-win-check\//);
        sawTempRefOnOrigin = git(origin, "rev-parse", ref) === tip;
        if (!localFinished) ranInParallel = true;
        markWinStarted();
        await winGate;
        return {
          status: "failed",
          url: "https://github.com/example/app/actions/runs/99",
          conclusion: "failure",
          failures: ["scripts/foo.test.ts:1 failed on Windows"],
        };
      },
    });
    assert.equal(failed.status, "windows-check-failed");
    assert.equal(
      sawTempRefOnOrigin,
      true,
      "temporary ref must hold tip on origin while Windows check runs",
    );
    assert.equal(ranInParallel, true, "Windows check must run alongside local check");
    assert.equal(
      git(origin, "rev-parse", "main"),
      base,
      "failing Windows check must refuse push to main",
    );
    assert.equal(
      git(origin, "for-each-ref", "refs/heads/landing-win-check"),
      "",
      "temporary ref must be deleted after failure",
    );
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
    assert.ok(reports.some((line) => line.includes("Windows check:changed did not pass")));

    // 2. Passing Windows check waits before pushing main, then pushes main and deletes the temp ref. Origin refuses
    // the first temporary ref push once, as GitHub now and then does with a bare "(failed)"; the lander pushes again.
    const refusedOnce = path.join(root, "refused-win-ref");
    fs.writeFileSync(
      path.join(origin, "hooks", "pre-receive"),
      [
        "#!/bin/sh",
        "while read old new ref; do",
        '  case "$ref" in refs/heads/landing-win-check/*)',
        `    if [ "$new" != "${ZERO}" ] && [ ! -e ${JSON.stringify(refusedOnce)} ]; then`,
        `      : > ${JSON.stringify(refusedOnce)}`,
        "      exit 1",
        "    fi ;;",
        "  esac",
        "done",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    // A new candidate: the first one passed its local check, which a landing does not run twice.
    commit(lander, "again.txt");
    const next = git(lander, "rev-parse", "HEAD");
    let markLocalDone;
    const localDone = new Promise((resolve) => {
      markLocalDone = resolve;
    });
    let winResolved = false;
    let mainAtWinCheck = null;
    // Another lander asks for the only warm checkout once this one only waits on Windows; it must not queue.
    const otherLanderSlot = Promise.withResolvers();
    const passed = await land({
      cwd: lander,
      remote: origin,
      warmLimit: 1,
      report: (line) => {
        if (!line.includes("waiting for the Windows check")) return;
        otherLanderSlot.resolve(
          acquireCheckoutSlot({
            cwd: lander,
            role: "preWait",
            warmLimit: 1,
            waitSlot: () => {
              throw new Error("the warm checkout is still held while the lander waits on Windows");
            },
          }),
        );
      },
      check: () => {
        markLocalDone();
        return true;
      },
      windowsCheck: async ({ commit: checkedCommit, base: checkedBase, ref }) => {
        assert.equal(checkedCommit, next);
        assert.equal(checkedBase, base);
        assert.equal(git(origin, "rev-parse", ref), next);
        await localDone;
        (await otherLanderSlot.promise).release();
        mainAtWinCheck = git(origin, "rev-parse", "main");
        winResolved = true;
        return { status: "passed", url: "https://github.com/example/app/actions/runs/100" };
      },
    });
    assert.equal(passed.status, "landed");
    assert.equal(fs.existsSync(refusedOnce), true);
    assert.equal(winResolved, true);
    assert.equal(mainAtWinCheck, base, "push to main must wait until Windows check finishes");
    assert.equal(git(origin, "rev-parse", "main"), next);
    assert.equal(
      git(origin, "for-each-ref", "refs/heads/landing-win-check"),
      "",
      "temporary ref must be deleted after pass",
    );
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the temporary Windows ref push stops retrying once aborted or timed out", async () => {
  const { root, origin, git, clone, commit } = setup();
  let timeOutPush;
  const signals = await signalServer(root, () => timeOutPush());
  try {
    const lander = clone("lander");
    const base = git(origin, "rev-parse", "main");
    commit(lander, "feature.txt");
    const tip = git(lander, "rev-parse", "HEAD");
    fs.writeFileSync(
      path.join(origin, "hooks", "pre-receive"),
      [
        "#!/bin/sh",
        "while read old new ref; do",
        '  case "$ref" in refs/heads/landing-win-check/*) exit 1 ;; esac',
        "done",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const PUSH_MS = 777_777;
    const unexpectedCheck = () =>
      assert.fail("a ref that never reached origin must not be checked");

    // Aborted while it pauses after a refused push: no further push.
    const aborted = new AbortController();
    const abortedWaits = [];
    const abortedResult = await runManagedWindowsCheck({
      cwd: lander,
      remote: origin,
      commit: tip,
      base,
      signal: aborted.signal,
      mainCallMs: PUSH_MS,
      windowsCheck: unexpectedCheck,
      after: (ms, fn) => {
        abortedWaits.push(ms);
        if (ms !== PUSH_MS) {
          queueMicrotask(() => aborted.abort());
          return () => {};
        }
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
    });
    assert.equal(abortedResult.status, "aborted");
    assert.equal(abortedWaits.filter((ms) => ms === PUSH_MS).length, 1);

    // Hold the reply after origin takes the ref. A fast refusal could otherwise beat the timeout.
    fs.unlinkSync(path.join(origin, "hooks", "pre-receive"));
    fs.writeFileSync(
      path.join(origin, "hooks", "post-receive"),
      `#!/bin/sh
while read old new ref; do
  if [ "$new" != "${ZERO}" ]; then ${signals.command("pushed")}; fi
done
`,
      { mode: 0o755 },
    );
    const timedOutWaits = [];
    const timedOutResult = await runManagedWindowsCheck({
      cwd: lander,
      remote: origin,
      commit: tip,
      base,
      mainCallMs: PUSH_MS,
      windowsCheck: unexpectedCheck,
      after: (ms, fn) => {
        timedOutWaits.push(ms);
        if (ms === PUSH_MS) {
          timeOutPush = fn;
          return () => {};
        }
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
    });
    assert.equal(timedOutResult.status, "unreadable");
    assert.match(timedOutResult.reason, /did not finish within/);
    assert.equal(timedOutWaits.filter((ms) => ms === PUSH_MS).length, 1);
    assert.ok(
      timedOutWaits.length > 1,
      "a timed-out push must be followed by the cleanup of its ref",
    );
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-win-check"), "");
  } finally {
    await signals.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("land re-runs Windows check under the turn after an under-turn rebase and refuses push if the rebased tree fails on Windows", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    const racer = clone("racer");
    const firstBase = git(origin, "rev-parse", "main");
    commit(lander, "mine.txt");
    let racedBase = null;
    const underTurnStarted = Promise.withResolvers();
    let underTurnStopped = false;
    const winCalls = [];
    const result = await land({
      cwd: lander,
      remote: origin,
      check: async (turn, _base, _budget, _directory, signal) => {
        if (turn === null && !racedBase) {
          // Move main while lander is about to acquire the turn so it must rebase under the turn.
          commit(racer, "raced.txt");
          racedBase = git(racer, "rev-parse", "HEAD");
          git(racer, "push", "-q", "origin", "HEAD:main");
        }
        if (turn !== null) {
          underTurnStarted.resolve();
          await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
          assert.ok(
            git(origin, "rev-parse", LEASE_REF),
            "the local check must drain under the turn",
          );
          underTurnStopped = true;
          return false;
        }
        return true;
      },
      windowsCheck: async ({ commit: checkedCommit, base: checkedBase, ref }) => {
        winCalls.push({
          commit: checkedCommit,
          base: checkedBase,
          refPresent: git(origin, "rev-parse", ref) === checkedCommit,
        });
        if (checkedBase === firstBase) {
          return { status: "passed", url: "https://github.com/example/app/actions/runs/101" };
        }
        await underTurnStarted.promise;
        return {
          status: "failed",
          url: "https://github.com/example/app/actions/runs/102",
          conclusion: "failure",
          failures: ["rebased tree failed on Windows"],
        };
      },
    });
    assert.equal(result.status, "windows-check-failed");
    assert.equal(underTurnStopped, true);
    assert.equal(
      winCalls.length,
      2,
      "must re-run Windows check for the new rebased tree under the turn",
    );
    assert.equal(winCalls[1].base, racedBase);
    assert.equal(winCalls[1].refPresent, true);
    assert.notEqual(winCalls[1].commit, winCalls[0].commit);
    assert.equal(
      git(origin, "rev-parse", "main"),
      racedBase,
      "failing under-turn Windows check must refuse push",
    );
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-win-check"), "");
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// AB#8925: the lease lasts as long as the slower under-turn check, not the sum of both.
test("under the turn the local and Windows checks both start before either finishes, and a local failure cancels Windows", async () => {
  for (const localPasses of [true, false]) {
    const { root, origin, git, clone, commit } = setup();
    try {
      const lander = clone("lander");
      const racer = clone("racer");
      commit(lander, "mine.txt");
      let raced = false;
      const firstBase = git(origin, "rev-parse", "main");
      const localStarted = Promise.withResolvers();
      const windowsStarted = Promise.withResolvers();
      let windowsAborted = false;
      const result = await land({
        cwd: lander,
        remote: origin,
        check: async (turn) => {
          if (turn === null) {
            if (!raced) {
              raced = true;
              commit(racer, "raced.txt");
              git(racer, "push", "-q", "origin", "HEAD:main");
            }
            return true;
          }
          localStarted.resolve();
          await windowsStarted.promise;
          return localPasses;
        },
        windowsCheck: async ({ base, signal }) => {
          if (base === firstBase) return { status: "passed", url: null };
          windowsStarted.resolve();
          await localStarted.promise;
          if (localPasses) return { status: "passed", url: null };
          await new Promise((resolve) => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener("abort", resolve, { once: true });
          });
          windowsAborted = true;
          return { status: "aborted", url: null };
        },
      });
      if (localPasses) {
        assert.equal(result.status, "landed");
      } else {
        assert.equal(result.status, "check-failed");
        assert.equal(windowsAborted, true, "a failed local check must cancel the Windows run");
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});
