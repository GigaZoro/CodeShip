const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  TURN_MAX_MS,
  testing: { acquireCheckoutSlot, removeCheckout, runInCheckoutSlot, withPrivateCheckout },
} = require("./landing-turn.cjs");
const { checkoutFixture } = require("./landing-turn.repo.testkit.cjs");
const { POSIX_ONLY } = require("./landing-turn.env.testkit.cjs");

// What a landing's checkout removal deletes, what it must keep, and how a cancelled rebuild ends.

/** A second checkout of the clone, and an empty folder at `target`. */
function otherCheckout({ root, dir, git, first }, target) {
  const other = path.join(root, "other");
  git(dir, "worktree", "add", "-q", "--detach", other, first);
  fs.mkdirSync(target);
  return other;
}

// Nothing here may be deleted: Git refused these while it still deleted the files itself, or never wrote them.
// Only a privileged process links a file on Windows, but any process makes a junction there.
for (const [replacement, put, options = {}] of [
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
  [
    "a link to another checkout's .git",
    (fixture, target) => {
      const other = otherCheckout(fixture, target);
      fs.symlinkSync(path.join(other, ".git"), path.join(target, ".git"), "file");
    },
    POSIX_ONLY,
  ],
  [
    "a .git that another checkout links to",
    (fixture, target) => {
      const other = otherCheckout(fixture, target);
      fs.renameSync(path.join(other, ".git"), path.join(target, ".git"));
      fs.symlinkSync(path.join(target, ".git"), path.join(other, ".git"), "file");
    },
    POSIX_ONLY,
  ],
  [
    "a .git link that leads nowhere",
    ({ root }, target) => {
      fs.mkdirSync(target);
      fs.symlinkSync(path.join(root, "gone"), path.join(target, ".git"), "junction");
    },
  ],
]) {
  test(`checkout removal keeps ${replacement} put at a registered path`, options, async (t) => {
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

for (const slot of ["private", "extra"]) {
  for (const registered of [true, false]) {
    test(`interrupted ${slot} cleanup keeps a replacement repository (registered: ${registered})`, async (t) => {
      const { root, dir, git, first } = checkoutFixture();
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const target = path.join(root, `${slot}-${randomUUID()}`);
      if (registered) {
        git(dir, "worktree", "add", "-q", "--detach", target, first);
        fs.rmSync(target, { recursive: true });
      }
      git(root, "init", "-q", target);
      fs.writeFileSync(path.join(target, "kept.txt"), "kept");
      await assert.rejects(
        removeCheckout(dir, target, { allowIncompletePrivate: true }),
        /not this clone's checkout/,
      );
      assert.equal(fs.readFileSync(path.join(target, "kept.txt"), "utf8"), "kept");
      if (registered) assert.ok(git(dir, "worktree", "list").includes(path.basename(target)));
    });
  }
}

for (const slot of ["private", "extra", "warm"]) {
  for (const registered of [true, false]) {
    test(`${slot} cleanup keeps a replacement bare repository (registered: ${registered})`, async (t) => {
      const { root, dir, origin, git, first } = checkoutFixture();
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const target = path.join(root, slot === "warm" ? "0" : `${slot}-${randomUUID()}`);
      if (registered) {
        git(dir, "worktree", "add", "-q", "--detach", target, first);
        fs.rmSync(target, { recursive: true });
      }
      git(root, "clone", "-q", "--bare", origin, target);
      git(target, "tag", "-a", "only-copy", "-m", "only copy", "HEAD");
      const before = git(dir, "worktree", "list", "--porcelain");
      await assert.rejects(
        removeCheckout(dir, target, { allowIncompletePrivate: slot === "private" }),
        /not this clone's checkout/,
      );
      assert.equal(git(target, "tag", "--list"), "only-copy");
      assert.equal(git(dir, "worktree", "list", "--porcelain"), before);
    });
  }
}

test("a sweep finishes a private add interrupted before checkout", async (t) => {
  const { root, dir, git, first, listed } = checkoutFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, `private-${randomUUID()}`);
  git(dir, "worktree", "add", "-q", "--detach", "--no-checkout", target, first);
  git(dir, "worktree", "lock", "--reason", "initializing", target);
  assert.deepEqual(fs.readdirSync(target), [".git"]);
  await assert.rejects(removeCheckout(dir, target), /locked initializing/);
  const note = path.join(target, "note");
  fs.writeFileSync(note, "private");
  await assert.rejects(
    removeCheckout(dir, target, { allowIncompletePrivate: true }),
    /locked initializing/,
  );
  assert.equal(fs.readFileSync(note, "utf8"), "private");
  fs.unlinkSync(note);
  await removeCheckout(dir, target, { allowIncompletePrivate: true });
  assert.equal(fs.existsSync(target), false);
  assert.equal(listed().includes(target), false);
});

test("a sweep keeps a populated private checkout even when its lock says initializing", async (t) => {
  const { root, dir, git, first } = checkoutFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, `private-${randomUUID()}`);
  git(dir, "worktree", "add", "-q", "--detach", target, first);
  git(dir, "worktree", "lock", "--reason", "initializing", target);
  const before = git(dir, "worktree", "list", "--porcelain");
  await assert.rejects(
    removeCheckout(dir, target, { allowIncompletePrivate: true }),
    /locked initializing/,
  );
  assert.equal(fs.existsSync(path.join(target, "package.json")), true);
  assert.equal(git(dir, "worktree", "list", "--porcelain"), before);
});

for (const protection of ["locked", "on a branch"]) {
  const locked = protection === "locked";
  const refusal = locked ? /locked offline/ : /registration changed/;
  const protect = ({ git, dir }, target) => {
    if (locked) git(dir, "worktree", "lock", "--reason", "offline", target);
    else git(target, "checkout", "-qb", "mine");
    fs.writeFileSync(path.join(target, "base.txt"), "kept");
  };

  for (const slot of ["extra", "private", "warm"]) {
    test(`${slot} cleanup keeps a checkout that is ${protection}`, async (t) => {
      const fixture = checkoutFixture();
      const { root, dir, first, git } = fixture;
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const target = path.join(root, slot === "warm" ? "0" : `${slot}-${randomUUID()}`);
      git(dir, "worktree", "add", "-q", "--detach", target, first);
      protect(fixture, target);
      const before = git(dir, "worktree", "list", "--porcelain");
      await assert.rejects(removeCheckout(dir, target, { allowIncompletePrivate: true }), refusal);
      assert.equal(fs.readFileSync(path.join(target, "base.txt"), "utf8"), "kept");
      assert.equal(git(dir, "worktree", "list", "--porcelain"), before);
    });
  }

  test(`reuse keeps a checkout that is ${protection} after slot acquisition`, async (t) => {
    const fixture = checkoutFixture();
    const { root, dir, git, first, second } = fixture;
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const slot = await acquireCheckoutSlot({ cwd: dir, warmLimit: 1 });
    try {
      git(dir, "worktree", "add", "-q", "--detach", slot.directory, first);
      protect(fixture, slot.directory);
      await assert.rejects(
        runInCheckoutSlot(slot, second, () => assert.fail("ran a check in a protected checkout")),
        refusal,
      );
      assert.equal(fs.readFileSync(path.join(slot.directory, "base.txt"), "utf8"), "kept");
      assert.equal(git(slot.directory, "rev-parse", "HEAD"), first);
    } finally {
      slot.release();
    }
    const next = await acquireCheckoutSlot({ cwd: dir, role: "underTurn", warmLimit: 2 });
    try {
      assert.equal(next.index, 1);
    } finally {
      next.release();
    }
  });
}

test("warm cleanup keeps a pruned checkout from another clone with the same slot name", async (t) => {
  const { root, dir, clone, git } = checkoutFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, "0");
  git(clone("other"), "worktree", "add", "-q", "--detach", target, "HEAD");
  const admin = git(target, "rev-parse", "--absolute-git-dir");
  fs.rmSync(admin, { recursive: true });
  await assert.rejects(removeCheckout(dir, target), /not this clone's checkout/);
  assert.equal(fs.readFileSync(path.join(target, "base.txt"), "utf8").trim(), "base");
});

test("checkout removal drops the registration of a checkout whose whole parent folder is gone", async (t) => {
  const { root, dir, git, first } = checkoutFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, "pool", "0");
  git(dir, "worktree", "add", "-q", "--detach", target, first);
  fs.rmSync(path.dirname(target), { recursive: true });
  await removeCheckout(dir, target);
  assert.doesNotMatch(git(dir, "worktree", "list"), /pool/);
});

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
