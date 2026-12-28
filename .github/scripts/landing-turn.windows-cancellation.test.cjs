const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");

const {
  testing: { acquireCheckoutSlot },
} = require("./landing-turn.cjs");
const { land } = require("./landing-turn.api.testkit.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");
const { WindowsRunUnwanted } = require("./windows-check.cjs");

test("a failed or rejected pre-turn Windows check stops the local check before releasing its checkout", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    const base = git(origin, "rev-parse", "main");
    commit(lander, "feature.txt");
    const windowsFailure = {
      status: "failed",
      url: "https://github.com/example/app/actions/runs/99",
      observations: [{ name: "test (3 files)", outcome: "FAIL", classification: "unquarantined" }],
    };
    const rejection = new Error("Windows dispatch rejected");
    const acquire = (waitSlot) =>
      acquireCheckoutSlot({ cwd: lander, role: "preWait", warmLimit: 1, waitSlot });
    for (const rejects of [false, true]) {
      const localStarted = Promise.withResolvers();
      let localStopped = false;
      const landing = land({
        cwd: lander,
        remote: origin,
        warmLimit: 1,
        check: async (_turn, _base, _budget, _directory, signal) => {
          localStarted.resolve();
          assert.ok(signal, "the running local check must be cancellable");
          await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
          const held = new Error("checkout is still held");
          await assert.rejects(async () => {
            const slot = await acquire(() => {
              throw held;
            });
            slot.release();
          }, held);
          localStopped = true;
          return false;
        },
        windowsCheck: async () => {
          await localStarted.promise;
          if (rejects) throw rejection;
          return windowsFailure;
        },
      });

      if (rejects) {
        await assert.rejects(landing, rejection);
      } else {
        const result = await landing;
        assert.equal(result.status, "windows-check-failed");
        assert.deepEqual(result.windowsCheck, windowsFailure);
      }
      assert.equal(localStopped, true);
      assert.equal(git(origin, "rev-parse", "main"), base);
      assert.equal(git(origin, "for-each-ref", "refs/heads/landing-win-check"), "");
      assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
      const nextSlot = await acquire(() =>
        assert.fail("the cancelled check still holds the checkout"),
      );
      nextSlot.release();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an unreadable pre-turn Windows plan skips the local check", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    const base = git(origin, "rev-parse", "main");
    commit(lander, "feature.txt");
    git(
      lander,
      "remote",
      "set-url",
      "--add",
      "--push",
      "origin",
      "https://github.com/example/one.git",
    );
    git(
      lander,
      "remote",
      "set-url",
      "--add",
      "--push",
      "origin",
      "https://github.com/example/two.git",
    );
    const result = await land({
      cwd: lander,
      remote: "origin",
      platform: "linux",
      check: () => assert.fail("the Windows plan already refused the push"),
    });
    assert.equal(result.status, "windows-check-failed");
    assert.equal(result.windowsCheck.status, "unreadable");
    assert.match(result.windowsCheck.reason, /pushes to several GitHub repositories/);
    assert.equal(git(origin, "rev-parse", "main"), base);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing preserves an offline warm checkout with an ambiguous initialization lock", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    commit(lander, "feature.txt");
    const slot = await acquireCheckoutSlot({ cwd: lander, role: "preWait", warmLimit: 1 });
    const { directory } = slot;
    try {
      git(lander, "worktree", "add", "--detach", directory, "HEAD");
      git(lander, "worktree", "lock", "--reason", "initializing", directory);
      fs.rmSync(directory, { recursive: true, force: true });
    } finally {
      slot.release();
    }

    const options = { cwd: lander, remote: origin, check: () => true };
    await assert.rejects(land({ ...options, warmLimit: 1 }), /locked initializing/);
    const result = await land({ ...options, warmLimit: 2 });
    assert.equal(fs.existsSync(directory), false);
    assert.match(git(lander, "worktree", "list", "--porcelain"), /^locked initializing$/m);
    assert.equal(result.status, "landed");
    assert.equal(git(origin, "rev-parse", "main"), git(lander, "rev-parse", "HEAD"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a failed local check before or under the turn asks its Windows check to cancel the run", async () => {
  for (const stage of ["preWait", "underTurn"]) {
    const { root, origin, git, clone, commit } = setup();
    try {
      const lander = clone("lander");
      const racer = clone("racer");
      commit(lander, "mine.txt");
      const firstBase = git(origin, "rev-parse", "main");
      let raced = false;
      const reasons = [];
      // A local check that fails before the temporary ref is pushed stops the Windows check before it dispatches.
      const windowsStarted = Promise.withResolvers();
      const result = await land({
        cwd: lander,
        remote: origin,
        check: async (turn) => {
          if (turn === null && stage === "underTurn") {
            if (!raced) {
              raced = true;
              commit(racer, "raced.txt");
              git(racer, "push", "-q", "origin", "HEAD:main");
            }
            return true;
          }
          await windowsStarted.promise;
          return false;
        },
        windowsCheck: async ({ base, signal }) => {
          if (stage === "underTurn" && base === firstBase) return { status: "passed", url: null };
          windowsStarted.resolve();
          await new Promise((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", resolve, { once: true });
          });
          reasons.push(signal.reason);
          // A cancel GitHub refused leaves the landing's own result as it was.
          return {
            status: "aborted",
            url: null,
            reason: "Windows check aborted.",
            cancel: "refused",
          };
        },
      });
      assert.equal(result.status, "check-failed", stage);
      assert.equal(reasons.length, 1, stage);
      assert.ok(reasons[0] instanceof WindowsRunUnwanted, `${stage}: ${reasons[0]}`);
      assert.equal(git(origin, "for-each-ref", "refs/heads/landing-win-check"), "");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a Windows check stopped for any reason other than a failed local check is not asked to cancel", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    commit(lander, "mine.txt");
    let reason = null;
    const result = await land({
      cwd: lander,
      remote: origin,
      check: () => true,
      windowsCheck: async ({ signal }) => {
        signal.addEventListener("abort", () => {
          reason = signal.reason;
        });
        return { status: "passed", url: null };
      },
    });
    assert.equal(result.status, "landed");
    assert.ok(!(reason instanceof WindowsRunUnwanted), String(reason));
    assert.equal(git(origin, "rev-parse", "main"), git(lander, "rev-parse", "HEAD"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a Windows check stopped mid-run because finalize refused the commit is not asked to cancel", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    const racer = clone("racer");
    commit(lander, "mine.txt");
    const firstBase = git(origin, "rev-parse", "main");
    let raced = false;
    const reasons = [];
    const windowsStarted = Promise.withResolvers();
    const result = await land({
      cwd: lander,
      remote: origin,
      check: async (turn) => {
        if (turn === null && !raced) {
          raced = true;
          commit(racer, "raced.txt");
          git(racer, "push", "-q", "origin", "HEAD:main");
        }
        return true;
      },
      finalize: async () => {
        await windowsStarted.promise;
        return false;
      },
      windowsCheck: async ({ base, signal }) => {
        if (base === firstBase) return { status: "passed", url: null };
        windowsStarted.resolve();
        await new Promise((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", resolve, { once: true });
        });
        reasons.push(signal.reason);
        return { status: "aborted", url: null, reason: "Windows check aborted." };
      },
    });
    assert.equal(result.status, "finalize-failed");
    assert.equal(reasons.length, 1);
    assert.ok(!(reasons[0] instanceof WindowsRunUnwanted), String(reasons[0]));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
