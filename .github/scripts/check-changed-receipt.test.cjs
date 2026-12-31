const assert = require("node:assert/strict");
const { test } = require("node:test");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  alternateObjectDirectory,
  checkedTests,
  expireFailedTrees,
  recordPass,
  requirePass,
  retainFailedTree,
  standingPasses,
  sweepStaleTempDirs,
  workingTree,
} = require("./check-changed-receipt.cjs");
const { LEASE_REF, TURN_ENV } = require("./landing-turn.cjs");
const { auditDirectory, writeCacheAudit } = require("../../scripts/lib/cache-audit.ts");
const { tryAcquire } = require("./landing-turn.api.testkit.cjs");

const repoRoot = path.resolve(__dirname, "../..");
const FIRST_NOTE = "## 2026-11-14 — First\n\n- First.\n";
const SECOND_NOTE = "## 2026-11-15 — Second\n\n- Second.\n";
// What a check that replayed no cached pass records.
const UNCACHED = { epoch: null };

// The receipt module and the hook run git themselves, apart from the caller's: a hook exports GIT_DIR and
// GIT_INDEX_FILE, and a runner may have no identity. Git for Windows opens /dev/null, not os.devNull (\\.\nul).
for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
});

// A checkout with this repository's pre-push hook and the scripts it runs, whose main is on a bare remote.
// `pushGivingBack` pushes main holding the landing turn, as `land` does, so only the check:changed pass decides.
const fixture = (root, separateHolder = false) => {
  const work = path.join(root, "work");
  process.env.T3CODE_HOME = path.join(root, "test-t3-home");
  const git = (...args) =>
    execFileSync("git", args, { cwd: work, encoding: "utf8", stdio: "pipe" }).trim();
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    fs.writeFileSync(path.join(work, file), text);
  };
  const commit = (...files) => {
    git("add", "--", ...files);
    git("-c", "core.hooksPath=", "commit", "-m", "fixture");
    return git("rev-parse", "HEAD");
  };
  execFileSync("git", ["init", "--bare", "remote.git"], { cwd: root, stdio: "pipe" });
  execFileSync("git", ["init", "-b", "main", "work"], { cwd: root, stdio: "pipe" });
  for (const file of [
    ".vite-hooks/pre-push",
    ".github/scripts/required-operation.cjs",
    ".github/scripts/release-notes.cjs",
    ".github/scripts/git-history.cjs",
    ".github/scripts/git-limits.cjs",
    ".github/scripts/check-changed-receipt.cjs",
    ".github/scripts/landing-turn.cjs",
    ".github/scripts/awake-clock.cjs",
    ".github/scripts/pinned-node.cjs",
    ".github/scripts/remote-landing-cleanup.cjs",
    ".github/scripts/landing-record.cjs",
    ".github/scripts/check-test-failures.cjs",
    ".github/scripts/windows-check.cjs",
    "scripts/lib/windows-stall.ts",
    "scripts/lib/cache-audit.ts",
    ".github/scripts/desktop-package-changes.cjs",
    ".github/scripts/lease-queue.cjs",
    ".github/scripts/bounded-git.cjs",
    ".github/scripts/process-tree.cjs",
    ".github/scripts/worktree-lock.cjs",
    "packages/shared/src/windowsProcessTreeScript.ts",
    "packages/shared/src/machineCheckPolicy.ts",
  ]) {
    write(file, fs.readFileSync(path.join(repoRoot, file), "utf8"));
  }
  fs.chmodSync(path.join(work, ".vite-hooks/pre-push"), 0o755);
  write("docs/release-notes.md", FIRST_NOTE);
  write("app.txt", "one\n");
  git("add", "--chmod=+x", ".vite-hooks/pre-push");
  const base = commit(".");
  git("remote", "add", "origin", path.join(root, "remote.git"));
  git("push", "origin", "main");
  git("config", "core.hooksPath", ".vite-hooks");
  const holder = separateHolder ? path.join(root, "holder") : work;
  if (separateHolder) git("clone", "-q", "-b", "main", git("remote", "get-url", "origin"), holder);
  const turn = tryAcquire({ cwd: holder, remote: "origin", runId: "fixture" });
  const pushWith = (args, env = { [TURN_ENV]: turn }) =>
    spawnSync("git", ["push", ...args], {
      cwd: work,
      encoding: "utf8",
      stdio: "pipe",
      env: { ...process.env, ...env },
    });
  // workingTree's scratch object directory, which reads of its tree name as an alternate.
  const objects = path.join(root, "objects");
  fs.mkdirSync(objects);
  const show = (object) =>
    execFileSync("git", ["cat-file", "-p", object], {
      cwd: work,
      encoding: "utf8",
      stdio: "pipe",
      env: { ...process.env, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateObjectDirectory(objects) },
    }).trim();
  const push = (refspec = "main", env) => pushWith(["origin", refspec], env);
  // As `land` pushes: main moves in the push that gives the lease back.
  const pushGivingBack = (refspec = "main", env) =>
    pushWith(
      ["--atomic", `--force-with-lease=${LEASE_REF}:${turn}`, "origin", refspec, `:${LEASE_REF}`],
      env,
    );
  return { work, git, write, commit, push, pushGivingBack, base, objects, show };
};

