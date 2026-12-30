const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawnSync } = require("node:child_process");
const { TIMED_OUT_STATUS } = require("./bounded-git.cjs");
const { GIT_OUTPUT_MAX_BYTES } = require("./git-limits.cjs");
const fs = require("node:fs");
const path = require("node:path");
const { bindLanding, release, tryAcquire } = require("./landing-turn.api.testkit.cjs");
const { ELSEWHERE } = require("./landing-turn.env.testkit.cjs");
const { copyLanderScripts, setup } = require("./landing-turn.repo.testkit.cjs");

const MIGRATIONS_FILE = "apps/server/src/persistence/Migrations.ts";

// Capture the stub in just this copy of the lander. The fixture and its real git calls keep their own spawnSync.
function withProbeSpawn(t, root, run) {
  copyLanderScripts(root);
  const stub = t.mock.method(require("node:child_process"), "spawnSync", run);
  try {
    return require(path.join(root, ".github/scripts/landing-turn.cjs"));
  } finally {
    stub.mock.restore();
  }
}

test("bounded git reserves exit 1 for a real git exit even when a signal follows conflict output", (t) => {
  const { root } = setup();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wrapper = path.join(root, "bounded-git.cjs");
  fs.copyFileSync(require.resolve("./bounded-git.cjs"), wrapper);
  fs.writeFileSync(
    path.join(root, "process-tree.cjs"),
    `exports.spawnTree = () => {
      process.stdout.write("a".repeat(40) + "\\0file.txt\\0\\0");
      return { stop() {}, done: Promise.resolve({ code: null, signal: "SIGTERM", stopped: false }) };
    };`,
  );
  const result = spawnSync(process.execPath, [wrapper, "30000", "merge-tree"], {
    encoding: "utf8",
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
  });
  assert.match(result.stdout, /file\.txt/);
  assert.ok(result.status > 1, `interrupted git returned ${result.status}`);
});

test("the conflict probe distinguishes clean merges, conflict paths and unavailable git", (t) => {
  const { root } = setup();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tree = "a".repeat(40);
  const conflict = `${tree}\0 leading space\0other.txt\0\0message\0`;
  let response;
  const calls = [];
  const {
    testing: { conflictsWith },
  } = withProbeSpawn(t, root, (_command, args, options) => {
    calls.push(options);
    if (args.includes("merge-base")) return { status: 128, stdout: "", stderr: "missing object" };
    return { stdout: "", stderr: "", ...response };
  });
  const probe = (result) => {
    response = result;
    return conflictsWith(root, "main");
  };
  const unknown = { kind: "unknown", reason: "probe_unavailable" };
  for (const result of [
    { status: 128 },
    { status: 129, stdout: conflict },
    { status: 1 },
    { status: 1, stdout: `${tree}\0truncated` },
    { status: 1, stdout: `${tree}\0${MIGRATIONS_FILE}\0\0` },
    { status: TIMED_OUT_STATUS, stdout: conflict },
    { status: null, signal: "SIGTERM" },
    { status: null, error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }) },
    { status: null, error: Object.assign(new Error("spawn"), { code: "ENOENT" }) },
  ]) {
    assert.deepEqual(probe(result), unknown, `unavailable merge-tree exit ${result.status}`);
  }
  assert.deepEqual(probe({ status: 0, stdout: tree }), { kind: "clean" });
  assert.deepEqual(probe({ status: 1, stdout: conflict }), {
    kind: "conflict",
    files: [" leading space", "other.txt"],
  });
  assert.deepEqual(
    probe({ status: 1, stdout: `${tree}\0${MIGRATIONS_FILE}\0shared.txt\0\0` }),
    {
      kind: "conflict",
      files: ["shared.txt"],
    },
    "keep a known conflict when the migration check fails",
  );
  for (const options of calls) {
    assert.ok(Number.isFinite(options.timeout) && options.timeout > 0);
    assert.equal(options.maxBuffer, GIT_OUTPUT_MAX_BYTES);
  }
});

