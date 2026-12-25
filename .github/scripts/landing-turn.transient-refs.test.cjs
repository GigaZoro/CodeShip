const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const {
  testing: { dropTransientRef, fetchMain, rebaseOnto, syncLocalAfterRemoteLand },
} = require("./landing-turn.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");
const { signalServer } = require("./landing-turn.signals.testkit.cjs");

const PREFIX = "refs/worktree/landing-turn/";
// Each reading is a whole call later, so a fetch that runs out of time fails instead of running again.
let awake = 0;
const call = { timeoutMs: 60_000, awakeClock: () => (awake += 60_000) };

/** The lock another worktree's git holds on the packed-refs file they all share; deleting any ref needs it. */
function packedRefsLock(git, cwd) {
  return path.join(
    git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    "packed-refs.lock",
  );
}

/** Holds `lock` as another git would, for `ms` past git's default one-second wait for it. */
function holdLock(lock, ms) {
  fs.writeFileSync(lock, "");
  const holder = spawn(
    process.execPath,
    ["-e", `setTimeout(() => require("node:fs").rmSync(${JSON.stringify(lock)}), ${ms})`],
    { stdio: "ignore" },
  );
  return new Promise((resolve) => holder.once("exit", resolve));
}

/** Has another worktree's fetch move `cwd`'s tracking ref of main while each fetch of `cwd` waits for its pack. */
function fetchMeanwhile(git, root, cwd) {
  const hook = path.join(root, "meanwhile.sh").replaceAll("\\", "/");
  const gitDir = git(cwd, "rev-parse", "--absolute-git-dir");
  fs.writeFileSync(
    hook,
    [
      `git --git-dir="${gitDir}" fetch -q --upload-pack=git-upload-pack origin main >&2`,
      'exec "$@"',
      "",
    ].join("\n"),
  );
  // Git reads packObjectsHook only from its command line and the user's own configuration.
  git(
    cwd,
    "config",
    "remote.origin.uploadpack",
    `git -c uploadpack.packObjectsHook='sh "${hook}"' upload-pack`,
  );
}

/** What worktree handoff refuses after a rebase; it keeps the AUTO_MERGE a finished one leaves on HEAD's tree. */
function rebaseLeftovers(git, cwd) {
  const gitPath = (name) => git(cwd, "rev-parse", "--path-format=absolute", "--git-path", name);
  const left = ["REBASE_HEAD", "CHERRY_PICK_HEAD"].filter((name) => fs.existsSync(gitPath(name)));
  const autoMerge = gitPath("AUTO_MERGE");
  if (
    fs.existsSync(autoMerge) &&
    fs.readFileSync(autoMerge, "utf8").trim() !== git(cwd, "rev-parse", "HEAD^{tree}")
  )
    left.push("AUTO_MERGE");
  return left;
}

function warningsOf(t) {
  const warnings = [];
  t.mock.method(process.stderr, "write", (chunk) => warnings.push(String(chunk)) > 0);
  return warnings;
}