// What a review's admission runs: the CLI, in the checkout whose clone holds the passes.
const covers = (work, ...args) =>
  spawnSync(
    process.execPath,
    [path.join(__dirname, "check-changed-receipt.cjs"), "covers", ...args],
    {
      cwd: work,
      encoding: "utf8",
    },
  );

const withRoot = (run) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "check-changed-receipt-")));
  try {
    run(root);
  } finally {
    // Windows refuses to delete a folder another program still holds, as a virus scan does for a moment.
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
};

test("reads the working tree where the checkout and scratch objects hold the path delimiter", () =>
  withRoot((root) => {
    // Windows, whose delimiter is `;`, forbids `"` in a name; there its root's backslashes are escaped.
    const named = path.join(root, path.delimiter === ";" ? "a;b" : 'a:"b');
    fs.mkdirSync(named);
    const { write, objects, show, work } = fixture(named);
    write("app.txt", "two\n");
    assert.equal(show(`${workingTree(work, objects)}:app.txt`), "two");
  }));

test("AB#18406: the real pre-push hook retries a failed lease listing and holder fetch", () =>
  withRoot((root) => {
    const { work, git, write, commit, base, objects } = fixture(root, true);
    write("docs/release-notes.d/2026-11-15-second.md", SECOND_NOTE);
    const head = commit("docs/release-notes.d");
    recordPass(work, workingTree(work, objects), base, UNCACHED);
    const turn = git("ls-remote", "origin", LEASE_REF).split("\t")[0];
    const input = path.join(root, "updates");
    fs.writeFileSync(
      input,
      `HEAD ${head} refs/heads/main ${base}\n(delete) ${"0".repeat(40)} ${LEASE_REF} ${turn}\n`,
    );
    for (const fail of [2, 1]) {
      const log = path.join(root, "reads").replaceAll("\\", "/");
      fs.writeFileSync(log, "");
      git(
        "config",
        "remote.origin.uploadpack",
        `echo >>"${log}"; test $(wc -l <"${log}") -ne ${fail} && git-upload-pack`,
      );
      const result = spawnSync(
        "git",
        ["hook", "run", `--to-stdin=${input}`, "pre-push", "--", "origin", "origin"],
        {
          cwd: work,
          env: { ...process.env, [TURN_ENV]: turn },
          encoding: "utf8",
        },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.ok(fs.readFileSync(log, "utf8").length > fail, `read ${fail} was not retried`);
    }
  }));

test("main refuses a push until check:changed passed for the exact tree it pushes", () =>
  withRoot((root) => {
    const { work, git, write, commit, push, pushGivingBack, base, objects } = fixture(root);
    write("docs/release-notes.d/2026-11-15-second.md", SECOND_NOTE);
    write("app.txt", "two\n");
    write("helper.txt", "read by app.txt\n");
    commit("docs/release-notes.d", "app.txt");

    const unchecked = pushGivingBack();
    assert.notEqual(unchecked.status, 0);
    assert.match(unchecked.stderr, /check:changed` has not passed/);
    // Git gives the hook a source revision as it was typed, spaces included.
    const spelled = pushGivingBack("HEAD^{/fixtur[e ]}:refs/heads/main");
    assert.notEqual(spelled.status, 0);
    assert.match(spelled.stderr, /check:changed` has not passed/);

    // The pass covered helper.txt while it was untracked, so it does not describe a commit without it.
    recordPass(work, workingTree(work, objects), base, UNCACHED);
    assert.notEqual(pushGivingBack().status, 0);

    commit("helper.txt");
    // A push of main that keeps the lease is no landing, however well checked.
    const keepingLease = push();
    assert.notEqual(keepingLease.status, 0);
    assert.match(keepingLease.stderr, /gives back its lease/);
    // With the pass recorded, only the landing turn refuses the spelled source.
    const unturned = pushGivingBack("HEAD^{/fixtur[e ]}:refs/heads/main", {
      [TURN_ENV]: undefined,
    });
    assert.notEqual(unturned.status, 0);
    assert.match(unturned.stderr, /needs the landing turn/);
    const checked = pushGivingBack();
    assert.equal(checked.status, 0, checked.stderr);
    assert.equal(git("ls-remote", "origin", LEASE_REF), "");
  }));

test("computing the working tree writes no objects to the repository", () =>
  withRoot((root) => {
    const { work, git, write, objects } = fixture(root);
    write("app.txt", "edited but never committed\n");
    write("untracked.txt", "new\n");
    const before = git("count-objects", "-v");
    const tree = workingTree(work, objects);
    assert.equal(git("count-objects", "-v"), before);
    // The id is what a commit of this tree would get.
    git("add", "--all");
    assert.equal(git("write-tree"), tree);
  }));

test("the working tree is computed when git add warns about each file, past 1 MiB in all", () =>
  withRoot((root) => {
    const { work, git, write, objects } = fixture(root);
    // With autocrlf, add warns about each file with LF line ends in its working copy.
    git("config", "core.autocrlf", "true");
    for (let index = 0; index < 5000; index += 1) {
      write(`lf/${String(index).padStart(4, "0")}-${"x".repeat(140)}.txt`, "lf\n");
    }
    const tree = workingTree(work, objects);
    git("-c", "core.safecrlf=false", "add", "--all");
    assert.equal(git("write-tree"), tree);
  }));

test("the checked tree holds a same-size edit made in the second the index was written", (t) =>
  withRoot((root) => {
    const { work, git, write, objects, show } = fixture(root);
    // Whole-second stats without ctime let the edit below match the index's cached stat, as a
    // same-size edit in the index's second does.
    git("config", "core.checkStat", "minimal");
    git("config", "core.trustctime", "false");
    const stamp = (file) => fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
    const app = path.join(work, "app.txt");
    stamp(app);
    git("add", "app.txt");
    const index = git("rev-parse", "--path-format=absolute", "--git-path", "index");
    stamp(index);
    write("app.txt", "two\n");
    stamp(app);
    assert.equal(show(`${workingTree(work, objects)}:app.txt`), "two");

    // Node cannot set this time: the index's second, whose milliseconds round up to the next one.
    const statSync = fs.statSync;
    t.mock.method(fs, "statSync", (file, options) =>
      file !== index
        ? statSync(file, options)
        : options?.bigint
          ? { mtimeNs: 1_700_000_000_999_999_999n, mtimeMs: 1_700_000_000_999n }
          : { mtimeMs: 1_700_000_001_000 },
    );
    write("app.txt", "six\n");
    stamp(app);
    assert.equal(show(`${workingTree(work, objects)}:app.txt`), "six");
  }));

test("computing the working tree leaves a split index and its shared index readable", () =>
  withRoot((root) => {
    const { work, git, write, objects } = fixture(root);
    // Every index write makes a new shared index and removes the old ones, as an old enough base would be removed.
    git("config", "splitIndex.maxPercentChange", "0");
    git("config", "splitIndex.sharedIndexExpire", "now");
    git("update-index", "--split-index");
    write("app.txt", "edited but never committed\n");
    git("add", "app.txt");
    write("app.txt", "edited again\n");
    const gitDir = git("rev-parse", "--absolute-git-dir");
    const sharedIndexes = () =>
      fs.readdirSync(gitDir).filter((name) => name.startsWith("sharedindex."));
    const shared = sharedIndexes();
    assert.equal(shared.length, 1);
    fs.utimesSync(path.join(gitDir, shared[0]), 1_600_000_000, 1_600_000_000);

    workingTree(work, objects);
    assert.deepEqual(sharedIndexes(), shared);
    assert.equal(git("show", ":app.txt"), "edited but never committed");
  }));

test("a pass covers the push only when it compared against the commit main is at", () =>
  withRoot((root) => {
    const { work, git, write, commit, base } = fixture(root);
    write("app.txt", "two\n");
    const main = commit("app.txt");
    git("-c", "core.hooksPath=", "push", "origin", "main");
    write("app.txt", "one\n");
    const head = commit("app.txt");
    const tree = git("rev-parse", "HEAD^{tree}");

    // `vp run check:changed HEAD` on a clean tree sees no changes and still passes.
    recordPass(work, tree, head, UNCACHED);
    // Against an older main the diff misses app.txt: main changed it and this commit changes it back.
    recordPass(work, tree, base, UNCACHED);
    assert.throws(() => requirePass(work, head, main), /not main's current commit/);

    recordPass(work, tree, main, UNCACHED);
    requirePass(work, head, main);
  }));

test("the passes of a commit and base together tell the test files they ran, beside the push gate's answer", () =>
  withRoot((root) => {
    const { work, git, write, commit, base } = fixture(root);
    write("app.txt", "two\n");
    const head = commit("app.txt");
    const tree = git("rev-parse", "HEAD^{tree}");
    const first = { passed: ["a.test.ts"], skipped: ["b.test.ts", "c.test.ts"] };
    const second = { passed: ["研究.test.ts", "b.test.ts"], skipped: [] };

    assert.equal(checkedTests(work, head, base), undefined);
    // One with no test step.
    recordPass(work, tree, base, UNCACHED);
    assert.equal(checkedTests(work, head, base), undefined);
    recordPass(work, tree, base, { ...UNCACHED, commit: head, ...first });
    assert.deepEqual(checkedTests(work, head, base), first);
    assert.equal(checkedTests(work, head, head), undefined);
    assert.equal(checkedTests(work, base, base), undefined);
    requirePass(work, head, base);
    // Another commit with the same files: one push gate answer for both, and only its own test files.
    git("-c", "core.hooksPath=", "commit", "-q", "--allow-empty", "-m", "same tree");
    const twin = git("rev-parse", "HEAD");
    assert.equal(git("rev-parse", "HEAD^{tree}"), tree);
    assert.equal(checkedTests(work, twin, base), undefined);
    recordPass(work, tree, base, { ...UNCACHED, commit: twin, passed: ["d.test.ts"], skipped: [] });
    recordPass(work, tree, base, UNCACHED);
    assert.deepEqual(checkedTests(work, head, base), first);
    // A test one pass skipped and another ran has run.
    recordPass(work, tree, base, { ...UNCACHED, commit: head, ...second });
    const both = checkedTests(work, head, base);
    assert.deepEqual(both.passed.toSorted(), ["a.test.ts", "b.test.ts", "研究.test.ts"].toSorted());
    assert.deepEqual(both.skipped, ["c.test.ts"]);
    requirePass(work, head, base);
    requirePass(work, twin, base);
  }));

test("covers refuses a commit no pass of its tree against its own base covers, naming check:changed and no push", () =>
  withRoot((root) => {
    const { work, git, write, commit, base } = fixture(root);
    write("app.txt", "two\n");
    const head = commit("app.txt");
    const tree = git("rev-parse", "HEAD^{tree}");
    const unchecked = covers(work, head);
    // `vp run check:changed HEAD` on a clean tree compares the commit with itself, so it checks nothing.
    recordPass(work, tree, head, UNCACHED);
    const itself = covers(work, head);
    recordPass(work, tree, base, UNCACHED);
    write("app.txt", "three\n");
    const after = covers(work, commit("app.txt"));

    assert.deepEqual(
      [unchecked, itself, after].map(({ status, stdout }) => ({ status, stdout })),
      Array(3).fill({ status: 1, stdout: "" }),
    );
    assert.match(
      unchecked.stderr,
      /^`vp run check:changed` has not passed for [0-9a-f]{12}'s tree, or replayed cached passes that a comparison found wrong since\. Run `vp run check:changed`/,
    );
    assert.match(
      itself.stderr,
      new RegExp(
        `passed for [0-9a-f]{12}'s tree only against ${head.slice(0, 12)}, not against its merge-base with a remote's main \\(${base.slice(0, 12)}\\)`,
      ),
    );
    assert.match(after.stderr, /has not passed for/);
    for (const { stderr } of [unchecked, itself, after]) assert.doesNotMatch(stderr, /push/i);
  }));

test("covers accepts a pass against the commit's merge-base with a remote's main, after main moves on too", () =>
  withRoot((root) => {
    const { work, git, write, commit, base } = fixture(root);
    write("app.txt", "two\n");
    const head = commit("app.txt");
    recordPass(work, git("rev-parse", "HEAD^{tree}"), base, UNCACHED);
    const checked = covers(work, head);
    git(
      "update-ref",
      "refs/remotes/origin/main",
      git("commit-tree", "-p", base, "-m", "main moved", `${base}^{tree}`),
    );
    const moved = covers(work, "HEAD");

    assert.deepEqual(
      [checked, moved].map(({ status, stderr }) => ({ status, stderr })),
      Array(2).fill({ status: 0, stderr: "" }),
    );
    assert.equal(
      checked.stdout,
      `\`vp run check:changed\` passed for ${head.slice(0, 12)}'s tree against ${base.slice(0, 12)}.\n`,
    );
  }));

test("covers cannot tell for an unknown commit, one on a remote's main already, one no main shares history with, or a malformed call", () =>
  withRoot((root) => {
    const { work, git, base } = fixture(root);
    const unknown = covers(work, "1".repeat(40));
    const landed = covers(work, base);
    const orphan = git("commit-tree", "-m", "no shared history", `${base}^{tree}`);
    const unrelated = covers(work, orphan);
    const malformed = [covers(work), covers(work, "HEAD", "HEAD")];

    assert.deepEqual(
      [unknown, landed, unrelated, ...malformed].map(({ status, stdout }) => ({ status, stdout })),
      Array(5).fill({ status: 2, stdout: "" }),
    );
    assert.match(unknown.stderr, /names no commit in this clone/);
    assert.match(landed.stderr, /is on origin\/main already, so it has nothing to review/);
    assert.match(unrelated.stderr, /no remote's main shares history with/);
    for (const { stderr } of malformed) assert.match(stderr, /^Usage: .* \| covers <sha>$/m);
  }));

test("a pass is never recorded for a tree computed while files are marked assume-unchanged or skip-worktree", () =>
  withRoot((root) => {
    const { work, git, write, objects } = fixture(root);
    for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
      git("update-index", flag, "app.txt");
      write("app.txt", "edited behind the mark\n");
      assert.throws(() => workingTree(work, objects), /app\.txt/);
      git("update-index", flag.replace("--", "--no-"), "app.txt");
      git("checkout", "--", "app.txt");
    }
  }));

test("a push that moves only the landing lease or a topic passes the hook from a working tree whose scripts do not load", () =>
  withRoot((root) => {
    const { git, write, commit, push } = fixture(root);
    write(".github/scripts/landing-turn.cjs", "<<<<<<< a rebase stopped here\n");
    // Only the pushed ref decides, not a source revision that names main.
    git("-c", "core.hooksPath=", "commit", "--allow-empty", "-m", "names refs/heads/main once");
    const topic = push("HEAD^{/ refs/heads/main }:refs/heads/topic", {});
    assert.equal(topic.status, 0, topic.stderr);
    write("app.txt", "two\n");
    commit("app.txt");
    const toMain = push();
    assert.notEqual(toMain.status, 0);
    assert.match(toMain.stderr, /SyntaxError/);

    git("push", "origin", ":refs/heads/landing-lease/main");
    assert.equal(git("ls-remote", "origin", "refs/heads/landing-lease/main"), "");
  }));

// spawnSync's limit counts a Mac's sleep, so a call the Mac slept under times out when it wakes.
const FAILURE = {
  commit: "HEAD at the time",
  platform: "linux",
  mode: "full",
  steps: [
    {
      name: "tests",
      outcome: "exit code 1",
      failedTests: [{ file: "a.test.ts", name: "adds – “twice”" }],
    },
  ],
};

test("a tree whose check failed stays readable on its base, with what failed, and leaves the checkout as it was", () =>
  withRoot((root) => {
    const { work, base, git, write, objects } = fixture(root);
    write("app.txt", "uncommitted\n");
    write("added.txt", "untracked\n");
    const before = git("status", "--porcelain");
    const tree = workingTree(work, objects);
    // The scratch objects go with the run, before anyone reads the tree.
    const ref = retainFailedTree(work, objects, tree, base, FAILURE);
    fs.rmSync(objects, { recursive: true });

    assert.equal(ref, `refs/t3/failed-checks/${tree}`);
    assert.equal(git("rev-parse", `${ref}^{tree}`), tree);
    assert.equal(git("rev-parse", `${ref}^`), base);
    assert.equal(git("show", `${ref}:app.txt`), "uncommitted");
    assert.equal(git("show", `${ref}:added.txt`), "untracked");
    assert.equal(
      git("log", "-1", "--format=%s|%an|%ae", ref),
      "check:changed failed|check:changed|check-changed@localhost",
    );
    assert.deepEqual(JSON.parse(git("log", "-1", "--format=%b", ref)), { base, ...FAILURE });
    assert.equal(git("status", "--porcelain"), before);
    git("gc", "-q", "--prune=now");
    assert.equal(git("show", `${ref}:added.txt`), "untracked");
  }));

test("a failed tree goes after 14 days, and the oldest go beyond 200", () =>
  withRoot((root) => {
    const { work, base, git, write, objects } = fixture(root);
    const day = 24 * 60 * 60 * 1000;
    const now = 1_800_000_000_000;
    const refs = () =>
      git("for-each-ref", "--format=%(refname)", "refs/t3/failed-checks/").split("\n");
    const fail = (text, at) => {
      write("app.txt", text);
      return retainFailedTree(work, objects, workingTree(work, objects), base, FAILURE, at);
    };
    const old = fail("old\n", now - 14 * day - 1000);
    const again = fail("again\n", now - 14 * day - 1000);
    const recent = fail("recent\n", now - 14 * day);
    assert.deepEqual(refs().sort(), [old, again, recent].sort());
    // A tree that fails again counts from its latest failure.
    fail("again\n", now);
    assert.deepEqual(refs().sort(), [again, recent].sort());

    const commit = git("rev-parse", again);
    execFileSync("git", ["update-ref", "--stdin"], {
      cwd: work,
      input: Array.from(
        { length: 199 },
        (_, index) =>
          `create refs/t3/failed-checks/${index.toString(16).padStart(40, "0")} ${commit}\n`,
      ).join(""),
    });
    const newest = fail("newest\n", now + 1000);
    assert.equal(refs().length, 200);
    assert.ok(refs().includes(newest));
    assert.ok(!refs().includes(recent));
  }));

// A commit to push, the epoch its clone's cache audit is in, and what each reader of its recorded passes answers.
const auditedFixture = (root) => {
  const { work, base, git, write, commit, pushGivingBack } = fixture(root);
  write("docs/release-notes.d/2026-11-15-second.md", SECOND_NOTE);
  const head = commit("docs/release-notes.d");
  const tree = git("rev-parse", "HEAD^{tree}");
  const audit = auditDirectory(path.join(work, ".git"));
  const gate = () => {
    try {
      requirePass(work, head, base);
      return "open";
    } catch (error) {
      return error.message;
    }
  };
  return {
    audit,
    tree,
    base,
    head,
    pushGivingBack,
    enter: (epoch) =>
      writeCacheAudit(audit, { epoch, since: "2026-12-31T00:00:00.000Z", suspended: {} }),
    record: (epoch, passed = ["a.test.ts"]) =>
      recordPass(work, tree, base, { epoch, commit: head, passed, skipped: [] }),
    answers: () => ({
      epochs: standingPasses(work, tree)
        .map(({ epoch }) => epoch)
        .toSorted(),
      passed: checkedTests(work, head, base)?.passed.toSorted(),
      covers: covers(work, head).status,
      gate: gate(),
    }),
    refused: {
      epochs: [],
      passed: undefined,
      covers: 1,
      gate: `Push to main refused: \`vp run check:changed\` has not passed for ${head.slice(0, 12)}'s tree, or replayed cached passes that a comparison found wrong since. Run it in this checkout with that commit checked out and nothing else uncommitted or untracked, then push again.`,
    },
  };
};

test("AB#22785: every reader takes a pass that replayed cached ones only while the cache audit is in its epoch", () =>
  withRoot((root) => {
    const { audit, tree, base, head, pushGivingBack, enter, record, answers, refused } =
      auditedFixture(root);
    const passed = ["a.test.ts"];

    // A clone without an audit vouches for no replayed pass.
    record("one");
    assert.deepEqual(answers(), refused);
    enter("one");
    assert.deepEqual(answers(), { epochs: ["one"], passed, covers: 0, gate: "open" });
    enter("two");
    assert.deepEqual(answers(), refused);
    assert.match(pushGivingBack().stderr, /found wrong since/);
    // A check that started before the comparison and records its pass after it.
    record("one");
    assert.deepEqual(answers(), refused);
    record("two");
    assert.deepEqual(answers(), { epochs: ["two"], passed, covers: 0, gate: "open" });
    fs.writeFileSync(path.join(audit, "cache-audit.json"), "{");
    assert.deepEqual(answers(), refused);
    // One without an epoch or its checkout is by a check:changed from before there was any, and half a file proves
    // nothing.
    const run = { commit: head, passed, skipped: [] };
    for (const [name, text] of [
      [`${tree}.${base}`, ""],
      [`${tree}.${base}`, JSON.stringify(run)],
      [`${tree}.${base}`, JSON.stringify({ epoch: null, ...run })],
      [`${tree}.${base}.id`, JSON.stringify({ checkout: "/work", ...run })],
      [`${tree}.${base}.id`, "{"],
    ]) {
      fs.writeFileSync(path.join(audit, "passed", name), text);
      assert.deepEqual(answers(), refused, text);
    }
    // One that replayed nothing owes nothing to the audit.
    record(null);
    assert.deepEqual(answers(), { epochs: [null], passed, covers: 0, gate: "open" });
  }));

for (const order of [
  ["uncached", "replayed"],
  ["replayed", "uncached"],
  ["replayed", "uncached", "replayed", "replayed"],
]) {
  test(`AB#22785: a retired pass takes no other one with it, recorded in the order ${order.join(", ")}`, () =>
    withRoot((root) => {
      const { enter, record, answers } = auditedFixture(root);
      enter("one");
      for (const kind of order) {
        if (kind === "uncached") record(null, ["uncached.test.ts"]);
        else record("one", ["replayed.test.ts"]);
      }
      assert.deepEqual(answers().passed, ["replayed.test.ts", "uncached.test.ts"]);
      enter("two");
      assert.deepEqual(answers(), {
        epochs: [null],
        passed: ["uncached.test.ts"],
        covers: 0,
        gate: "open",
      });
    }));
}

test("a pass is kept for 30 days, and one that a run is writing is not read", () =>
  withRoot((root) => {
    const { audit, tree, base, record, answers, refused } = auditedFixture(root);
    const passes = path.join(audit, "passed");
    record(null);
    const [name] = fs.readdirSync(passes);
    assert.ok(name.startsWith(`${tree}.${base}.`));
    fs.renameSync(path.join(passes, name), path.join(passes, `writing-${name}`));
    assert.deepEqual(answers(), refused);
    // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- recordPass ages files on the real clock; nothing times anything.
    const old = Date.now() / 1000 - 31 * 24 * 60 * 60;
    fs.utimesSync(path.join(passes, `writing-${name}`), old, old);
    record(null);
    assert.deepEqual(fs.readdirSync(passes).length, 1);
    assert.deepEqual(answers().epochs, [null]);
  }));

test("expired trees go without a new failure, and one that failed again meanwhile stays", (t) =>
  withRoot((root) => {
    const { work, base, git, write, objects } = fixture(root);
    const day = 24 * 60 * 60 * 1000;
    const now = 1_800_000_000_000;
    const old = now - 15 * day;
    expireFailedTrees(work, now);
    const fail = (text) => {
      write("app.txt", text);
      return retainFailedTree(work, objects, workingTree(work, objects), base, FAILURE, old);
    };
    const [, removed, again] = ["expired\n", "removed\n", "again\n"].map(fail);
    const latest = git("commit-tree", "-m", "check:changed failed", `${again}^{tree}`);
    const childProcess = require("node:child_process");
    const real = childProcess.execFileSync;
    let others = () => {
      git("update-ref", "-d", removed);
      git("update-ref", again, latest);
    };
    t.mock.method(childProcess, "execFileSync", (file, args, options) => {
      if (!args.includes("-d")) return real(file, args, options);
      const act = others;
      others = () => {};
      act();
      return real(file, args, options);
    });
    delete require.cache[require.resolve("./check-changed-receipt.cjs")];
    require("./check-changed-receipt.cjs").expireFailedTrees(work, now);
    assert.equal(
      git("for-each-ref", "--format=%(refname) %(objectname)", "refs/t3/failed-checks/"),
      `${again} ${latest}`,
    );
  }));

test("a failed tree that cannot be removed is reported", () =>
  withRoot((root) => {
    const { work, base, git, objects } = fixture(root);
    const now = 1_800_000_000_000;
    const tree = workingTree(work, objects);
    const ref = retainFailedTree(work, objects, tree, base, FAILURE, now);
    fs.writeFileSync(path.join(work, git("rev-parse", "--git-path", `${ref}.lock`)), "");
    assert.throws(() => expireFailedTrees(work, now + 15 * 24 * 60 * 60 * 1000), /cannot lock ref/);
  }));

test("a receipt read whose git call timed out once runs again past its lock, and twice fails", (t) =>
  withRoot((root) => {
    const { work, objects } = fixture(root);
    const childProcess = require("node:child_process");
    const real = childProcess.execFileSync;
    let timeouts = 1;
    t.mock.method(childProcess, "execFileSync", (file, args, options) => {
      if (!args.includes("add") || timeouts === 0) return real(file, args, options);
      timeouts -= 1;
      // A killed git leaves the lock of the index it was writing.
      fs.writeFileSync(`${options.env.GIT_INDEX_FILE}.lock`, "");
      throw Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" });
    });
    const load = () => {
      delete require.cache[require.resolve("./check-changed-receipt.cjs")];
      return require("./check-changed-receipt.cjs");
    };
    const { workingTree } = load();
    assert.match(workingTree(work, objects), /^[0-9a-f]{40}/);
    timeouts = 2;
    assert.throws(() => workingTree(work, objects), { code: "ETIMEDOUT" });
  }));

// A runaway git would hold the push the pre-push hook checks until someone noticed, so each git call the receipt
// makes, and the marked-file listing's, is killed past the landing's limit, and opens no console window on Windows.
test("every git call the receipt makes is killed past the landing's limit and hides its window", (t) =>
  withRoot((root) => {
    const { work, write, commit, objects } = fixture(root);
    write("app.txt", "two\n");
    const head = commit("app.txt");
    const childProcess = require("node:child_process");
    const limits = [];
    for (const name of ["execFileSync", "spawnSync"]) {
      const real = childProcess[name];
      t.mock.method(childProcess, name, (file, args, options) => {
        if (file === "git") {
          const { timeout, killSignal, windowsHide } = options;
          limits.push({ timeout, killSignal, windowsHide });
        }
        return real(file, args, options);
      });
    }
    // Loaded again, so they take the recording calls in place of the ones they took at first.
    for (const module of ["./check-changed-receipt.cjs", "./git-history.cjs"]) {
      delete require.cache[require.resolve(module)];
    }
    const { GIT_CALL_TIMEOUT_MS } = require("./git-limits.cjs");
    const receipt = require("./check-changed-receipt.cjs");
    receipt.workingTree(work, objects);
    assert.throws(() => receipt.requirePass(work, head, ""), /has not passed/);
    assert.equal(receipt.reviewCoverage(work, head).exitCode, 1);
    assert.ok(limits.length > 5);
    for (const limit of limits) {
      assert.deepEqual(limit, {
        timeout: GIT_CALL_TIMEOUT_MS,
        killSignal: "SIGKILL",
        windowsHide: true,
      });
    }
  }));

test("sweeps stale check-changed temp entries older than 24h while sparing fresh, unrelated, and symlink entries", () =>
  withRoot((root) => {
    const tmp = path.join(root, "tmp");
    const outside = path.join(root, "outside");
    fs.mkdirSync(tmp, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "keep.txt"), "important\n");

    const nowMs = 1_800_000_000_000;
    const oldSec = (nowMs - 25 * 60 * 60 * 1000) / 1000;
    const boundarySec = (nowMs - 24 * 60 * 60 * 1000) / 1000;
    const freshSec = (nowMs - 23 * 60 * 60 * 1000) / 1000;

    const staleNames = [
      "t3-check-changed-index-old",
      "t3-check-changed-tests-old",
      "t3-check-changed-objects-old",
      "t3-check-promotion-old",
      "t3-patch-check-old",
      "t3-cct-old",
      "t3-ccs-old",
    ];
    for (const name of staleNames) {
      const dir = path.join(tmp, name);
      fs.mkdirSync(path.join(dir, "nested"), { recursive: true });
      fs.writeFileSync(path.join(dir, "nested", "leak.bin"), "data");
      fs.utimesSync(dir, oldSec, oldSec);
    }

    const kept = [
      ["t3-check-changed-tests-fresh", freshSec],
      ["t3-ccs-boundary", boundarySec],
      ["unrelated-dir-old", oldSec],
    ];
    for (const [name, mtimeSec] of kept) {
      const dir = path.join(tmp, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "keep.txt"), "keep");
      fs.utimesSync(dir, mtimeSec, mtimeSec);
    }

    const link = path.join(tmp, "t3-ccs-link");
    fs.symlinkSync(outside, link, "junction");
    fs.utimesSync(outside, oldSec, oldSec);

    const removed = sweepStaleTempDirs({ dir: tmp, now: nowMs });
    assert.equal(removed, staleNames.length);
    for (const name of staleNames) {
      assert.equal(fs.existsSync(path.join(tmp, name)), false, `${name} should be removed`);
    }
    for (const [name] of kept) {
      assert.equal(fs.existsSync(path.join(tmp, name, "keep.txt")), true, `${name} should remain`);
    }
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.join(outside, "keep.txt")), true);
  }));

test("stale temp sweep ignores missing roots and per-entry removal errors", (t) =>
  withRoot((root) => {
    assert.equal(sweepStaleTempDirs({ dir: path.join(root, "does-not-exist") }), 0);

    const tmp = path.join(root, "tmp");
    fs.mkdirSync(tmp, { recursive: true });
    const nowMs = 1_800_000_000_000;
    const oldSec = (nowMs - 48 * 60 * 60 * 1000) / 1000;
    const locked = path.join(tmp, "t3-ccs-locked");
    const removable = path.join(tmp, "t3-ccs-ok");
    for (const dir of [locked, removable]) {
      fs.mkdirSync(dir);
      fs.utimesSync(dir, oldSec, oldSec);
    }

    const realRm = fs.rmSync;
    t.mock.method(fs, "rmSync", (target, options) => {
      if (target === locked) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return realRm(target, options);
    });
    assert.equal(sweepStaleTempDirs({ dir: tmp, now: nowMs }), 1);
    assert.equal(fs.existsSync(locked), true);
    assert.equal(fs.existsSync(removable), false);
  }));