test("a directory rename conflict can have a valid tree and no unmerged paths", (t) => {
  const { root } = setup();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const {
    testing: { conflictsWith },
  } = withProbeSpawn(t, root, () => ({
    status: 1,
    stdout: [
      "a".repeat(40),
      "",
      "1",
      "src",
      "CONFLICT (directory rename split)",
      "message",
      "",
    ].join("\0"),
    stderr: "",
  }));
  assert.deepEqual(
    conflictsWith(root, "main"),
    { kind: "conflict", files: [] },
    "recognize a pathless conflict",
  );
});

test("an unreadable registry object leaves the migration conflict unresolved", (t) => {
  const { root } = setup();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tree = "a".repeat(40);
  const {
    testing: { conflictsWith },
  } = withProbeSpawn(t, root, (_command, args) => {
    if (args.includes("merge-tree")) {
      return { status: 1, stdout: `${tree}\0${MIGRATIONS_FILE}\0\0`, stderr: "" };
    }
    if (args.includes("show")) return { status: 128, stdout: "", stderr: "missing object" };
    if (args.includes("ls-tree")) {
      return { status: 0, stdout: `100644 blob ${tree}\t${MIGRATIONS_FILE}\n`, stderr: "" };
    }
    return { status: 0, stdout: args.includes("merge-base") ? tree : "1", stderr: "" };
  });
  assert.deepEqual(conflictsWith(root, "main"), { kind: "unknown", reason: "probe_unavailable" });
});

test("a registry deleted on main cannot be renumbered and stays alongside other conflicts", (t) => {
  const { root, clone, git } = setup();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = clone("mine");
  const registry = path.join(cwd, MIGRATIONS_FILE);
  fs.mkdirSync(path.dirname(registry), { recursive: true });
  fs.writeFileSync(registry, "old\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "registry");
  git(cwd, "branch", "topic");
  git(cwd, "rm", "-q", MIGRATIONS_FILE);
  fs.writeFileSync(path.join(cwd, "base.txt"), "theirs\n");
  git(cwd, "commit", "-qam", "remove registry");
  git(cwd, "switch", "-q", "topic");
  fs.writeFileSync(registry, "edited\n");
  fs.writeFileSync(path.join(cwd, "base.txt"), "mine\n");
  git(cwd, "commit", "-qam", "edit registry");
  const {
    testing: { conflictsWith },
  } = require("./landing-turn.cjs");
  assert.deepEqual(
    conflictsWith(cwd, "main"),
    {
      kind: "conflict",
      files: [MIGRATIONS_FILE, "base.txt"],
    },
    "keep both conflicts on registry deletion",
  );
});

test("a failed overlap scan reports probe_unavailable and discards partial git output", (t) => {
  const { root, clone, git, commit } = setup();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = clone("mine");
  const base = git(cwd, "rev-parse", "HEAD");
  commit(cwd, "shared.txt");
  const peer = path.join(root, "peer");
  git(cwd, "worktree", "add", "-q", "-b", "peer", peer, base);
  commit(peer, "shared.txt");
  const calls = [];
  let failing;
  const { overlappingWorktrees } = withProbeSpawn(t, root, (command, args, options) => {
    calls.push(options);
    if (args.includes(failing)) {
      return {
        status: null,
        stdout: "partial",
        stderr: "",
        error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
      };
    }
    return spawnSync(command, args, options);
  });
  for (const command of ["diff", "rev-parse", "worktree", "for-each-ref"]) {
    failing = command;
    const reports = [];
    const overlaps = overlappingWorktrees({ cwd, base, report: (text) => reports.push(text) });
    assert.deepEqual(
      overlaps.map(({ branch }) => branch),
      command === "for-each-ref" ? ["peer"] : [],
    );
    assert.match(reports.join("\n"), /probe_unavailable/, command);
  }
  for (const options of calls) {
    assert.ok(Number.isFinite(options.timeout) && options.timeout > 0);
    assert.equal(options.maxBuffer, GIT_OUTPUT_MAX_BYTES);
    assert.equal(options.env.GIT_NO_LAZY_FETCH, "1");
    assert.equal(options.env.GIT_ALLOW_PROTOCOL, "");
  }
});

test("the overlap scan stops starting git processes once its shared budget runs out", (t) => {
  const { root } = setup();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let elapsed = 0;
  const calls = [];
  const { overlappingWorktrees } = withProbeSpawn(t, root, (_command, args, options) => {
    calls.push(args);
    elapsed += options.timeout;
    return { status: 0, stdout: "shared.txt", stderr: "" };
  });
  t.mock.method(performance, "now", () => elapsed);
  const reports = [];
  overlappingWorktrees({ cwd: root, base: "main", report: (text) => reports.push(text) });
  assert.equal(calls.length, 1);
  assert.match(reports.join("\n"), /probe_unavailable/);
});

test("a conflict during pre-wait checks stops both before the turn and leaves the topic alone", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = clone("lander");
  const mover = clone("mover");
  commit(cwd, "shared.txt");
  const head = git(cwd, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(mover, "shared.txt"), "theirs\n");
  git(mover, "add", ".");
  git(mover, "commit", "-qm", "theirs");
  copyLanderScripts(root);
  const tree = require(path.join(root, ".github/scripts/process-tree.cjs"));
  const { spawnTree } = tree;
  const checked = Promise.withResolvers();
  const windows = Promise.withResolvers();
  let moved = false;
  t.mock.method(tree, "spawnTree", (command, args, options) => {
    // A watcher that looks only at the sync lease misses the conflict.
    if (moved && args.includes("ls-remote") && !args.includes("refs/heads/main"))
      checked.resolve(false);
    return spawnTree(command, args, options);
  });
  const script = bindLanding(require(path.join(root, ".github/scripts/landing-turn.cjs")));
  const result = await script.land({
    cwd,
    remote: origin,
    conflictWatchMs: 20,
    check: async (_turn, _base, _budget, _directory, signal) => {
      await windows.promise;
      signal.addEventListener("abort", () => checked.resolve(false), { once: true });
      git(mover, "push", "-q", "origin", "HEAD:main");
      moved = true;
      return checked.promise;
    },
    windowsCheck: ({ signal }) =>
      new Promise((resolve) => {
        windows.resolve();
        signal.addEventListener("abort", () => resolve({ status: "aborted" }), { once: true });
      }),
  });
  assert.deepEqual(result, { status: "conflict", files: ["shared.txt"] });
  assert.equal(git(cwd, "rev-parse", "HEAD"), head);
  assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
});

