const assert = require("node:assert/strict");
const { test } = require("node:test");
const { execFileSync, spawn, spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const {
  overlappingWorktrees,
  testing: { lockFile, rebaseOnto, sweepCheckouts, withPrivateCheckout },
} = require("./landing-turn.cjs");
const { land, main, pushChecked } = require("./landing-turn.api.testkit.cjs");
const { checkoutFixture, setup } = require("./landing-turn.repo.testkit.cjs");
const { watchPushRecord } = require("./landing-turn.records.testkit.cjs");
const { GIT_OUTPUT_MAX_BYTES } = require("./git-history.cjs");

test("a push of a commit checked elsewhere lands that commit while its record shows the push, and stops when its checkout left it", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const sync = clone("sync");
    commit(sync, "synced.txt");
    const checked = git(sync, "rev-parse", "HEAD");
    const main = git(sync, "rev-parse", "HEAD~1");
    // The checked tree on main's commit, so a pass for the checked tree covers it too.
    const sibling = git(sync, "commit-tree", "HEAD^{tree}", "-p", main, "-m", "sibling");
    const push = () => pushChecked({ cwd: sync, remote: origin, head: checked });
    // Git hands pre-push each ref as `<source> <sha> <destination> <sha>`: a source of `HEAD` would push
    // whatever the checkout is on when git reads it, after the check above.
    const hooks = path.join(root, "sync-hooks");
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, "pre-push"), "#!/bin/sh\ncat >> ../pre-push.txt\n", {
      mode: 0o755,
    });
    git(sync, "config", "core.hooksPath", hooks);
    git(sync, "reset", "-q", "--hard", sibling);
    await assert.rejects(push, /the checkout moved off/);
    assert.equal(git(origin, "rev-parse", "main"), main);
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
    git(sync, "reset", "-q", "--hard", checked);
    const pushRecord = watchPushRecord(git, origin, sync);
    // Once main took the push, a record the lander cannot write must not turn the landing into a failure.
    const rename = fs.renameSync;
    t.mock.method(fs, "renameSync", (from, to) => {
      if (fs.existsSync(to) && JSON.parse(fs.readFileSync(to, "utf8")).pushing) {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return rename(from, to);
    });
    await push();
    t.mock.restoreAll();
    assert.deepEqual(
      [
        git(origin, "rev-parse", "main"),
        pushRecord().pushing,
        fs.readdirSync(path.join(sync, ".git", "landing-turn")),
      ],
      [checked, true, []],
    );
    const pushedToMain = fs
      .readFileSync(path.join(root, "pre-push.txt"), "utf8")
      .split("\n")
      .map((line) => line.split(" "))
      .filter((fields) => fields[2] === "refs/heads/main");
    assert.deepEqual(
      pushedToMain.map((fields) => fields[0]),
      [checked],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a replace ref cannot make main look contained in a commit that does not hold it", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    commit(lander, "mine.txt");
    const mover = clone("mover");
    commit(mover, "newer.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    const newer = git(mover, "rev-parse", "HEAD");
    // A commit with HEAD's tree on top of main's newer commit, shown in HEAD's place.
    git(lander, "fetch", "-q", "origin");
    const fake = git(lander, "commit-tree", "HEAD^{tree}", "-p", newer, "-m", "fake");
    git(lander, "replace", "HEAD", fake);
    assert.equal(git(lander, "merge-base", "--is-ancestor", newer, "HEAD"), "");

    const rebased = await land({ cwd: lander, remote: origin, check: () => true });
    assert.equal(rebased.status, "rebased");
    const result = await land({ cwd: lander, remote: origin, rebased, check: () => true });

    assert.equal(result.status, "landed");
    assert.equal(git(origin, "merge-base", "--is-ancestor", newer, "main") ?? "", "");
    assert.equal(git(origin, "show", "main:newer.txt"), "newer.txt");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a command given an argument it does not take is refused before it takes the turn or pushes", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    const main_ = git(origin, "rev-parse", "main");
    const errors = [];
    t.mock.method(console, "error", (line) => errors.push(line));
    // `land` first: a mistyped flag there once started a real landing. `verify` would wait on stdin.
    const refused = [
      ["land", "--quick-precheck"],
      ["land", "--finalize"],
      ["land", "--finalize", ""],
      ["land", "--finalize", "echo ok", "extra"],
      ["push"],
      ["push", "HEAD"],
      ["precheck"],
      [],
      ["verify"],
    ];
    for (const argv of [
      ...refused,
      ["push", git(dir, "rev-parse", "HEAD"), "extra"],
      ["verify", "origin", "extra"],
    ]) {
      assert.equal(await main(argv, { cwd: dir }), 2, JSON.stringify(argv));
    }
    assert.deepEqual(
      errors,
      Array(11).fill(
        "usage: landing-turn.cjs land | land-rebased --base <sha> --head <sha> | push <commit> | holder | verify <remote> | merge-budget <base> <ours> <theirs> | land [--remote <host[,...]>] [--remote-dir <path>] [--local] [--finalize <command>]",
      ),
    );
    assert.equal(git(origin, "rev-parse", "main"), main_);
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("two processes cannot spend the same free space and exit releases the claim", async () => {
  const { root } = setup();
  try {
    const helper = require.resolve("../../packages/shared/src/workspaceCapacity.ts");
    const { claimWorkspaceCapacity } = require(helper);
    const folder = path.join(root, "claims");
    const demands = [{ id: "shared", freeBytes: 8, peakBytes: 4, rollbackBytes: 1 }];
    const contender = () =>
      execFileSync(
        process.execPath,
        [
          "-e",
          `
        const { claimWorkspaceCapacity } = require(${JSON.stringify(helper)});
        claimWorkspaceCapacity(${JSON.stringify(demands)}, new Map(), ${JSON.stringify(folder)}, new Map())
          .then((low) => process.stdout.write(low ? "held" : "admitted"));
      `,
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
    const claims = new Map();
    assert.equal(await claimWorkspaceCapacity(demands, claims, folder, new Map()), null);
    try {
      assert.equal(contender(), "held");
    } finally {
      await Promise.all(Array.from(claims.values(), (claim) => claim.release()));
    }
    assert.equal(contender(), "admitted");
    assert.equal(contender(), "admitted");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("simultaneous landings keep private installs only until their own last use", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const first = clone("first");
    const second = path.join(root, "second");
    git(first, "worktree", "add", "-q", "-b", "second", second, "origin/main");
    fs.writeFileSync(path.join(first, "package.json"), "{}\n");
    commit(first, "first.txt");
    commit(second, "second.txt");
    const firstHead = git(first, "rev-parse", "HEAD");
    const secondHead = git(second, "rev-parse", "HEAD");
    const marker = (directory) => path.join(directory, "node_modules", "owner");
    const install = (directory, owner) => {
      fs.mkdirSync(path.dirname(marker(directory)), { recursive: true });
      fs.writeFileSync(marker(directory), owner);
    };
    const options = { remote: origin, warmLimit: 2 };
    let firstInstall;
    let secondInstall;
    const failed = await land({
      ...options,
      cwd: first,
      check: async (_turn, _base, _budget, directory) => {
        firstInstall = directory;
        install(directory, "first");
        const other = await land({
          ...options,
          cwd: second,
          check: (_turn, _base, _budget, otherDirectory) => {
            secondInstall = otherDirectory;
            assert.notEqual(otherDirectory, directory);
            install(otherDirectory, "second");
            return false;
          },
        });
        assert.equal(other.status, "check-failed");
        assert.equal(fs.readFileSync(marker(directory), "utf8"), "first");
        assert.equal(fs.existsSync(secondInstall), false);
        return false;
      },
    });
    assert.equal(failed.status, "check-failed");
    assert.equal(fs.existsSync(firstInstall), false);
    let retryInstall;
    const retry = await land({
      ...options,
      cwd: first,
      check: (_turn, _base, _budget, directory) => {
        retryInstall = directory;
        assert.equal(fs.existsSync(marker(directory)), false);
        install(directory, "retry");
        return true;
      },
      finalize: ({ directory }) => {
        assert.equal(fs.readFileSync(marker(directory), "utf8"), "retry");
        return true;
      },
    });
    assert.equal(retry.status, "landed");
    assert.equal(fs.existsSync(retryInstall), false);
    assert.equal(git(first, "rev-parse", "HEAD"), firstHead);
    assert.equal(git(second, "rev-parse", "HEAD"), secondHead);
    assert.equal(git(first, "status", "--porcelain"), "");
    assert.equal(git(second, "status", "--porcelain"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing without space for its writes ends before taking a turn", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    const main_ = git(origin, "rev-parse", "main");
    const errors = [];
    const logs = [];
    t.mock.method(console, "error", (line) => errors.push(line));
    t.mock.method(console, "log", (line) => logs.push(line));
    // The clone has room; the cache folder the warm checkouts go in, not yet made, is on a nearly full volume.
    const cache = path.join(root, "cache");
    fs.mkdirSync(cache);
    const onCache = (folder) => !path.relative(cache, folder).startsWith("..");
    const statfs = (folder) => ({ bavail: onCache(folder) ? 1 : 50 * 1024 ** 2, bsize: 1024 });
    const cacheBefore = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = cache;
    let code;
    try {
      code = await main(["land", "--local"], {
        cwd: dir,
        statfs,
        check: () => assert.fail("a landing without the space to finish must not start its check"),
      });
    } finally {
      if (cacheBefore === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = cacheBefore;
    }

    assert.equal(code, 1);
    assert.ok(errors.some((line) => line.includes(cache) && line.includes("rollback")));
    const refusal = JSON.parse(logs.at(-1));
    assert.equal(refusal.status, "low-disk");
    assert.ok(onCache(refusal.folder));
    assert.equal(refusal.freeBytes, 1024);
    assert.ok(refusal.requiredBytes > refusal.freeBytes);
    assert.equal(git(origin, "rev-parse", "main"), main_);
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing short of space removes checkouts of ended landings before it gives up", async () => {
  const { root, origin, git, dir, poolFolder } = checkoutFixture();
  const folder = poolFolder();
  const [ended, running] = [1, 2].map(() => path.join(folder, `extra-${randomUUID()}`));
  let live;
  try {
    fs.mkdirSync(folder, { recursive: true });
    for (const checkout of [ended, running])
      git(dir, "worktree", "add", "-q", "--detach", checkout, "HEAD");
    live = lockFile(`${running}.lock`);
    const statfs = () => ({ bavail: fs.existsSync(ended) ? 1 : 50 * 1024 ** 2, bsize: 1024 });

    const result = await land({
      cwd: dir,
      remote: origin,
      statfs,
      check: () => true,
      report: () => {},
    });

    assert.equal(result.status, "landed");
    assert.equal(fs.existsSync(ended), false);
    assert.equal(fs.existsSync(running), true);
  } finally {
    live?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing from a partial clone that lacks file versions reserves its space without them", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  try {
    git(origin, "config", "uploadpack.allowFilter", "true");
    const seed = clone("history");
    commit(seed, "elsewhere.txt");
    git(seed, "push", "-q", "origin", "HEAD:main");
    const lander = path.join(root, "lander");
    const url = pathToFileURL(origin).href;
    git(root, "clone", "-q", "--filter=blob:none", "--no-checkout", url, lander);
    git(lander, "sparse-checkout", "set", "--no-cone", "/*", "!/elsewhere.txt");
    git(lander, "checkout", "-q", "main");
    commit(lander, "change.txt");
    // The file itself, without its version in the clone: Git then no longer counts it as left out.
    fs.copyFileSync(path.join(seed, "elsewhere.txt"), path.join(lander, "elsewhere.txt"));
    const sizes = spawnSync(
      "git",
      ["-C", lander, "ls-tree", "-r", "--format=%(objectsize)", "HEAD"],
      {
        env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
      },
    );
    assert.notEqual(sizes.status, 0, "the clone lacks a file version of its own commit");
    const output = [];
    for (const method of ["error", "log"])
      t.mock.method(console, method, (line) => output.push(line));

    const statfs = () => ({ bavail: 50 * 1024 ** 2, bsize: 1024 });
    const code = await main(["land", "--local"], { cwd: lander, statfs, check: () => true });

    assert.equal(code, 0, output.join("\n"));
    assert.equal(git(origin, "rev-parse", "main"), git(lander, "rev-parse", "HEAD"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("`push` reports the commit it names as landed only once main holds it", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const dir = clone("upgrade");
    commit(dir, "upgraded.txt");
    const head = git(dir, "rev-parse", "HEAD");
    const reports = [];
    // What origin's main is when the command reports, so a report ahead of the push shows.
    t.mock.method(console, "log", (line) => reports.push([line, git(origin, "rev-parse", "main")]));

    assert.equal(await main(["push", head], { cwd: dir }), 0);
    assert.deepEqual(reports, [[JSON.stringify({ status: "landed", commit: head }), head]]);
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lander refuses files marked assume-unchanged or skip-worktree, whose edits status does not list", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
      git(dir, "update-index", flag, "base.txt");
      const result = await land({
        cwd: dir,
        remote: origin,
        check: () => assert.fail("checked a tree it cannot push"),
      });
      assert.deepEqual(result, { status: "marked-files", files: ["base.txt"] });
      git(dir, "update-index", flag.replace("--", "--no-"), "base.txt");
    }
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a rebase that conflicts is aborted after the overlap listing, and a worktree in a stopped rebase is refused before the wait", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    fs.writeFileSync(path.join(lander, "base.txt"), "mine\n");
    git(lander, "commit", "-qam", "mine");
    const overlapping = path.join(root, "overlapping");
    git(lander, "worktree", "add", "-q", "-b", "overlapping", overlapping, "origin/main");
    commit(overlapping, "base.txt");
    const mover = clone("mover");
    fs.writeFileSync(path.join(mover, "base.txt"), "theirs\n");
    git(mover, "commit", "-qam", "theirs");
    git(mover, "push", "-q", "origin", "HEAD:main");

    // A conflict is when the listing helps most: it names the work to reconcile with.
    const reports = [];
    const report = (text) => reports.push(text);
    await assert.rejects(
      () => land({ cwd: lander, remote: origin, check: () => true, report }),
      /rebase/,
    );
    assert.equal(reports.length, 1);
    assert.match(reports[0], /overlapping[\s\S]*base\.txt/);
    assert.equal(git(lander, "status", "--porcelain"), "");
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");

    const outcomes = [];
    assert.equal(
      await main(["land", "--local"], {
        cwd: lander,
        terminalOutcome: (status) => outcomes.push(status),
      }),
      1,
    );
    assert.deepEqual(outcomes, ["conflict"]);
    // Stop a rebase by hand: the next landing must not start from it.
    git(lander, "fetch", "-q", "origin");
    spawnSync("git", ["-C", lander, "rebase", "origin/main"], { encoding: "utf8" });
    const stopped = await land({
      cwd: lander,
      remote: origin,
      check: () => assert.fail("checked"),
    });
    assert.equal(stopped.status, "rebase-in-progress");
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a partial clone fetches the file versions its rebase merges before the rebase starts, so the rebase fetches none", async () => {
  const { root, origin, git } = setup();
  try {
    git(origin, "config", "uploadpack.allowFilter", "true");
    const seed = path.join(root, "seed");
    const edit = (dir, file, change, message = file) => {
      const target = path.join(dir, file);
      const lines = fs.existsSync(target)
        ? fs.readFileSync(target, "utf8").split("\n")
        : Array.from({ length: 12 }, (_, line) => `${file} line ${line}`);
      change(lines);
      fs.writeFileSync(target, lines.join("\n"));
      git(dir, "add", file);
      git(dir, "commit", "-qm", message);
    };
    for (const file of ["shared.txt", "reverted.txt", "moved.txt"]) edit(seed, file, () => {});
    git(seed, "push", "-q", "origin", "HEAD:main");

    // The topic is cloned at its tip, so neither the merge base's file versions nor its own earlier ones are here.
    edit(seed, "shared.txt", (lines) => (lines[0] = "topic"));
    edit(seed, "reverted.txt", (lines) => (lines[0] = "topic"), "edit");
    edit(seed, "reverted.txt", (lines) => (lines[0] = "reverted.txt line 0"), "revert");
    edit(seed, "moved.txt", (lines) => (lines[0] = "topic"));
    git(seed, "push", "-q", "origin", "HEAD:topic");
    const lander = path.join(root, "lander");
    git(
      root,
      "clone",
      "-q",
      "--filter=blob:none",
      "--branch",
      "topic",
      pathToFileURL(origin).href,
      lander,
    );
    // An unpushed commit's file version is the lander's alone, so origin refuses a fetch that asks for it.
    edit(lander, "shared.txt", (lines) => (lines[5] = "local"));

    git(seed, "reset", "-q", "--hard", "origin/main");
    // The rebase compares each topic change with main's changes to the same files, so it reads both of main's.
    edit(seed, "shared.txt", (lines) => (lines[10] = "main"));
    edit(seed, "shared.txt", (lines) => (lines[11] = "main"));
    edit(seed, "reverted.txt", (lines) => (lines[11] = "main"));
    git(seed, "mv", "moved.txt", "renamed.txt");
    edit(seed, "renamed.txt", (lines) => (lines[11] = "main"));
    git(seed, "push", "-q", "origin", "HEAD:main");
    git(lander, "fetch", "-q", "origin", "main");
    const base = git(lander, "rev-parse", "origin/main");
    const tip = git(lander, "rev-parse", "HEAD");
    const steps = [];
    const progress = (step) => {
      const present = spawnSync("git", ["-C", lander, "cat-file", "-e", `${base}:shared.txt`]);
      steps.push({ step, head: git(lander, "rev-parse", "HEAD"), fetched: present.status === 0 });
    };

    // A fetch from inside the rebase fails outright, as origin's refusal of a just-merged blob did.
    process.env.GIT_NO_LAZY_FETCH = "1";
    try {
      await rebaseOnto(lander, base, { remote: pathToFileURL(origin).href, progress });
    } finally {
      delete process.env.GIT_NO_LAZY_FETCH;
    }

    // AB#13452: a turn's 30-minute step limit times a slow prefetch apart from the rebase after it.
    assert.deepEqual(steps, [{ step: "rebase", head: tip, fetched: true }]);
    assert.equal(git(lander, "rev-parse", "HEAD~5"), base);
    const lines = (file) => {
      const text = fs.readFileSync(path.join(lander, file), "utf8").split("\n");
      return [text[0], text[5], text[11]];
    };
    assert.deepEqual(lines("shared.txt"), ["topic", "local", "main"]);
    assert.deepEqual(lines("reverted.txt"), ["reverted.txt line 0", "reverted.txt line 5", "main"]);
    assert.deepEqual(lines("renamed.txt"), ["topic", "moved.txt line 5", "main"]);
    assert.equal(fs.existsSync(path.join(lander, "moved.txt")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a partial clone's rebase that merges main's changes into every pick lands without a refused fetch", async () => {
  const { root, origin, git } = setup();
  try {
    git(origin, "config", "uploadpack.allowFilter", "true");
    const seed = path.join(root, "seed");
    // Enough merged blobs per pick that one shares an object folder whose listing git before 2.98 cached before the
    // pick wrote it. Git 2.98 and later pass without the prefetch, whose completeness the test above guards.
    const files = Array.from({ length: 40 }, (_, index) => `notes-${index}.md`);
    const commit = (dir, line, message) => {
      for (const file of files) {
        const target = path.join(dir, file);
        const lines = fs.existsSync(target)
          ? fs.readFileSync(target, "utf8").split("\n")
          : Array.from({ length: 12 }, (_, at) => `${file} line ${at}`);
        if (line !== null) lines[line] = message;
        fs.writeFileSync(target, lines.join("\n"));
      }
      // A file of its own, so the rebase finds no commit of main with the same files to diff against before it picks.
      fs.writeFileSync(path.join(dir, `${message}.txt`), message);
      git(dir, "add", ".");
      git(dir, "commit", "-qm", message);
    };
    commit(seed, null, "notes");
    git(seed, "push", "-q", "origin", "HEAD:main");
    for (let pick = 0; pick < 6; pick++) commit(seed, pick, `topic ${pick}`);
    git(seed, "push", "-q", "origin", "HEAD:topic");
    const lander = path.join(root, "lander");
    const url = pathToFileURL(origin).href;
    git(root, "clone", "-q", "--filter=blob:none", "--branch", "topic", url, lander);
    git(seed, "reset", "-q", "--hard", "origin/main");
    commit(seed, 10, "main 10");
    commit(seed, 11, "main 11");
    git(seed, "push", "-q", "origin", "HEAD:main");
    git(lander, "fetch", "-q", "origin", "main");
    const base = git(lander, "rev-parse", "origin/main");

    // Lazy fetches stay on: origin refuses one that names a merged version, and git then fails for the others it names.
    await rebaseOnto(lander, base, { remote: url });

    assert.equal(git(lander, "rev-parse", "HEAD~6"), base);
    const merged = fs.readFileSync(path.join(lander, "notes-0.md"), "utf8").split("\n");
    assert.deepEqual(
      [merged[0], merged[5], merged[10], merged[11]],
      ["topic 0", "topic 5", "main 10", "main 11"],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("landing compares the last of 257 unmerged saves with or without a checkout", () => {
  const { root, git, clone, commit } = setup();
  try {
    const mine = clone("mine");
    const base = git(mine, "rev-parse", "origin/main");
    const dir = path.join(root, "saved");
    git(mine, "worktree", "add", "-q", "-b", "saved", dir, base);
    commit(dir, "saved-only.txt");
    const unrelated = git(dir, "rev-parse", "HEAD");
    commit(dir, "shared.txt");
    commit(mine, "shared.txt");
    const head = git(dir, "rev-parse", "HEAD");
    const ref = `refs/archive/t3-saved/${"a".repeat(64)}/${head}`;
    git(mine, "update-ref", ref, head);
    execFileSync("git", ["-C", mine, "update-ref", "--stdin"], {
      input: Array.from(
        { length: 256 },
        (_, index) =>
          `create refs/archive/t3-saved/${String(index).padStart(64, "0")}/${unrelated} ${unrelated}\n`,
      ).join(""),
      maxBuffer: GIT_OUTPUT_MAX_BYTES,
    });
    const warnings = [];
    const read = () =>
      overlappingWorktrees({ cwd: mine, base, report: (message) => warnings.push(message) });
    assert.equal(read().length, 1);
    git(mine, "worktree", "remove", dir);
    assert.deepEqual(
      read().map(({ files }) => files),
      [["shared.txt"]],
    );
    git(mine, "update-ref", "-d", ref);
    assert.deepEqual(read(), []);
    assert.deepEqual(warnings, []);
    // Automatic idle saves insert `idle/` before the generation; overlap detection must recognize them too.
    const automaticRef = `refs/archive/t3-saved/idle/${"b".repeat(64)}/${head}`;
    git(mine, "update-ref", automaticRef, head);
    assert.deepEqual(
      read().map(({ files }) => files),
      [["shared.txt"]],
    );
    assert.deepEqual(warnings, []);
    git(mine, "update-ref", "-d", automaticRef);
    git(mine, "update-ref", ref, unrelated);
    read();
    assert.ok(warnings.some((line) => /saved branch/.test(line)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing lists other worktrees with unmerged work on the same files, and none that share nothing", async () => {
  const { root, git, clone, commit } = setup();
  try {
    const mine = clone("mine");
    commit(mine, "shared.txt");
    const base = git(mine, "rev-parse", "origin/main");
    const add = (name, file) => {
      const dir = path.join(root, name);
      git(mine, "worktree", "add", "-q", "-b", name, dir, base);
      commit(dir, file);
    };
    add("overlapping", "shared.txt");
    add("unrelated", "other.txt");
    // A branch with more changed file names than spawnSync's default 1 MiB buffer holds.
    const bulk = path.join(root, "bulk");
    git(mine, "worktree", "add", "--no-checkout", "-q", "-b", "bulk", bulk, base);
    const blob = git(bulk, "rev-parse", base + ":base.txt");
    const names = Array.from({ length: 6000 }, (_, i) => "x".repeat(200) + i);
    assert.ok(Buffer.byteLength(names.join("\n")) > 1024 * 1024);
    const tree = execFileSync("git", ["-C", bulk, "mktree"], {
      input:
        [
          git(bulk, "ls-tree", base),
          ...names.map((name) => "100644 blob " + blob + "\t" + name),
        ].join("\n") + "\n",
      encoding: "utf8",
    }).trim();
    git(bulk, "update-ref", "HEAD", git(bulk, "commit-tree", tree, "-p", base, "-m", "bulk"), base);
    // A landing's checkout is left on the commit it checked, which is no parked work.
    const checked = git(path.join(root, "overlapping"), "rev-parse", "HEAD");
    await withPrivateCheckout({ cwd: mine, commit: checked }, () => {});
    const found = overlappingWorktrees({ cwd: mine, base });
    assert.deepEqual(
      found.map(({ branch, files }) => ({ branch, files })),
      [{ branch: "overlapping", files: ["shared.txt"] }],
    );
    // Git for Windows lists `C:/…`; the landing names the path as the system writes it.
    assert.equal(found[0].worktree, path.join(root, "overlapping"));

    // Main moved, so the landing rebases and lands from a relaunch, which does not list the overlaps again.
    const mover = clone("mover");
    commit(mover, "newer.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    const reports = [];
    const options = {
      cwd: mine,
      remote: "origin",
      check: () => true,
      report: (text) => reports.push(text),
    };
    const rebased = await land(options);
    assert.equal(rebased.status, "rebased");
    assert.equal((await land({ ...options, rebased })).status, "landed");
    assert.equal(reports.length, 1);
    assert.match(reports[0], /overlapping[\s\S]*shared\.txt/);
    assert.doesNotMatch(reports[0], /unrelated/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a watched landing links its receipt to the command without promoting a rebase conflict", () => {
  const { reportRequiredOutcome } = require("./required-operation.cjs");
  const recorded = [];
  const send = (_cmd, _args, opts) => {
    recorded.push(JSON.parse(opts.input));
    return { status: 0 };
  };
  const command = "b".repeat(64);
  try {
    process.env.T3CODE_COMMAND_ATTEMPT = command;
    reportRequiredOutcome("landing", 1, send, { outcome: "conflict" });
    reportRequiredOutcome("landing", 1, send, { outcome: "rebased" });
    reportRequiredOutcome("landing", 1, send, { outcome: "check-failed" });
  } finally {
    delete process.env.T3CODE_COMMAND_ATTEMPT;
  }
  assert.deepEqual(
    recorded.map((r) => [r.attemptId, r.class]),
    [
      ["landing-conflict:" + command, "cancelled"],
      ["landing:" + command, "required_operation_failed"],
    ],
  );
});

function isolatedGateQueue(t) {
  const home = fs.mkdtempSync(process.env.T3CODE_HOME + "-outbox-");
  const old = process.env.T3CODE_HOME;
  process.env.T3CODE_HOME = home;
  t.after(() => {
    process.env.T3CODE_HOME = old;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const errors = [];
  t.mock.method(process.stderr, "write", (text) => errors.push(text) > 0);
  return { folder: path.join(home, "userdata", "gate-reports"), errors };
}

test("a missing CLI leaves the original gate report for the server without rerunning the gate", (t) => {
  const { reportRequiredOutcome } = require("./required-operation.cjs");
  const { folder, errors } = isolatedGateQueue(t);
  let sent;
  reportRequiredOutcome("pre_push", 7, (_cmd, _args, options) => {
    sent = options.input;
    return {
      status: null,
      error: Object.assign(new Error("private diagnostic"), { code: "ENOENT" }),
    };
  });
  assert.equal(fs.existsSync(folder), true);
  const reports = fs.readdirSync(folder);
  assert.equal(reports.length, 1);
  assert.equal(fs.readFileSync(path.join(folder, reports[0]), "utf8"), sent);
  assert.equal(JSON.parse(sent).code, "exit_7");
  assert.doesNotMatch(errors.join(""), /private diagnostic/);
});

test("a full gate queue preserves all pending reports and emits one local health marker", (t) => {
  const { reportRequiredOutcome } = require("./required-operation.cjs");
  const { folder, errors } = isolatedGateQueue(t);
  fs.mkdirSync(folder, { recursive: true });
  for (let index = 0; index < 256; index++)
    fs.writeFileSync(path.join(folder, index + ".json"), String(index));
  const attempts = [];
  const send = (_cmd, _args, options) => {
    attempts.push(JSON.parse(options.input).code);
    throw new Error("private diagnostic");
  };
  reportRequiredOutcome("pre_push", 7, send);
  reportRequiredOutcome("landing", 143, send);
  assert.deepEqual(attempts, ["exit_7", "exit_143"]);
  assert.equal(fs.readdirSync(folder).length, 257);
  assert.equal(fs.statSync(path.join(folder, "overflow")).size, 0);
  for (let index = 0; index < 256; index++)
    assert.equal(fs.readFileSync(path.join(folder, index + ".json"), "utf8"), String(index));
  assert.doesNotMatch(errors.join(""), /private diagnostic/);
});

test("gate delivery can use an installed shim outside PATH and keeps the report until acknowledged", (t) => {
  const { reportRequiredOutcome } = require("./required-operation.cjs");
  const { folder } = isolatedGateQueue(t);
  const shim = path.join(process.env.T3CODE_HOME, "with spaces", "t3.cmd");
  process.env.T3CODE_CLI_PATH = shim;
  t.after(() => {
    delete process.env.T3CODE_CLI_PATH;
  });
  let attempted;
  reportRequiredOutcome("pre_push", 1, (file, args, options) => {
    attempted = { file, args, options };
    return { status: 0 };
  });
  assert.equal(attempted.options.env?.T3_GATE_CLI ?? attempted.file, shim);
  assert.equal(attempted.args.join(" ").includes(shim), false);
  assert.equal(fs.readFileSync(path.join(folder, "0.json"), "utf8"), attempted.options.input);
});

test("sweepCheckouts removes incomplete private checkouts, orphan locks, and legacy warm slots while sparing live owners", async () => {
  const { root, git, clone } = setup();
  const mine = clone("mine");
  const pool = path.join(root, "pool");
  fs.mkdirSync(pool, { recursive: true });
  let liveHolder = null;
  try {
    // 1. Interrupted private checkout whose .git file was already deleted during teardown.
    const partialPrivate = `private-${randomUUID()}`;
    const partialDir = path.join(pool, partialPrivate);
    fs.mkdirSync(path.join(partialDir, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(partialDir, "node_modules", "leftover.js"), "x");
    fs.writeFileSync(`${partialDir}.lock`, "");
    fs.writeFileSync(`${partialDir}.dirty.tmp`, "{}");

    // 2. Orphan private lock file whose directory was already removed.
    const orphanPrivate = `private-${randomUUID()}`;
    const orphanLock = path.join(pool, `${orphanPrivate}.lock`);
    fs.writeFileSync(orphanLock, "");

    // Abandoned private checkout that Git still has registered, as every killed landing leaves it.
    const registeredDir = path.join(pool, `private-${randomUUID()}`);
    git(mine, "worktree", "add", "--quiet", "--detach", registeredDir, "HEAD");
    fs.writeFileSync(`${registeredDir}.lock`, "");

    // 3. Unused legacy warm checkout folders 0 and 1.
    const warm0 = path.join(pool, "0");
    const warm1 = path.join(pool, "1");
    git(mine, "worktree", "add", "--quiet", "--detach", warm0, "HEAD");
    git(mine, "worktree", "add", "--quiet", "--detach", warm1, "HEAD");

    // 4. Live private checkout whose lock is held by a running child process.
    const livePrivate = `private-${randomUUID()}`;
    const liveDir = path.join(pool, livePrivate);
    const liveLock = path.join(pool, `${livePrivate}.lock`);
    fs.mkdirSync(liveDir, { recursive: true });
    fs.writeFileSync(path.join(liveDir, "busy.txt"), "alive");
    liveHolder = spawn(
      process.execPath,
      [
        "-e",
        `const { DatabaseSync } = require("node:sqlite");
         const db = new DatabaseSync(process.argv[1], { timeout: 0 });
         db.exec("PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE");
         process.stdout.write("LOCKED\\n");
         setInterval(() => {}, 1000);`,
        liveLock,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    await new Promise((resolve, reject) => {
      let out = "";
      liveHolder.stdout.on("data", (chunk) => {
        out += chunk.toString("utf8");
        if (out.includes("LOCKED")) resolve();
      });
      liveHolder.once("exit", () => {
        if (!out.includes("LOCKED")) reject(new Error("holder exited before locking"));
      });
    });

    const fixedNow = () => 1_700_000_000_000;
    await sweepCheckouts(mine, pool, fixedNow, 2);
    assert.equal(fs.existsSync(partialDir), false);
    assert.equal(fs.existsSync(`${partialDir}.lock`), false);
    assert.equal(fs.existsSync(`${partialDir}.dirty.tmp`), false);
    assert.equal(fs.existsSync(orphanLock), false);
    assert.equal(fs.existsSync(registeredDir), false);
    assert.equal(fs.existsSync(`${registeredDir}.lock`), false);
    assert.equal(
      git(mine, "worktree", "list", "--porcelain").includes(path.basename(registeredDir)),
      false,
    );
    assert.equal(fs.existsSync(warm0), false);
    assert.equal(fs.existsSync(warm1), false);
    assert.equal(fs.existsSync(liveDir), true);
    assert.equal(fs.existsSync(liveLock), true);

    // Once the live owner is killed, the next sweep removes its private checkout and lock.
    const exited = new Promise((resolve) => liveHolder.once("exit", () => resolve()));
    liveHolder.kill("SIGKILL");
    await exited;
    liveHolder = null;

    await sweepCheckouts(mine, pool, fixedNow, 2);
    assert.equal(fs.existsSync(liveDir), false);
    assert.equal(fs.existsSync(liveLock), false);
  } finally {
    if (liveHolder) {
      try {
        liveHolder.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
