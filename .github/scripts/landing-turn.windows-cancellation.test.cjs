const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");

const {
  land,
  testing: { acquireCheckoutSlot },
} = require("./landing-turn.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");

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

test("a landing recovers a warm checkout left locked by an interrupted add", async () => {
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

    const result = await land({ cwd: lander, remote: origin, warmLimit: 1, check: () => true });
    assert.equal(result.status, "landed");
    assert.equal(git(origin, "rev-parse", "main"), git(lander, "rev-parse", "HEAD"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
