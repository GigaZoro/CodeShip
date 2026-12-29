const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  TURN_MAX_MS,
  testing: { removeCheckout, withPrivateCheckout },
} = require("./landing-turn.cjs");
const { checkoutFixture } = require("./landing-turn.repo.testkit.cjs");

// What a landing's checkout removal deletes, what it must keep, and how a cancelled rebuild ends.

// Git refused each of these while it still deleted the files itself.
for (const [replacement, put] of [
  ["an independent repository", ({ root, git }, target) => git(root, "init", "-q", target)],
  [
    "another clone's checkout",
    ({ clone, git }, target) =>
      git(clone("other"), "worktree", "add", "-q", "--detach", target, "HEAD"),
  ],
  [
    "a checkout registered at another path",
    ({ root, dir, git, first }, target) => {
      const moved = path.join(root, "moved");
      git(dir, "worktree", "add", "-q", "--detach", moved, first);
      fs.renameSync(moved, target);
    },
  ],
]) {
  test(`checkout removal keeps ${replacement} put at a registered path`, async (t) => {
    const fixture = checkoutFixture();
    const { root, dir, git, first } = fixture;
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const target = path.join(root, "0");
    git(dir, "worktree", "add", "-q", "--detach", target, first);
    fs.rmSync(target, { recursive: true });
    put(fixture, target);
    fs.writeFileSync(path.join(target, "kept.txt"), "kept");
    await assert.rejects(removeCheckout(dir, target), /not this clone's checkout/);
    assert.equal(fs.readFileSync(path.join(target, "kept.txt"), "utf8"), "kept");
  });
}

test("the legacy sweep keeps a clone whose own folder is named like an old temp checkout", async (t) => {
  const { root, dir, git, first, second } = checkoutFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const named = path.join(root, `t3-landing-${randomUUID()}`);
  fs.renameSync(dir, named);
  const now = fs.statSync(path.join(named, ".git")).mtimeMs + TURN_MAX_MS * 2;
  await withPrivateCheckout({ cwd: named, commit: first, warmLimit: 1, now: () => now }, () => {});
  assert.equal(git(named, "rev-parse", "HEAD"), second);
});

/** Leaves warm slot 0 dirty, as a landing whose check was stopped does, after `prepare` filled its checkout. */
async function stoppedWarmCheckout(cwd, commit, prepare = () => {}) {
  const controller = new AbortController();
  let stopped;
  await withPrivateCheckout(
    { cwd, commit, warmLimit: 1, signal: controller.signal },
    (directory) => {
      prepare(directory);
      stopped = directory;
      controller.abort();
    },
  );
  assert.ok(fs.existsSync(path.join(stopped, ".git")));
  assert.ok(fs.existsSync(`${stopped}.dirty`));
  return stopped;
}

test("a stopped warm checkout is rebuilt past the folder links in it, and what they point at outside is kept", async (t) => {
  const { root, dir, first } = checkoutFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "kept.txt"), "kept");
  const stopped = await stoppedWarmCheckout(dir, first, (directory) => {
    const modules = path.join(directory, "node_modules");
    fs.mkdirSync(path.join(modules, "a"), { recursive: true });
    fs.writeFileSync(path.join(modules, "a", "index.js"), "");
    fs.mkdirSync(path.join(modules, "b"));
    // Deleting in name order removes the first link's target before the link, as in every pnpm install.
    fs.symlinkSync(path.join(modules, "a"), path.join(modules, "b", "inside"), "junction");
    fs.symlinkSync(outside, path.join(modules, "b", "outside"), "junction");
  });
  await withPrivateCheckout({ cwd: dir, commit: first, warmLimit: 1 }, (directory, { reused }) => {
    assert.equal(directory, stopped);
    assert.equal(reused, false);
    assert.equal(fs.existsSync(path.join(directory, "node_modules")), false);
    assert.ok(fs.existsSync(path.join(directory, "base.txt")));
  });
  assert.equal(fs.readFileSync(path.join(outside, "kept.txt"), "utf8"), "kept");
});

for (const [call, step] of [
  [1, "lists the registrations"],
  [2, "drops the registration"],
]) {
  test(`a rebuild cancelled while Git ${step} ends without an error, and the next landing rebuilds`, async (t) => {
    const { root, dir, first } = checkoutFixture();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const stopped = await stoppedWarmCheckout(dir, first);
    const controller = new AbortController();
    const { signal } = controller;
    // Each Git call listens for the abort once it runs, so this cancels the rebuild in its chosen call.
    let calls = 0;
    signal.addEventListener = (...listener) => {
      EventTarget.prototype.addEventListener.apply(signal, listener);
      calls += 1;
      if (calls === call) controller.abort();
    };
    await withPrivateCheckout({ cwd: dir, commit: first, warmLimit: 1, signal }, () =>
      assert.fail("a cancelled rebuild ran its check"),
    );
    assert.equal(calls, call);
    assert.ok(fs.existsSync(`${stopped}.dirty`));
    await withPrivateCheckout(
      { cwd: dir, commit: first, warmLimit: 1 },
      (directory, { reused }) => {
        assert.equal(directory, stopped);
        assert.equal(reused, false);
        assert.ok(fs.existsSync(path.join(directory, "base.txt")));
      },
    );
  });
}
