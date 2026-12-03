const assert = require("node:assert/strict");
const { test } = require("node:test");
const { execFileSync, spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const {
  CHECK_METRICS_FILE_ENV,
  RECORD_ENV,
  land,
  overlappingWorktrees,
  main,
  pushChecked,
  testing: { rebaseOnto, release, runCheck, tryAcquire, withPrivateCheckout },
} = require("./landing-turn.cjs");
const { startLandingRecord } = require("./landing-record.cjs");
const { parseTestFailures } = require("./check-test-failures.cjs");
const { copyLanderScripts, setup, watchPushRecord } = require("./landing-turn.testkit.cjs");

// oxlint-disable-next-line t3code/no-global-process-runtime -- plain CommonJS node:test script
const POSIX_ONLY = { skip: process.platform === "win32" };

/** The landing records in the lander's Git folder, oldest first; `file` names the current or the rotated one. */
function recordsOf(lander, file = "landings.jsonl") {
  const records = path.join(lander, ".git", "t3-landing", file);
  if (!fs.existsSync(records)) return [];
  return fs
    .readFileSync(records, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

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

test("a landing below the free-space floor ends at once, naming the volume and its free space", async (t) => {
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
    const statfs = (folder) => ({ bavail: (folder === cache ? 5.7 : 50) * 1024 ** 2, bsize: 1024 });
    const cacheBefore = process.env.XDG_CACHE_HOME;
    const floorBefore = process.env.T3_LANDING_MIN_FREE_BYTES;
    process.env.XDG_CACHE_HOME = cache;
    delete process.env.T3_LANDING_MIN_FREE_BYTES;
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
      if (floorBefore === undefined) delete process.env.T3_LANDING_MIN_FREE_BYTES;
      else process.env.T3_LANDING_MIN_FREE_BYTES = floorBefore;
    }

    assert.equal(code, 1);
    assert.ok(
      errors.includes(
        `landing: only 5.7 GiB free on the volume of ${cache}, below the 10.0 GiB a landing needs; free space first (remove finished worktrees with /cleanup) and land again`,
      ),
      errors.join("\n"),
    );
    assert.deepEqual(JSON.parse(logs.at(-1)), {
      status: "low-disk",
      folder: cache,
      freeBytes: 5.7 * 1024 ** 3,
    });
    assert.equal(git(origin, "rev-parse", "main"), main_);
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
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

    // A fetch from inside the rebase fails outright, as origin's refusal of a just-merged blob did.
    process.env.GIT_NO_LAZY_FETCH = "1";
    try {
      await rebaseOnto(lander, base, { remote: pathToFileURL(origin).href });
    } finally {
      delete process.env.GIT_NO_LAZY_FETCH;
    }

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

test("a landing records one line with its status, commits and the time each phase took", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    git(dir, "switch", "-q", "-c", "topic/recorded");
    commit(dir, "recorded.txt");
    const base = git(dir, "rev-parse", "HEAD~1");
    const holder = clone("holder");
    const held = tryAcquire({ cwd: holder, remote: origin, runId: "holder" });
    let elapsed = 0;

    const result = await land({
      cwd: dir,
      remote: origin,
      now: () => Date.UTC(2026, 0, 1),
      recordClock: () => elapsed,
      check: () => ((elapsed += 1000), true),
      sleep: () => {
        elapsed += 5000;
        release({ cwd: holder, remote: origin }, held);
      },
    });

    assert.equal(result.status, "landed");
    // The whole record: a field added, renamed or dropped changes what landing measurements read.
    assert.deepEqual(recordsOf(dir), [
      {
        schema: 1,
        startedAt: "2026-01-01T00:00:00.000Z",
        branch: "topic/recorded",
        base,
        head: git(dir, "rev-parse", "HEAD"),
        status: "landed",
        stage: "under-turn",
        releaseConfirmed: true,
        tree: git(dir, "rev-parse", "HEAD^{tree}"),
        durationMs: 6000,
        phases: { preWaitCheck: 1000, waitForTurn: 5000, push: 0, leaseHold: 0 },
      },
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing records a check that failed under the turn apart from one that failed before the wait", async () => {
  const { root, git, origin, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    const mover = clone("mover");
    let elapsed = 0;
    const failing = (check) =>
      land({ cwd: dir, remote: origin, recordClock: () => elapsed, check });

    assert.equal((await failing(() => false)).status, "check-failed");
    const underTurn = await failing((turn) => {
      elapsed += turn === null ? 1000 : 3000;
      if (turn !== null) return false;
      commit(mover, "mover.txt");
      git(mover, "push", "-q", "origin", "HEAD:main");
      return true;
    });

    assert.equal(underTurn.status, "check-failed");
    const records = recordsOf(dir);
    assert.deepEqual(
      records.map(({ status, stage, base }) => [status, stage, base]),
      [
        ["check-failed", "before-wait", git(mover, "rev-parse", "HEAD~1")],
        ["check-failed", "under-turn", git(mover, "rev-parse", "HEAD")],
      ],
    );
    assert.deepEqual(records[1].phases, {
      preWaitCheck: 1000,
      waitForTurn: 0,
      rebase: 0,
      underTurnCheck: 3000,
      leaseHold: 3000,
    });
    assert.equal(records[1].head, git(dir, "rev-parse", "HEAD"));
    assert.equal(records[1].tree, git(dir, "rev-parse", "HEAD^{tree}"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("test failure metadata keeps unique, bounded repo-relative identities", () => {
  const valid = { file: "scripts/example.test.ts", name: "rejects invalid input" };
  const invalidFiles = [
    "/tmp/example.test.ts",
    "C:/example.test.ts",
    "//host/share/example.test.ts",
    "scripts/../example.test.ts",
    "scripts//example.test.ts",
    "scripts\\example.test.ts",
    "scripts/file:stream",
    "x".repeat(401),
  ];
  assert.deepEqual(parseTestFailures({ file: valid.file, name: valid.name }), []);
  assert.deepEqual(
    parseTestFailures([
      ...invalidFiles.map((file) => ({ file, name: valid.name })),
      { ...valid, name: "x".repeat(401) },
      null,
      valid,
      valid,
    ]),
    [valid],
  );
  assert.equal(
    parseTestFailures(Array.from({ length: 25 }, (_, index) => ({ ...valid, name: String(index) })))
      .length,
    20,
  );
});

test("a landing refuses a third check:changed of code that failed it twice, naming the failures, until the code or main changes", async () => {
  const { root, git, origin, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    const helper = path.join(root, "fail-check.cjs");
    fs.writeFileSync(
      helper,
      [
        'const fs = require("node:fs");',
        `const metricsPath = process.env[${JSON.stringify(CHECK_METRICS_FILE_ENV)}];`,
        'const failedSteps = JSON.parse(Buffer.from(process.argv[2], "base64").toString("utf8"));',
        "if (metricsPath && failedSteps) fs.writeFileSync(metricsPath, JSON.stringify({ schema: 1, slotWaitMs: 0, failedSteps }));",
        "process.exit(failedSteps === true ? 0 : 1);",
      ].join("\n"),
    );
    // As main() runs check:changed: the landing's own context reaches runCheck, which reports what failed.
    const checkReporting =
      (failedSteps) => (turn, base, budgetSeconds, directory, signal, checkoutContext) =>
        runCheck(directory, turn, base, budgetSeconds, signal, {
          ...checkoutContext,
          installCommand: `"${process.execPath}" -e "process.exit(0)"`,
          checkCommand: `"${process.execPath}" "${helper}" ${Buffer.from(JSON.stringify(failedSteps)).toString("base64")}`,
          stdio: "pipe",
        });
    const reports = [];
    const landWith = (check) =>
      land({ cwd: dir, remote: origin, check, report: (text) => reports.push(text) });
    const lint = [{ name: "lint", outcome: "FAIL" }];
    const tests = [
      {
        name: "test (2 files)",
        outcome: "FAIL",
        failedTests: [{ file: "scripts/example.test.ts", name: "fails its assertion" }],
      },
      { name: "typecheck @t3tools/web", outcome: "TIMEOUT" },
    ];

    // A run that only timed out, or failed outside check:changed's steps, says nothing about the code.
    for (const steps of [[{ name: "lint", outcome: "TIMEOUT" }], null, lint, tests]) {
      assert.equal((await landWith(checkReporting(steps))).status, "check-failed");
    }
    // A new commit of the same code, as a rebase onto the same main or a reworded message makes, is no reason to check.
    git(dir, "commit", "-q", "--amend", "-m", "reworded");
    const refused = await landWith(() => assert.fail("checked a third time"));

    const head = git(dir, "rev-parse", "HEAD");
    assert.deepEqual(
      [refused.status, refused.head, refused.failures.map((failure) => failure.failedSteps)],
      ["check-backoff", head, [lint, tests]],
    );
    assert.match(
      reports.at(-1),
      /failed 2 times[\s\S]*: FAIL lint\n[\s\S]*: FAIL test \(2 files\), TIMEOUT typecheck @t3tools\/web\n/,
    );
    assert.match(reports.at(-1), /"scripts\/example\.test\.ts" :: "fails its assertion"/);
    const tree = git(dir, "rev-parse", "HEAD^{tree}");
    assert.deepEqual(
      recordsOf(dir).map((record) => [record.status, record.tree === tree, record.failedSteps]),
      [
        ["check-failed", true, [{ name: "lint", outcome: "TIMEOUT" }]],
        ["check-failed", true, undefined],
        ["check-failed", true, lint],
        ["check-failed", true, tests],
        ["check-backoff", true, undefined],
      ],
    );
    // Changed code is checked again; so is the same code against a main that moved, here to the commit below it.
    commit(dir, "fix.txt");
    for (let run = 0; run < 2; run += 1) {
      assert.equal((await landWith(checkReporting(lint))).status, "check-failed");
    }
    git(dir, "push", "-q", "origin", "HEAD~1:main");
    assert.equal((await landWith(checkReporting(true))).status, "landed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing that rebases before its wait and its relaunch record one line between them, a conflict one of its own and its result line", async (t) => {
  const { root, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "mine.txt");
    const mover = clone("mover");
    commit(mover, "mover.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    let elapsed = 0;
    let carried;

    const rebased = await land({
      cwd: dir,
      remote: "origin",
      now: () => Date.UTC(2026, 0, 1),
      // Each reading is a second after the last.
      recordClock: () => (elapsed += 1000),
      check: () => assert.fail("checked"),
      onRebased: (state) => (carried = state),
    });
    assert.equal(rebased.status, "rebased");
    assert.deepEqual(recordsOf(dir), []);

    // As the first process starts the relaunch: its record's state in the environment, which no check may inherit.
    process.env[RECORD_ENV] = carried;
    const logs = [];
    t.mock.method(console, "log", (line) => logs.push(String(line)));
    t.mock.method(console, "error", () => {});
    const code = await main(["land-rebased", "--base", rebased.base, "--head", rebased.head], {
      cwd: dir,
      check: () => !(RECORD_ENV in process.env),
    });

    assert.equal(code, 0);
    const [record, ...others] = recordsOf(dir);
    assert.deepEqual(others, []);
    assert.deepEqual(
      [record.status, record.startedAt, record.base, record.head],
      ["landed", "2026-01-01T00:00:00.000Z", rebased.base, rebased.head],
    );
    assert.deepEqual(Object.keys(record.phases), [
      "rebase",
      "preWaitCheck",
      "waitForTurn",
      "push",
      "leaseHold",
    ]);
    // The turn is held from its take until the work under it ends, the push included.
    assert.ok(record.phases.leaseHold >= record.phases.push, JSON.stringify(record.phases));
    // The first process's rebase and its three seconds, with what the relaunch took added.
    assert.equal(record.phases.rebase, 1000);
    assert.ok(record.durationMs >= 3000, `${record.durationMs}`);

    for (const [lander, text] of [
      [dir, "mine\n"],
      [mover, "theirs\n"],
    ]) {
      git(lander, "pull", "-q", "--rebase", "origin", "main");
      fs.writeFileSync(path.join(lander, "base.txt"), text);
      git(lander, "commit", "-qam", text.trim());
    }
    git(mover, "push", "-q", "origin", "HEAD:main");
    await assert.rejects(
      () => land({ cwd: dir, remote: "origin", check: () => assert.fail("checked") }),
      /git rebase failed[^]*conflicting files: base\.txt/,
    );
    const conflict = recordsOf(dir).at(-1);
    assert.deepEqual(conflict.conflictFiles, ["base.txt"]);
    assert.deepEqual(
      [recordsOf(dir).length, conflict.status, conflict.stage, Object.keys(conflict.phases)],
      [2, "conflict", "before-wait", ["rebase"]],
    );
    // A caller, a remote landing's included, reads the conflict from the result line, as every other outcome.
    assert.equal(
      await main(["land", "--local"], { cwd: dir, check: () => assert.fail("checked") }),
      1,
    );
    assert.deepEqual(JSON.parse(logs.at(-1)), { status: "conflict", files: ["base.txt"] });
  } finally {
    delete process.env[RECORD_ENV];
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "a stop sent to a landing alone ends the landing it relaunched after its rebase",
  POSIX_ONLY,
  async () => {
    const { root, origin, git, clone, commit } = setup();
    const pids = path.join(root, "check-pids");
    try {
      const seed = clone("seed-relaunch");
      copyLanderScripts(seed);
      git(seed, "add", ".");
      git(seed, "commit", "-qm", "add landing scripts");
      git(seed, "push", "-q", "origin", "HEAD:main");
      const local = clone("local-relaunch");
      git(local, "switch", "-q", "-c", "cs/relaunch");
      commit(local, "relaunch.txt");
      const mover = clone("mover-relaunch");
      commit(mover, "newer.txt");
      git(mover, "push", "-q", "origin", "HEAD:main");
      const moved = git(origin, "rev-parse", "main");

      const bin = path.join(root, "bin");
      const finished = path.join(root, "check-finished");
      fs.mkdirSync(bin);
      // A check the stop misses outlives its sleep and lands; one it ends never writes the marker.
      fs.writeFileSync(
        path.join(bin, "vp"),
        [
          "#!/bin/sh",
          'case "$*" in *check:changed*)',
          "  sleep 120 & SLEEPER=$!",
          '  printf "%s %s\\n" "$$" "$SLEEPER" > "$CHECK_PIDS"; echo VP-CHECK-WAITING; wait "$SLEEPER"',
          '  : > "$CHECK_FINISHED"',
          "  ;; esac",
          "exit 0",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const lander = spawn(
        process.execPath,
        [path.join(local, ".github", "scripts", "landing-turn.cjs"), "land", "--local"],
        {
          cwd: local,
          env: {
            ...process.env,
            PATH: `${bin}:${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
            CHECK_PIDS: pids,
            CHECK_FINISHED: finished,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      // The check inherits the lander's output, so it closes only once every process of the check is gone.
      const closed = new Promise((resolve) => lander.on("close", (code) => resolve(code)));
      let output = "";
      await new Promise((resolve, reject) => {
        const watch = (chunk) => {
          output += chunk.toString("utf8");
          if (output.includes("VP-CHECK-WAITING")) resolve();
        };
        lander.stdout.on("data", watch);
        lander.stderr.on("data", watch);
        lander.on("exit", () =>
          reject(new Error(`the landing ended before its check ran:\n${output}`)),
        );
      });

      lander.kill("SIGTERM");
      assert.notEqual(await closed, 0);
      assert.equal(
        fs.existsSync(finished),
        false,
        "the relaunched landing's check ran on after the stop",
      );
      assert.equal(git(origin, "rev-parse", "main"), moved);
    } finally {
      if (fs.existsSync(pids)) {
        for (const pid of fs.readFileSync(pids, "utf8").trim().split(" ").map(Number)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch (error) {
            if (error.code !== "ESRCH") throw error;
          }
        }
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test("a record that cannot be written warns once and leaves the landing's outcome as it was", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    // A file where the records' folder goes.
    fs.writeFileSync(path.join(dir, ".git", "t3-landing"), "");
    const warnings = [];
    t.mock.method(process.stderr, "write", (chunk) => warnings.push(String(chunk)) > 0);

    const failed = await land({ cwd: dir, remote: origin, check: () => false });
    const landed = await land({ cwd: dir, remote: origin, check: () => true });
    t.mock.restoreAll();

    assert.deepEqual([failed, landed.status], [{ status: "check-failed" }, "landed"]);
    assert.equal(git(origin, "rev-parse", "main"), git(dir, "rev-parse", "HEAD"));
    const unrecorded = warnings.filter((line) => line.includes("could not record the landing"));
    assert.equal(unrecorded.length, 2, warnings.join(""));
    for (const line of unrecorded) assert.match(line, /^[^\n]+\n$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the landing records stay bounded: a full file replaces the one before it", async () => {
  const { root, origin, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    const folder = path.join(dir, ".git", "t3-landing");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "landings.1.jsonl"), '{"old":0}\n');
    fs.writeFileSync(path.join(folder, "landings.jsonl"), '{"old":1}\n'.repeat(999));
    const fail = () => land({ cwd: dir, remote: origin, check: () => false });

    await fail();
    await fail();

    const rotated = recordsOf(dir, "landings.1.jsonl");
    assert.deepEqual(
      [rotated.length, rotated[0], rotated.at(-1).status, recordsOf(dir).length],
      [1000, { old: 1 }, "check-failed", 1],
    );

    // A lock left by a lander that died while rotating: the next landing clears it, the one after rotates.
    const lock = path.join(folder, "landings.jsonl.lock");
    fs.mkdirSync(lock);
    const longAgo = new Date(Date.UTC(2026, 0, 1));
    fs.utimesSync(lock, longAgo, longAgo);
    fs.writeFileSync(path.join(folder, "landings.jsonl"), '{"old":2}\n'.repeat(999));
    await fail();
    await fail();
    assert.deepEqual(
      [recordsOf(dir, "landings.1.jsonl").length, fs.existsSync(lock), recordsOf(dir).length],
      [1001, false, 0],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a relaunch keeps only the carried fields of their own type", (t) => {
  const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), "landing-record-"));
  t.after(() => fs.rmSync(gitDir, { recursive: true, force: true }));
  t.mock.method(process.stderr, "write", () => true);
  const carried = [
    JSON.stringify({ startedAt: {}, elapsedMs: "x", phases: { rebase: 5, push: "y" } }),
    JSON.stringify({ phases: "abc" }),
    "123",
    "not json",
  ];

  for (const value of carried) {
    startLandingRecord({ now: () => Date.UTC(2026, 0, 1), clock: () => 0, carried: value }).write(
      () => gitDir,
      "landed",
    );
  }

  const records = fs
    .readFileSync(path.join(gitDir, "t3-landing", "landings.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    records.map(({ startedAt, durationMs, phases }) => [startedAt, durationMs, phases]),
    [
      ["2026-01-01T00:00:00.000Z", 0, { rebase: 5 }],
      ["2026-01-01T00:00:00.000Z", 0, {}],
      ["2026-01-01T00:00:00.000Z", 0, {}],
      ["2026-01-01T00:00:00.000Z", 0, {}],
    ],
  );
});

test("startLandingRecord keeps a failed Windows check's failure lines, bounded", (t) => {
  const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), "landing-record-windows-"));
  t.after(() => fs.rmSync(gitDir, { recursive: true, force: true }));
  const record = startLandingRecord({ now: () => Date.UTC(2026, 0, 1), clock: () => 0 });
  record.note({
    windowsFailures: [
      "apps/server/src/a.test.ts:12 AssertionError: expected 1 to be 2",
      "x".repeat(1000),
      42,
      ...Array.from({ length: 20 }, (_, index) => `line ${index}`),
    ],
  });
  record.write(() => gitDir, "windows-check-failed");
  const [written] = fs
    .readFileSync(path.join(gitDir, "t3-landing", "landings.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(written.windowsFailures.length, 10);
  assert.equal(
    written.windowsFailures[0],
    "apps/server/src/a.test.ts:12 AssertionError: expected 1 to be 2",
  );
  assert.equal(written.windowsFailures[1].length, 300);
});

test("startLandingRecord.add accumulates positive phase durations, ignores invalid values, and survives carry()", (t) => {
  const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), "landing-record-add-"));
  t.after(() => fs.rmSync(gitDir, { recursive: true, force: true }));

  const ignored = startLandingRecord({ now: () => Date.UTC(2026, 0, 1), clock: () => 0 });
  for (const invalid of [
    0,
    -1,
    -0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "100",
    null,
    undefined,
  ]) {
    ignored.add("checkSlotWait", invalid);
  }
  ignored.write(() => gitDir, "landed");

  const first = startLandingRecord({ now: () => Date.UTC(2026, 0, 1), clock: () => 0 });
  first.add("checkSlotWait", 120.4);
  first.add("checkSlotWait", 0);
  first.add("checkSlotWait", 80.3);
  const carried = first.carry();

  const relaunched = startLandingRecord({
    now: () => Date.UTC(2026, 0, 1),
    clock: () => 0,
    carried,
  });
  relaunched.add("checkSlotWait", 50);
  relaunched.write(() => gitDir, "landed");

  const records = fs
    .readFileSync(path.join(gitDir, "t3-landing", "landings.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    records.map((entry) => entry.phases),
    [{}, { checkSlotWait: 251 }],
  );
});

test("land() accumulates inner check:changed slotWaitMs across preWaitCheck and underTurnCheck into landings.jsonl", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    const helper = path.join(root, "emit-metrics.cjs");
    fs.writeFileSync(
      helper,
      [
        'const fs = require("node:fs");',
        `const metricsPath = process.env[${JSON.stringify(CHECK_METRICS_FILE_ENV)}];`,
        "if (metricsPath) fs.writeFileSync(metricsPath, JSON.stringify({ schema: 1, slotWaitMs: Number(process.argv[2]) }));",
      ].join("\n"),
    );
    const noopInstall = `"${process.execPath}" -e "process.exit(0)"`;
    const mover = clone("mover");
    let checkCalls = 0;
    const result = await land({
      cwd: dir,
      remote: origin,
      check: async (turn, base, budgetSeconds, directory, signal, checkoutContext) => {
        checkCalls += 1;
        const waitMs = turn === null ? 1200 : 800;
        if (turn === null) {
          commit(mover, "moved.txt");
          git(mover, "push", "-q", "origin", "HEAD:main");
        }
        return runCheck(directory, turn, base, budgetSeconds, signal, {
          ...checkoutContext,
          installCommand: noopInstall,
          checkCommand: `"${process.execPath}" "${helper}" ${waitMs}`,
          stdio: "pipe",
        });
      },
    });
    assert.equal(result.status, "landed");
    assert.equal(checkCalls, 2);
    const [landRecord] = recordsOf(dir);
    assert.equal(landRecord.phases.checkSlotWait, 2000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