// AB#11766: a landing 42 minutes in failed on `git update-ref -d` while another worktree held packed-refs.lock.
test("fetchMain waits out another worktree's packed-refs lock and leaves no ref of its own", async () => {
  const { root, git, clone, commit } = setup();
  try {
    const cwd = clone("contended");
    const mover = clone("mover");
    commit(mover, "moved.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    git(cwd, "update-ref", `${PREFIX}other-owner`, "HEAD");
    const released = holdLock(packedRefsLock(git, cwd), 2500);

    const base = await fetchMain(cwd, "origin", "main", "contended", call);
    await released;

    assert.equal(base, git(mover, "rev-parse", "HEAD"));
    assert.equal(git(cwd, "for-each-ref", "--format=%(refname)", PREFIX), `${PREFIX}other-owner`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// AB#19306: a landing 31 minutes in failed on "cannot lock ref 'refs/remotes/origin/main'", which every worktree shares.
test("fetchMain needs nothing of the shared tracking ref, and moves it on when it can", async () => {
  const { root, git, clone, commit } = setup();
  try {
    const cwd = clone("shared-ref");
    const mover = clone("mover");
    const moveMain = (file) => {
      commit(mover, file);
      git(mover, "push", "-q", "origin", "HEAD:main");
      return git(mover, "rev-parse", "HEAD");
    };
    const trackingRef = () => git(cwd, "rev-parse", "refs/remotes/origin/main");

    let main = moveMain("moved.txt");
    assert.equal(await fetchMain(cwd, "origin", "main", "free", call), main);
    assert.equal(trackingRef(), main);

    fetchMeanwhile(git, root, cwd);
    main = moveMain("moved-again.txt");
    assert.equal(await fetchMain(cwd, "origin", "main", "raced", call), main);
    assert.equal(trackingRef(), main);
    git(cwd, "config", "--unset", "remote.origin.uploadpack");

    const lock = path.join(cwd, ".git/refs/remotes/origin/main.lock");
    fs.writeFileSync(lock, "");
    const locked = moveMain("moved-once-more.txt");
    assert.equal(await fetchMain(cwd, "origin", "main", "locked", call), locked);
    assert.equal(trackingRef(), main);
    assert.equal(git(cwd, "for-each-ref", PREFIX), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("fetchMain still fails when main cannot be fetched, and leaves no ref", async () => {
  const { root, git, clone } = setup();
  try {
    const cwd = clone("missing-branch");
    await assert.rejects(fetchMain(cwd, "origin", "no-such-branch", "missing", call), /git fetch/);
    assert.equal(git(cwd, "for-each-ref", PREFIX), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// AB#13452: the landing's watch awaited its last look at main once it took the turn, which that look never ended.
test("fetchMain stops a fetch in flight once its signal aborts, and leaves no ref", async () => {
  const { root, git, clone } = setup();
  const controller = new AbortController();
  let wentOn = false;
  const signals = await signalServer(root, (name) => {
    if (name === "fetching") controller.abort();
    if (name === "went-on") wentOn = true;
  });
  try {
    const cwd = clone("aborted");
    git(
      cwd,
      "config",
      "remote.origin.uploadpack",
      [
        "upload() {",
        `  ${signals.command("fetching")}`,
        `  ${signals.notifyCommand("went-on")}`,
        "  return 1",
        "}; upload",
      ].join("\n"),
    );

    await assert.rejects(
      fetchMain(cwd, "origin", "main", "aborted", { ...call, signal: controller.signal }),
      /git fetch failed/,
    );
    await signals.idle();

    assert.equal(wentOn, false, "the fetch went on after its signal aborted");
    assert.equal(git(cwd, "for-each-ref", PREFIX), "");
  } finally {
    await signals.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// AB#11346: git detached its automatic maintenance from main's fetch, still holding the fetch's output.
test("fetchMain starts no automatic maintenance", async () => {
  const { root, git, clone, commit } = setup();
  const trace = path.join(root, "trace.txt");
  const traced = process.env.GIT_TRACE;
  try {
    const cwd = clone("maintained");
    git(cwd, "config", "maintenance.auto", "true");
    const mover = clone("mover");
    commit(mover, "moved.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    process.env.GIT_TRACE = trace;

    const base = await fetchMain(cwd, "origin", "main", "maintained", call);

    assert.equal(base, git(mover, "rev-parse", "HEAD"));
    assert.match(fs.readFileSync(trace, "utf8"), /\bfetch\b/);
    assert.doesNotMatch(fs.readFileSync(trace, "utf8"), /\bmaintenance run\b/);
  } finally {
    if (traced === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = traced;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a transient ref waits for the lock, a missing one does not, and a lock held past the wait only warns", async (t) => {
  const { root, git, clone } = setup();
  try {
    const cwd = clone("drop");
    const ref = `${PREFIX}dropped`;
    const lock = packedRefsLock(git, cwd);
    const warnings = warningsOf(t);

    git(cwd, "update-ref", ref, "HEAD");
    const released = holdLock(lock, 2500);
    await dropTransientRef(cwd, ref);
    await released;
    assert.equal(git(cwd, "for-each-ref", PREFIX), "");

    // A stopped fetch never wrote its ref: nothing waits on a lock that is never let go.
    fs.writeFileSync(lock, "");
    await dropTransientRef(cwd, `${PREFIX}never-written`);
    assert.deepEqual(warnings, []);

    git(cwd, "update-ref", ref, "HEAD");
    await dropTransientRef(cwd, ref, { lockWaitMs: 0 });
    assert.equal(git(cwd, "for-each-ref", "--format=%(refname)", PREFIX), ref);
    assert.match(
      warnings.join(""),
      /could not delete \S+ \(`git -C .+ update-ref -d \S+` removes it\)/,
    );
    assert.match(warnings.join(""), /packed-refs\.lock/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a rebase under another worktree's packed-refs lock leaves nothing that blocks handoff", async () => {
  const { root, git, clone, commit } = setup();
  try {
    const cwd = clone("rebased");
    const mover = clone("moved-main");
    commit(mover, "moved.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    commit(cwd, "topic.txt");
    git(cwd, "fetch", "-q", "origin", "main");
    const base = git(cwd, "rev-parse", "origin/main");
    // Past the three deletions of a one-commit rebase at git's default one-second wait each.
    const released = holdLock(packedRefsLock(git, cwd), 4000);

    await rebaseOnto(cwd, base);
    await released;

    assert.equal(git(cwd, "rev-parse", "HEAD~1"), base);
    assert.deepEqual(rebaseLeftovers(git, cwd), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a rebase whose abort meets another worktree's packed-refs lock leaves nothing that blocks handoff", async () => {
  const { root, git, clone } = setup();
  try {
    const cwd = clone("conflicted");
    const mover = clone("conflicting-main");
    const change = (dir, text) => {
      fs.writeFileSync(path.join(dir, "base.txt"), `${text}\n`);
      git(dir, "commit", "-qam", text);
    };
    change(mover, "main");
    git(mover, "push", "-q", "origin", "HEAD:main");
    change(cwd, "topic");
    const tip = git(cwd, "rev-parse", "HEAD");
    git(cwd, "fetch", "-q", "origin", "main");
    const stopped = git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "rebase-merge");
    let released;
    // Taken as the abort starts, past its five deletions at git's default one-second wait each: one held from the
    // rebase's start runs out while the rebase still waits on it.
    const trackChild = () => {
      if (!released && fs.existsSync(stopped)) released = holdLock(packedRefsLock(git, cwd), 5000);
      return () => {};
    };

    await assert.rejects(rebaseOnto(cwd, git(cwd, "rev-parse", "origin/main"), { trackChild }), {
      landingStatus: "conflict",
    });
    assert.ok(released, "the abort never met the lock");
    await released;

    assert.equal(git(cwd, "rev-parse", "HEAD"), tip);
    assert.deepEqual(rebaseLeftovers(git, cwd), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("syncing to a remote landing under another worktree's packed-refs lock leaves nothing that blocks handoff", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const cwd = clone("synced");
    const mover = clone("remote-lander");
    git(cwd, "switch", "-q", "-c", "cs/synced");
    commit(cwd, "mine.txt");
    const tip = git(cwd, "rev-parse", "HEAD");
    // As the rebase before a landing leaves it; handoff keeps it only while HEAD stays on that tree.
    git(cwd, "update-ref", "AUTO_MERGE", git(cwd, "rev-parse", "HEAD^{tree}"));
    commit(mover, "landed.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    const landedCommit = git(origin, "rev-parse", "main");
    // Past the fetch and the two deletions `reset --keep` makes at git's default one-second wait each.
    const released = holdLock(packedRefsLock(git, cwd), 4000);

    await syncLocalAfterRemoteLand({
      cwd,
      remote: "origin",
      branch: "main",
      tip,
      topic: "cs/synced",
      landedCommit,
    });
    await released;

    assert.equal(git(cwd, "rev-parse", "HEAD"), landedCommit);
    assert.deepEqual(rebaseLeftovers(git, cwd), []);
    assert.equal(git(cwd, "for-each-ref", PREFIX), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("syncing to a remote landing goes on when another worktree's fetch moves the shared tracking ref", async () => {
  const { root, git, clone, commit } = setup();
  try {
    const cwd = clone("raced-sync");
    const mover = clone("remote-lander");
    git(cwd, "switch", "-q", "-c", "cs/raced");
    commit(cwd, "mine.txt");
    const tip = git(cwd, "rev-parse", "HEAD");
    commit(mover, "landed.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    const landedCommit = git(mover, "rev-parse", "HEAD");
    fetchMeanwhile(git, root, cwd);

    await syncLocalAfterRemoteLand({
      cwd,
      remote: "origin",
      branch: "main",
      tip,
      topic: "cs/raced",
      landedCommit,
    });

    assert.equal(git(cwd, "rev-parse", "HEAD"), landedCommit);
    assert.equal(git(cwd, "for-each-ref", PREFIX), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// AB#12959: a remote worker stopped while the cleanup waits out the lock must find the rebased head already recorded.
test("a rebase reports its head before clearing refs that wait out another worktree's packed-refs lock", async () => {
  const { root, git, clone, commit } = setup();
  try {
    const cwd = clone("reported");
    const mover = clone("reported-main");
    commit(mover, "moved.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    commit(cwd, "topic.txt");
    git(cwd, "fetch", "-q", "origin", "main");
    const base = git(cwd, "rev-parse", "origin/main");
    // Held until the head is reported: the cleanup can clear the refs only if the report came first.
    const lock = packedRefsLock(git, cwd);
    fs.writeFileSync(lock, "");
    const reports = [];

    await rebaseOnto(cwd, base, {
      onRebasedHead: (head) => {
        reports.push(head);
        fs.rmSync(lock, { force: true });
      },
    });

    assert.deepEqual(reports, [git(cwd, "rev-parse", "HEAD")]);
    assert.deepEqual(rebaseLeftovers(git, cwd), [], "the head was reported only after the cleanup");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