test("a queued lander retries an unavailable conflict probe against the same main", async (t) => {
  const { root, origin, git, clone } = setup();
  try {
    const lander = clone("lander");
    const holder = clone("holder");
    const mover = clone("mover");
    fs.writeFileSync(path.join(lander, "shared.txt"), "mine\n");
    git(lander, "add", ".");
    git(lander, "commit", "-qm", "mine");
    const holding = tryAcquire({
      cwd: holder,
      remote: origin,
      runId: "holder",
      machine: ELSEWHERE,
    });
    assert.ok(holding);
    let probes = 0;
    const script = withProbeSpawn(t, root, (command, args, options) => {
      if (args.includes("merge-tree") && args.includes("-z") && ++probes === 1) {
        return { status: 129, stdout: "", stderr: "unsupported" };
      }
      return spawnSync(command, args, options);
    });
    let pushed = false;
    let looks = 0;
    const reports = [];
    const result = await bindLanding(script).land({
      cwd: lander,
      remote: origin,
      check: () => {
        if (!pushed) {
          pushed = true;
          fs.writeFileSync(path.join(mover, "shared.txt"), "theirs\n");
          git(mover, "add", ".");
          git(mover, "commit", "-qm", "theirs");
          git(mover, "push", "-q", "origin", "HEAD:main");
        }
        return true;
      },
      pollMs: 20,
      conflictWatchMs: 20,
      report: (text) => reports.push(text),
      onConflictLook: () => {
        if (++looks === 3) release({ cwd: holder, remote: origin }, holding);
      },
    });
    assert.match(reports.join("\n"), /probe_unavailable/);
    assert.equal(probes, 2);
    assert.equal(result.status, "conflict");
    assert.deepEqual(result.files, ["shared.txt"]);
    assert.equal(git(lander, "status", "--porcelain"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
