const assert = require("node:assert/strict");
const { test } = require("node:test");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_PRESERVED,
  REMOTE_RUN_STARTUP_GRACE_MS,
  deleteRefChecked,
  isFreshRef,
  listWorktreesPorcelain,
  recordRebasedHead,
  runGit,
  sweepRemoteLandings,
  teardownRemoteRun,
  writeRunMeta,
} = require("./remote-landing-cleanup.cjs");
const { GIT_OUTPUT_MAX_BYTES, GIT_CALL_LIMITS } = require("./git-history.cjs");
const { POSIX_ONLY } = require("./landing-turn.env.testkit.cjs");
const { checkoutFixture, setup } = require("./landing-turn.repo.testkit.cjs");
const { land, main } = require("./landing-turn.api.testkit.cjs");

const DEAD_PID = "99999999";

function setMtime(target, ms) {
  const sec = ms / 1000;
  fs.utimesSync(target, sec, sec);
}

function setEntryTreeMtime(dir, ms) {
  for (const name of fs.readdirSync(dir)) {
    setMtime(path.join(dir, name), ms);
  }
  setMtime(dir, ms);
}

test("a sweep never treats age, a reused branch name or a run manifest alone as permission to discard work", () => {
  const { root, dir, first, git, listed } = checkoutFixture();
  try {
    const tmpBase = path.join(root, "runs");
    fs.mkdirSync(tmpBase);
    const makeRun = (pid = DEAD_PID) => {
      const branch = `remote-land-${randomUUID()}`;
      const runDir = path.join(tmpBase, `t3-${branch}`);
      const wt = path.join(runDir, branch);
      fs.mkdirSync(runDir);
      fs.writeFileSync(path.join(runDir, "pid"), String(pid));
      const tmpRef = `refs/tmp/${branch}`;
      writeRunMeta({ remoteDir: dir, runDir, branch, tmpRef, tip: first });
      git(dir, "update-ref", tmpRef, first);
      git(dir, "worktree", "add", "-q", "-b", branch, wt, first);
      return { wt, branch, runDir, tmpRef };
    };
    const live = makeRun(process.pid);
    const dirty = makeRun();
    fs.writeFileSync(path.join(dirty.wt, "keep.txt"), "keep me");
    const moved = makeRun();
    git(moved.wt, "commit", "--allow-empty", "-qm", "work after the run");
    const changed = git(moved.wt, "rev-parse", "HEAD");
    const incomplete = makeRun();
    const { runDir, branch, tmpRef } = incomplete;
    writeRunMeta({ remoteDir: dir, runDir, branch, tmpRef });
    git(dir, "update-ref", "-d", tmpRef, first);
    git(incomplete.wt, "commit", "--allow-empty", "-qm", "unmerged work with no recorded tip");
    const unmerged = git(incomplete.wt, "rev-parse", "HEAD");
    const mismatch = makeRun();
    writeRunMeta({
      remoteDir: dir,
      runDir: mismatch.runDir,
      branch: "remote-land-debug",
      tmpRef: "refs/tmp/remote-land-debug",
      tip: first,
    });
    git(dir, "branch", "remote-land-debug", first);

    const later = fs.statSync(tmpBase).mtimeMs + 3 * 24 * 60 * 60 * 1000;
    assert.equal(sweepRemoteLandings({ cwd: dir, tmpDirs: [tmpBase], now: () => later }), EXIT_OK);
    assert.ok(listed().includes(incomplete.wt), "missing tip must preserve unmerged work");
    assert.equal(teardownRemoteRun({ remoteDir: dir, runDir, removeRunDir: true }), EXIT_PRESERVED);
    assert.equal(git(dir, "rev-parse", "--verify", branch), unmerged);
    for (const run of [live, dirty, moved, mismatch]) {
      assert.ok(listed().includes(run.wt), `missing checkout: ${run.branch}`);
      assert.equal(git(dir, "rev-parse", "--verify", run.tmpRef), first);
    }
    assert.equal(fs.readFileSync(path.join(dirty.wt, "keep.txt"), "utf8"), "keep me");
    assert.equal(git(dir, "rev-parse", "--verify", moved.branch), changed);
    assert.equal(git(dir, "rev-parse", "--verify", "remote-land-debug"), first);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#9100: mismatch and same-path replacement fixtures are preserved across sweep, teardown, and stop", () => {
  const { root, dir, first, git, listed } = checkoutFixture();
  try {
    const tmpBase = path.join(root, "remote-tmp");
    fs.mkdirSync(tmpBase, { recursive: true });
    const nowMs = fs.statSync(tmpBase).mtimeMs;

    // Create an unmerged commit for unrelated human branches.
    git(dir, "switch", "-q", "-c", "tmp-human", first);
    fs.writeFileSync(path.join(dir, "human.txt"), "important\n");
    git(dir, "add", "human.txt");
    git(dir, "commit", "-qm", "human work");
    const humanOid = git(dir, "rev-parse", "HEAD");
    git(dir, "switch", "-q", "main");
    git(dir, "branch", "-D", "tmp-human");
    git(dir, "update-ref", "refs/heads/remote-land-debug", humanOid);

    // 1. Run folder with unexpected `remote-land-debug/keep.txt` subdir and mismatched worktree checkout on `cs/replacement`
    // at the exact expected new-layout path `$RUN_DIR/remote-land-<uuid>`.
    const runUuid = randomUUID();
    const runBranch = `remote-land-${runUuid}`;
    const runDir = path.join(tmpBase, `t3-${runBranch}`);
    const expectedWt = path.join(runDir, runBranch);
    const debugSubdir = path.join(runDir, "remote-land-debug");
    fs.mkdirSync(debugSubdir, { recursive: true });
    fs.writeFileSync(path.join(debugSubdir, "keep.txt"), "keep-debug\n");
    fs.writeFileSync(path.join(runDir, "pid"), `${DEAD_PID}\n`);
    writeRunMeta({
      remoteDir: dir,
      runDir,
      branch: runBranch,
      tmpRef: `refs/tmp/${runBranch}`,
      tip: first,
    });
    git(dir, "worktree", "add", "-q", "-b", "cs/replacement", expectedWt, first);
    fs.writeFileSync(path.join(expectedWt, "keep-replacement.txt"), "keep-new\n");

    // 2. Legacy run folder whose `worktree` path was replaced in place by `cs/legacy-replacement` and also holds
    // an unrelated `remote-land-debug` git checkout subdir inside the run folder.
    const legacyRunDir = path.join(tmpBase, "t3-remote-land-legacy_rep");
    const legacyWt = path.join(legacyRunDir, "worktree");
    const legacyDebugWt = path.join(legacyRunDir, "remote-land-debug");
    fs.mkdirSync(legacyRunDir, { recursive: true });
    fs.writeFileSync(path.join(legacyRunDir, "pid"), `${DEAD_PID}\n`);
    fs.writeFileSync(path.join(legacyRunDir, "remote-dir"), `${dir}\n`);
    git(dir, "worktree", "add", "-q", "-b", "cs/legacy-replacement", legacyWt, first);
    fs.writeFileSync(path.join(legacyWt, "keep-legacy.txt"), "keep-legacy\n");
    git(dir, "worktree", "add", "-q", legacyDebugWt, "remote-land-debug");
    fs.writeFileSync(path.join(legacyDebugWt, "keep.txt"), "keep-debug-wt\n");

    // 3. Run folder with only an unexpected `remote-land-debug/keep.txt` (no expected worktree) on dead run.
    const extraOnlyUuid = randomUUID();
    const extraOnlyBranch = `remote-land-${extraOnlyUuid}`;
    const extraOnlyDir = path.join(tmpBase, `t3-${extraOnlyBranch}`);
    const extraOnlyDebug = path.join(extraOnlyDir, "remote-land-debug");
    fs.mkdirSync(extraOnlyDebug, { recursive: true });
    fs.writeFileSync(path.join(extraOnlyDebug, "keep.txt"), "must-stay\n");
    fs.writeFileSync(path.join(extraOnlyDir, "pid"), `${DEAD_PID}\n`);
    writeRunMeta({
      remoteDir: dir,
      runDir: extraOnlyDir,
      branch: extraOnlyBranch,
      tmpRef: `refs/tmp/${extraOnlyBranch}`,
      tip: first,
    });

    // Mode A: sweepRemoteLandings
    assert.equal(
      sweepRemoteLandings({ remoteDir: dir, tmpDirs: [tmpBase], now: () => nowMs }),
      EXIT_OK,
    );
    // Mode B: direct teardown (`one`)
    assert.equal(
      teardownRemoteRun({
        remoteDir: dir,
        runDir,
        branch: runBranch,
        tmpRef: `refs/tmp/${runBranch}`,
        tip: first,
        removeRunDir: false,
        now: () => nowMs,
      }),
      EXIT_PRESERVED,
    );
    // Mode C: dead-run stop (`stop-dead`) on all three folders
    assert.equal(
      teardownRemoteRun({
        remoteDir: dir,
        runDir,
        removeRunDir: true,
        now: () => nowMs,
      }),
      EXIT_PRESERVED,
    );
    assert.equal(
      teardownRemoteRun({
        remoteDir: dir,
        runDir: legacyRunDir,
        removeRunDir: true,
        now: () => nowMs,
      }),
      EXIT_PRESERVED,
    );
    assert.equal(
      teardownRemoteRun({
        remoteDir: dir,
        runDir: extraOnlyDir,
        removeRunDir: true,
        now: () => nowMs,
      }),
      EXIT_PRESERVED,
    );

    // Every replacement checkout, unexpected subdir, and unrelated unmerged branch survived all three modes.
    const listedAfter = listed();
    assert.equal(listedAfter.includes(path.resolve(expectedWt)), true);
    assert.equal(listedAfter.includes(path.resolve(legacyWt)), true);
    assert.equal(listedAfter.includes(path.resolve(legacyDebugWt)), true);
    assert.equal(
      fs.readFileSync(path.join(expectedWt, "keep-replacement.txt"), "utf8"),
      "keep-new\n",
    );
    assert.equal(fs.readFileSync(path.join(debugSubdir, "keep.txt"), "utf8"), "keep-debug\n");
    assert.equal(fs.readFileSync(path.join(legacyWt, "keep-legacy.txt"), "utf8"), "keep-legacy\n");
    assert.equal(fs.readFileSync(path.join(legacyDebugWt, "keep.txt"), "utf8"), "keep-debug-wt\n");
    assert.equal(fs.readFileSync(path.join(extraOnlyDebug, "keep.txt"), "utf8"), "must-stay\n");
    assert.equal(git(dir, "rev-parse", "--verify", "refs/heads/remote-land-debug"), humanOid);
    assert.equal(git(dir, "rev-parse", "--verify", "refs/heads/cs/replacement"), first);
    assert.equal(git(dir, "rev-parse", "--verify", "refs/heads/cs/legacy-replacement"), first);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#9100: concurrent ref advancement, checked-out branch protection, graft history spoofing, and reftable preservation", () => {
  const { root, dir, first, git } = checkoutFixture();
  try {
    const tmpBase = path.join(root, "remote-tmp");
    fs.mkdirSync(tmpBase, { recursive: true });
    const common = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const originMain = git(dir, "rev-parse", "refs/remotes/origin/main");
    const nowMs = fs.statSync(tmpBase).mtimeMs;
    const oldMs = nowMs - 10 * 60 * 1000;

    // Create an unmerged commit to advance refs onto and test graft spoofing.
    git(dir, "switch", "-q", "-c", "tmp-adv", first);
    fs.writeFileSync(path.join(dir, "advanced.txt"), "advanced\n");
    git(dir, "add", "advanced.txt");
    git(dir, "commit", "-qm", "advanced work");
    const advancedOid = git(dir, "rev-parse", "HEAD");
    git(dir, "switch", "-q", "main");
    git(dir, "branch", "-D", "tmp-adv");

    // 1. Concurrent ref advancement during direct teardown (`one`): branch moves to `advancedOid` right before delete.
    const tdUuid = randomUUID();
    const tdBranch = `remote-land-${tdUuid}`;
    const tdDir = path.join(tmpBase, `t3-${tdBranch}`);
    const tdWt = path.join(tdDir, tdBranch);
    fs.mkdirSync(tdDir, { recursive: true });
    writeRunMeta({
      remoteDir: dir,
      runDir: tdDir,
      branch: tdBranch,
      tmpRef: `refs/tmp/${tdBranch}`,
      tip: first,
    });
    git(dir, "update-ref", `refs/tmp/${tdBranch}`, first);
    git(dir, "worktree", "add", "-q", "-B", tdBranch, tdWt, first);

    let tdAdvanced = false;
    const tdCode = teardownRemoteRun({
      remoteDir: dir,
      runDir: tdDir,
      branch: tdBranch,
      tmpRef: `refs/tmp/${tdBranch}`,
      tip: first,
      removeRunDir: false,
      now: () => nowMs,
      execGit: (cwd, args, opts) => {
        if (!tdAdvanced && args[0] === "update-ref" && args.at(-2) === `refs/heads/${tdBranch}`) {
          tdAdvanced = true;
          git(dir, "update-ref", `refs/heads/${tdBranch}`, advancedOid);
        }
        return runGit(cwd, args, opts);
      },
    });
    assert.equal(tdAdvanced, true);
    assert.equal(tdCode, EXIT_PRESERVED);
    assert.equal(git(dir, "rev-parse", "--verify", `refs/heads/${tdBranch}`), advancedOid);

    // 2. Concurrent ref advancement during sweepRemoteLandings on a positively owned dead worktree.
    const swUuid = randomUUID();
    const swBranch = `remote-land-${swUuid}`;
    const swDir = path.join(tmpBase, `t3-${swBranch}`);
    const swWt = path.join(swDir, swBranch);
    fs.mkdirSync(swDir, { recursive: true });
    fs.writeFileSync(path.join(swDir, "pid"), `${DEAD_PID}\n`);
    writeRunMeta({
      remoteDir: dir,
      runDir: swDir,
      branch: swBranch,
      tmpRef: `refs/tmp/${swBranch}`,
      tip: first,
    });
    git(dir, "update-ref", `refs/tmp/${swBranch}`, first);
    git(dir, "worktree", "add", "-q", "-B", swBranch, swWt, first);

    let swAdvanced = false;
    const swCode = sweepRemoteLandings({
      remoteDir: dir,
      tmpDirs: [tmpBase],
      now: () => nowMs,
      execGit: (cwd, args, opts) => {
        if (!swAdvanced && args[0] === "update-ref" && args.at(-2) === `refs/heads/${swBranch}`) {
          swAdvanced = true;
          git(dir, "update-ref", `refs/heads/${swBranch}`, advancedOid);
        }
        return runGit(cwd, args, opts);
      },
    });
    assert.equal(swAdvanced, true);
    assert.equal(swCode, EXIT_OK);
    assert.equal(git(dir, "rev-parse", "--verify", `refs/heads/${swBranch}`), advancedOid);

    // 3. Checked-out branch protection: deleteRefChecked refuses to delete a branch checked out in another worktree.
    const coBranch = `remote-land-${randomUUID()}`;
    const coWt = path.join(root, "checked-out-elsewhere");
    git(dir, "worktree", "add", "-q", "-B", coBranch, coWt, first);
    const wtList = listWorktreesPorcelain(dir);
    assert.ok(wtList);
    const delCo = deleteRefChecked(dir, `refs/heads/${coBranch}`, {
      expectedOid: first,
      checkedOutBranches: wtList.checkedOutBranches,
    });
    assert.deepEqual(delCo, { ok: true, status: "preserved-checked-out" });
    assert.equal(git(dir, "rev-parse", "--verify", `refs/heads/${coBranch}`), first);

    // 4. Graft history spoofing: `.git/info/grafts` makes `advancedOid` look like an ancestor of `origin/main`,
    // proving raw git is fooled while `sweepRemoteLandings` (using `REAL_HISTORY_ENV`) preserves the unmerged branch.
    const graftBranch = `remote-land-${randomUUID()}`;
    git(dir, "update-ref", `refs/heads/${graftBranch}`, advancedOid);
    setMtime(path.join(common, "refs", "heads", graftBranch), oldMs);
    fs.mkdirSync(path.join(common, "info"), { recursive: true });
    fs.writeFileSync(path.join(common, "info", "grafts"), `${originMain} ${advancedOid}\n`);
    const rawSpoofed = spawnSync(
      "git",
      ["-C", dir, "merge-base", "--is-ancestor", advancedOid, "refs/remotes/origin/main"],
      { encoding: "utf8", maxBuffer: GIT_OUTPUT_MAX_BYTES, ...GIT_CALL_LIMITS },
    );
    assert.equal(rawSpoofed.status, 0, "graft witness must spoof plain git merge-base");

    assert.equal(
      sweepRemoteLandings({ remoteDir: dir, tmpDirs: [tmpBase], now: () => nowMs }),
      EXIT_OK,
    );
    assert.equal(
      git(dir, "rev-parse", "--verify", `refs/heads/${graftBranch}`),
      advancedOid,
      "REAL_HISTORY_ENV must ignore grafts and preserve unmerged UUID branch",
    );

    // 5. Ref freshness fails closed when neither loose nor packed-refs exists (simulated reftable / unreadable store).
    const emptyGitDir = path.join(root, "no-file-refs");
    fs.mkdirSync(emptyGitDir, { recursive: true });
    assert.equal(
      isFreshRef(emptyGitDir, "refs/heads/remote-land-missing", nowMs, 300_000),
      true,
      "unreadable/non-file ref age must fail closed as fresh",
    );

    // 6. Real reftable repo (when supported by git) preserves fresh refs & checked-out branches
    // despite placeholder `ref: refs/heads/.invalid` HEAD files and absent loose/packed ref timestamps.
    const rtRepo = path.join(root, "reftable-repo");
    const rtInit = spawnSync("git", ["init", "--ref-format=reftable", "-q", "-b", "main", rtRepo], {
      encoding: "utf8",
      maxBuffer: GIT_OUTPUT_MAX_BYTES,
      ...GIT_CALL_LIMITS,
    });
    if (rtInit.status === 0) {
      git(rtRepo, "config", "user.name", "test");
      git(rtRepo, "config", "user.email", "test@example.com");
      fs.writeFileSync(path.join(rtRepo, "file.txt"), "rt\n");
      git(rtRepo, "add", "file.txt");
      git(rtRepo, "commit", "-qm", "rt init");
      const rtHead = git(rtRepo, "rev-parse", "HEAD");
      git(rtRepo, "update-ref", "refs/remotes/origin/main", rtHead);

      const rtFreshBranch = `remote-land-${randomUUID()}`;
      const rtPrimaryBranch = `remote-land-${randomUUID()}`;
      const rtLinkedBranch = `remote-land-${randomUUID()}`;
      git(rtRepo, "update-ref", `refs/heads/${rtFreshBranch}`, rtHead);
      git(rtRepo, "update-ref", `refs/tmp/${rtFreshBranch}`, rtHead);
      git(rtRepo, "switch", "-q", "-c", rtPrimaryBranch);
      const rtLinkedWt = path.join(root, "rt-linked-wt");
      git(rtRepo, "worktree", "add", "-q", "-B", rtLinkedBranch, rtLinkedWt, rtHead);

      const rtTmp = path.join(root, "rt-tmp");
      fs.mkdirSync(rtTmp, { recursive: true });
      assert.equal(
        sweepRemoteLandings({
          remoteDir: rtRepo,
          tmpDirs: [rtTmp],
          now: () => nowMs + 60 * 60 * 1000,
        }),
        EXIT_OK,
      );
      assert.equal(git(rtRepo, "rev-parse", "--verify", `refs/heads/${rtFreshBranch}`), rtHead);
      assert.equal(git(rtRepo, "rev-parse", "--verify", `refs/tmp/${rtFreshBranch}`), rtHead);
      assert.equal(git(rtRepo, "rev-parse", "--verify", `refs/heads/${rtPrimaryBranch}`), rtHead);
      assert.equal(git(rtRepo, "rev-parse", "--verify", `refs/heads/${rtLinkedBranch}`), rtHead);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#9100: fresh interrupted initialization with matching dead-wrapper run folder is preserved during startup grace", () => {
  const { root, dir, first, git } = checkoutFixture();
  try {
    const tmpBase = path.join(root, "remote-tmp");
    fs.mkdirSync(tmpBase, { recursive: true });
    const common = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const wtAdminRoot = path.join(common, "worktrees");
    fs.mkdirSync(wtAdminRoot, { recursive: true });
    const nowMs = fs.statSync(tmpBase).mtimeMs;

    // 1. Fresh 0-age incomplete registration WITH a matching run folder whose wrapper PID is dead.
    const incBranch = `remote-land-${randomUUID()}`;
    const incRunDir = path.join(tmpBase, `t3-${incBranch}`);
    fs.mkdirSync(incRunDir, { recursive: true });
    fs.writeFileSync(path.join(incRunDir, "pid"), `${DEAD_PID}\n`);
    writeRunMeta({
      remoteDir: dir,
      runDir: incRunDir,
      branch: incBranch,
      tmpRef: `refs/tmp/${incBranch}`,
      tip: first,
    });
    const incEntry = path.join(wtAdminRoot, incBranch);
    fs.mkdirSync(incEntry, { recursive: true });
    fs.writeFileSync(path.join(incEntry, "locked"), "initializing\n");
    fs.writeFileSync(path.join(incEntry, "gitdir"), `${incRunDir}/${incBranch}/half`);
    setEntryTreeMtime(incEntry, nowMs);

    // 2. Fresh 0-age complete registration holding `initializing` lock WITH a dead-wrapper run folder.
    const initBranch = `remote-land-${randomUUID()}`;
    const initRunDir = path.join(tmpBase, `t3-${initBranch}`);
    const initWt = path.join(initRunDir, initBranch);
    fs.mkdirSync(initRunDir, { recursive: true });
    fs.writeFileSync(path.join(initRunDir, "pid"), `${DEAD_PID}\n`);
    writeRunMeta({
      remoteDir: dir,
      runDir: initRunDir,
      branch: initBranch,
      tmpRef: `refs/tmp/${initBranch}`,
      tip: first,
    });
    git(dir, "worktree", "add", "-q", "-B", initBranch, initWt, first);
    git(dir, "worktree", "lock", "--reason", "initializing", initWt);
    const initEntry = path.join(wtAdminRoot, initBranch);
    setEntryTreeMtime(initEntry, nowMs);

    // Both sweepRemoteLandings and dead-run stop MUST preserve both fresh entries at `nowMs`.
    assert.equal(
      sweepRemoteLandings({ remoteDir: dir, tmpDirs: [tmpBase], now: () => nowMs }),
      EXIT_OK,
    );
    assert.equal(
      teardownRemoteRun({
        remoteDir: dir,
        runDir: incRunDir,
        removeRunDir: true,
        now: () => nowMs,
      }),
      EXIT_PRESERVED,
    );
    assert.equal(
      teardownRemoteRun({
        remoteDir: dir,
        runDir: initRunDir,
        removeRunDir: true,
        now: () => nowMs,
      }),
      EXIT_PRESERVED,
    );
    assert.equal(fs.existsSync(incEntry), true);
    assert.equal(fs.existsSync(incRunDir), true);
    assert.equal(fs.existsSync(initEntry), true);
    assert.equal(fs.existsSync(initWt), true);

    // Once startup grace has elapsed, sweep cleans both interrupted registrations cleanly.
    assert.equal(
      sweepRemoteLandings({
        remoteDir: dir,
        tmpDirs: [tmpBase],
        now: () => nowMs + REMOTE_RUN_STARTUP_GRACE_MS + 10_000,
      }),
      EXIT_OK,
    );
    assert.equal(fs.existsSync(incEntry), false);
    assert.equal(fs.existsSync(initEntry), false);
    assert.equal(fs.existsSync(initWt), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#9100: Git probe and post-deletion verification failures return EXIT_FAILED with warnings and preserve runDir", () => {
  const { root, dir, first, git } = checkoutFixture();
  try {
    const tmpBase = path.join(root, "remote-tmp");
    fs.mkdirSync(tmpBase, { recursive: true });
    const common = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const nowMs = fs.statSync(tmpBase).mtimeMs;
    const oldMs = nowMs - 10 * 60 * 1000;

    const timeoutResult = {
      ok: false,
      timedOut: true,
      error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
      signal: "SIGKILL",
      status: null,
      stdout: "",
      stderr: "git for-each-ref timed out after 15000ms",
    };

    // 1. Pre-delete ref probe timeout in teardownRemoteRun: returns EXIT_FAILED, warns, retains both refs and runDir.
    const p1Branch = `remote-land-${randomUUID()}`;
    const p1Dir = path.join(tmpBase, `t3-${p1Branch}`);
    fs.mkdirSync(p1Dir, { recursive: true });
    writeRunMeta({
      remoteDir: dir,
      runDir: p1Dir,
      branch: p1Branch,
      tmpRef: `refs/tmp/${p1Branch}`,
      tip: first,
    });
    git(dir, "update-ref", `refs/heads/${p1Branch}`, first);
    git(dir, "update-ref", `refs/tmp/${p1Branch}`, first);
    const p1Warnings = [];
    const p1Code = teardownRemoteRun({
      remoteDir: dir,
      runDir: p1Dir,
      removeRunDir: true,
      now: () => nowMs,
      warn: (msg) => p1Warnings.push(msg),
      execGit: (cwd, args, opts) => {
        if (args[0] === "for-each-ref") return timeoutResult;
        return runGit(cwd, args, opts);
      },
    });
    assert.equal(p1Code, EXIT_FAILED);
    assert.ok(p1Warnings.some((w) => /timed out/.test(w)));
    assert.equal(fs.existsSync(p1Dir), true, "runDir must stay when ref probe times out");
    assert.equal(git(dir, "rev-parse", "--verify", `refs/heads/${p1Branch}`), first);
    assert.equal(git(dir, "rev-parse", "--verify", `refs/tmp/${p1Branch}`), first);

    // 2. Failed update-ref followed by post-delete verification timeout: returns EXIT_FAILED, warns, preserves runDir.
    const p2Branch = `remote-land-${randomUUID()}`;
    const p2Dir = path.join(tmpBase, `t3-${p2Branch}`);
    fs.mkdirSync(p2Dir, { recursive: true });
    writeRunMeta({
      remoteDir: dir,
      runDir: p2Dir,
      branch: p2Branch,
      tmpRef: `refs/tmp/${p2Branch}`,
      tip: first,
    });
    git(dir, "update-ref", `refs/heads/${p2Branch}`, first);
    git(dir, "update-ref", `refs/tmp/${p2Branch}`, first);
    const p2Warnings = [];
    let p2SawUpdateFail = false;
    const p2Code = teardownRemoteRun({
      remoteDir: dir,
      runDir: p2Dir,
      removeRunDir: true,
      now: () => nowMs,
      warn: (msg) => p2Warnings.push(msg),
      execGit: (cwd, args, opts) => {
        if (args[0] === "update-ref") {
          p2SawUpdateFail = true;
          return {
            ok: false,
            timedOut: false,
            error: null,
            signal: null,
            status: 128,
            stdout: "",
            stderr: "fatal: unable to lock ref",
          };
        }
        if (p2SawUpdateFail && args[0] === "for-each-ref") return timeoutResult;
        return runGit(cwd, args, opts);
      },
    });
    assert.equal(p2SawUpdateFail, true);
    assert.equal(p2Code, EXIT_FAILED);
    assert.ok(p2Warnings.some((w) => /verify .* after delete failure/.test(w)));
    assert.equal(fs.existsSync(p2Dir), true, "runDir must stay when post-delete verify times out");
    assert.equal(git(dir, "rev-parse", "--verify", `refs/heads/${p2Branch}`), first);

    // 3. worktree list failure during sweepRemoteLandings fails closed with EXIT_FAILED and warning.
    const p3Warnings = [];
    const p3Code = sweepRemoteLandings({
      remoteDir: dir,
      tmpDirs: [tmpBase],
      now: () => nowMs,
      warn: (msg) => p3Warnings.push(msg),
      execGit: (cwd, args, opts) => {
        if (args[0] === "worktree" && args[1] === "list") return timeoutResult;
        return runGit(cwd, args, opts);
      },
    });
    assert.equal(p3Code, EXIT_FAILED);
    assert.ok(p3Warnings.some((w) => /list worktrees/.test(w)));

    // 4. merge-base operational error during sweepRemoteLandings returns EXIT_FAILED, warns, and preserves orphan.
    const p4Branch = `remote-land-${randomUUID()}`;
    git(dir, "update-ref", `refs/heads/${p4Branch}`, first);
    setMtime(path.join(common, "refs", "heads", p4Branch), oldMs);
    const p4Warnings = [];
    const p4Code = sweepRemoteLandings({
      remoteDir: dir,
      tmpDirs: [tmpBase],
      now: () => nowMs,
      warn: (msg) => p4Warnings.push(msg),
      execGit: (cwd, args, opts) => {
        if (args[0] === "merge-base") {
          return {
            ok: false,
            timedOut: false,
            error: null,
            signal: null,
            status: 128,
            stdout: "",
            stderr: "fatal: bad object",
          };
        }
        return runGit(cwd, args, opts);
      },
    });
    assert.equal(p4Code, EXIT_FAILED);
    assert.ok(p4Warnings.some((w) => /check ancestry/.test(w)));
    assert.equal(git(dir, "rev-parse", "--verify", `refs/heads/${p4Branch}`), first);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#9100: a run's own rebased head is cleaned after its landing fails, while any other head is preserved", () => {
  const { root, dir, first, git } = checkoutFixture();
  try {
    const tmpBase = path.join(root, "remote-tmp");
    fs.mkdirSync(tmpBase, { recursive: true });
    const nowMs = fs.statSync(tmpBase).mtimeMs;

    // The worker rebases its checkout onto origin/main: a new commit that is neither the tip nor on main.
    const rebasedRun = () => {
      const branch = `remote-land-${randomUUID()}`;
      const tmpRef = `refs/tmp/${branch}`;
      const runDir = path.join(tmpBase, `t3-${branch}`);
      const wt = path.join(runDir, branch);
      fs.mkdirSync(runDir);
      fs.writeFileSync(path.join(runDir, "pid"), `${DEAD_PID}\n`);
      fs.writeFileSync(path.join(runDir, "out.log"), "");
      writeRunMeta({ remoteDir: dir, runDir, branch, tmpRef, tip: first });
      git(dir, "update-ref", tmpRef, first);
      git(dir, "worktree", "add", "-q", "-b", branch, wt, first);
      git(wt, "reset", "-q", "--hard", "refs/remotes/origin/main");
      fs.writeFileSync(path.join(wt, "rebased.txt"), `${branch}\n`);
      git(wt, "add", "rebased.txt");
      git(wt, "commit", "-qm", "rebased tip");
      const head = git(wt, "rev-parse", "HEAD");
      assert.notEqual(head, first);
      return { branch, tmpRef, runDir, wt, head };
    };
    const teardown = (run, removeRunDir) =>
      teardownRemoteRun({
        remoteDir: dir,
        runDir: run.runDir,
        branch: run.branch,
        tmpRef: run.tmpRef,
        tip: first,
        removeRunDir,
        now: () => nowMs,
        warn: (message) => assert.fail(message),
      });
    const left = (run) => ({
      checkout: fs.existsSync(run.wt),
      branch: git(dir, "for-each-ref", `refs/heads/${run.branch}`) !== "",
      tmpRef: git(dir, "for-each-ref", run.tmpRef) !== "",
      runDir: fs.existsSync(run.runDir),
    });
    const nothingLeft = { checkout: false, branch: false, tmpRef: false, runDir: false };
    const allLeft = { checkout: true, branch: true, tmpRef: true, runDir: true };

    // 1. The wrapper's own `one` cleanup after the rebased landing fails a check or has its push rejected.
    // It keeps the run folder, whose logs a reconnecting lander still reads.
    const failed = rebasedRun();
    recordRebasedHead(failed.runDir, failed.head);
    assert.equal(teardown(failed, false), EXIT_OK);
    assert.deepEqual(left(failed), { ...nothingLeft, runDir: true });

    // A stop of the dead run (`stop-dead`) removes its folder too.
    const stopped = rebasedRun();
    recordRebasedHead(stopped.runDir, stopped.head);
    assert.equal(teardown(stopped, true), EXIT_OK);
    assert.deepEqual(left(stopped), nothingLeft);

    // 2. A later sweep reclaims a dead run whose wrapper never cleaned up.
    const dead = rebasedRun();
    recordRebasedHead(dead.runDir, dead.head);
    assert.equal(
      sweepRemoteLandings({
        remoteDir: dir,
        tmpDirs: [tmpBase],
        now: () => nowMs + 3 * 24 * 60 * 60 * 1000,
        sweepOldLogs: true,
      }),
      EXIT_OK,
    );
    assert.equal(left(dead).checkout, false);
    assert.equal(left(dead).branch, false);
    assert.equal(left(dead).tmpRef, false);

    // 3. Unrecorded: nothing tells the rebase apart from someone else's commit, so it is kept.
    const unrecorded = rebasedRun();
    assert.equal(teardown(unrecorded, true), EXIT_PRESERVED);
    assert.deepEqual(left(unrecorded), allLeft);

    // 4. A commit added after the recorded rebase is someone else's work.
    const moved = rebasedRun();
    recordRebasedHead(moved.runDir, moved.head);
    fs.writeFileSync(path.join(moved.wt, "later.txt"), "later\n");
    git(moved.wt, "add", "later.txt");
    git(moved.wt, "commit", "-qm", "later work");
    assert.equal(teardown(moved, true), EXIT_PRESERVED);
    assert.deepEqual(left(moved), allLeft);

    // 5. A malformed record never authorizes deletion.
    const malformed = rebasedRun();
    fs.writeFileSync(path.join(malformed.runDir, "rebased"), "not-an-object-id\n");
    assert.equal(teardown(malformed, true), EXIT_PRESERVED);
    assert.deepEqual(left(malformed), allLeft);
    assert.throws(() => recordRebasedHead(malformed.runDir, "HEAD"), /object id/);

    // A sweep before the log window ends keeps the same runs without a word.
    const early = [];
    assert.equal(
      sweepRemoteLandings({
        remoteDir: dir,
        tmpDirs: [tmpBase],
        now: () => nowMs,
        sweepOldLogs: true,
        warn: (message) => early.push(message),
      }),
      EXIT_OK,
    );
    assert.deepEqual(early, []);

    // 6. Runs kept past the log window are reported, so a person reclaims them instead of the sweep staying silent.
    const warnings = [];
    assert.equal(
      sweepRemoteLandings({
        remoteDir: dir,
        tmpDirs: [tmpBase],
        now: () => nowMs + 3 * 24 * 60 * 60 * 1000,
        sweepOldLogs: true,
        warn: (message) => warnings.push(message),
      }),
      EXIT_OK,
    );
    for (const run of [unrecorded, moved, malformed]) {
      assert.deepEqual(left(run), allLeft);
      assert.equal(
        warnings.filter((message) => message.includes(run.branch)).length,
        1,
        warnings.join("\n"),
      );
    }
    assert.equal(warnings.length, 3, warnings.join("\n"));
    // Callers print "landing: could not <message>", so each message reads as that clause.
    for (const message of warnings) {
      assert.match(
        message,
        /^clean remote run \S+: .+; kept for over 2 days, inspect it and remove it by hand$/,
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "AB#9100: a run folder another account could write, or one without its checkout or staging ref, never authorizes deleting a branch",
  POSIX_ONLY,
  () => {
    const { root, dir, first, git } = checkoutFixture();
    try {
      const tmpBase = path.join(root, "shared-tmp");
      fs.mkdirSync(tmpBase, { recursive: true });
      const nowMs = fs.statSync(tmpBase).mtimeMs;
      // A parked branch holding someone's unmerged commit, and a lookalike run folder that claims it as a rebase.
      const forged = ({ mode, staged, pidLink = false, checkout = false, rebasedDir = false }) => {
        const branch = `remote-land-${randomUUID()}`;
        const tmpRef = `refs/tmp/${branch}`;
        const runDir = path.join(tmpBase, `t3-${branch}`);
        const parked = git(dir, "commit-tree", `${first}^{tree}`, "-p", first, "-m", "parked work");
        git(dir, "update-ref", `refs/heads/${branch}`, parked);
        if (staged) git(dir, "update-ref", tmpRef, first);
        fs.mkdirSync(runDir);
        if (pidLink) fs.symlinkSync(tmpBase, path.join(runDir, "pid"));
        else fs.writeFileSync(path.join(runDir, "pid"), `${DEAD_PID}\n`);
        fs.writeFileSync(path.join(runDir, "out.log"), "");
        writeRunMeta({ remoteDir: dir, runDir, branch, tmpRef, tip: first });
        // A folder at the checkout path that git never registered.
        if (checkout) fs.mkdirSync(path.join(runDir, branch));
        if (rebasedDir) fs.mkdirSync(path.join(runDir, "rebased"));
        else fs.writeFileSync(path.join(runDir, "rebased"), parked);
        fs.chmodSync(runDir, mode);
        return { branch, parked };
      };
      const worldWritable = forged({ mode: 0o777, staged: true });
      const uncorroborated = forged({ mode: 0o700, staged: false });
      // Another account's folder is never read: a pid that is not a file must not fail the sweep.
      const hostile = forged({ mode: 0o777, staged: true, pidLink: true });
      const unregistered = forged({ mode: 0o700, staged: false, checkout: true, rebasedDir: true });
      const warnings = [];

      const code = sweepRemoteLandings({
        remoteDir: dir,
        tmpDirs: [tmpBase],
        now: () => nowMs + 3 * 24 * 60 * 60 * 1000,
        sweepOldLogs: true,
        warn: (line) => warnings.push(line),
      });

      assert.equal(code, EXIT_OK, warnings.join("\n"));
      for (const run of [worldWritable, uncorroborated, hostile, unregistered]) {
        assert.equal(git(dir, "rev-parse", `refs/heads/${run.branch}`), run.parked);
      }
      // Only this account's own long-kept runs are reported, each for the commit it did not record.
      assert.deepEqual(
        warnings.map((line) => line.includes(`a commit the run did not record`)).sort(),
        [true, true],
      );
      for (const run of [uncorroborated, unregistered]) {
        assert.ok(
          warnings.some((line) => line.includes(run.parked)),
          warnings.join("\n"),
        );
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test("AB#9100: a relaunched land-rebased worker records the head it was handed, so cleanup owns it when the check fails", async (t) => {
  const { root, git, clone, commit } = setup();
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-remote-land-record-"));
  try {
    const dir = clone("lander");
    commit(dir, "mine.txt");
    const mover = clone("mover");
    commit(mover, "mover.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    const rebased = await land({ cwd: dir, remote: "origin", check: () => assert.fail("checked") });
    assert.equal(rebased.status, "rebased");
    assert.equal(fs.existsSync(path.join(runDir, "rebased")), false);

    // As an older lander's relaunch: the worker environment arrives only with land-rebased.
    process.env.T3_LANDING_REMOTE_WORKER = "1";
    process.env.T3_LANDING_REMOTE_RUN_DIR = runDir;
    t.mock.method(console, "log", () => {});
    t.mock.method(console, "error", () => {});
    const code = await main(["land-rebased", "--base", rebased.base, "--head", rebased.head], {
      cwd: dir,
      check: () => false,
    });

    assert.notEqual(code, 0);
    assert.equal(fs.readFileSync(path.join(runDir, "rebased"), "utf8"), rebased.head);
  } finally {
    delete process.env.T3_LANDING_REMOTE_WORKER;
    delete process.env.T3_LANDING_REMOTE_RUN_DIR;
    fs.rmSync(runDir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#9100: a run's temporary ref is still deleted when another worktree holds the packed-refs lock for a moment", async () => {
  const { root, dir, first, git } = checkoutFixture();
  try {
    // A host whose git config waits longer would let the delete pass without the module asking for the wait.
    git(dir, "config", "core.packedRefsTimeout", "100");
    const tmpRef = `refs/tmp/remote-land-${randomUUID()}`;
    git(dir, "update-ref", tmpRef, first);
    git(dir, "pack-refs", "--all");
    const lock = path.join(
      git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir"),
      "packed-refs.lock",
    );
    fs.writeFileSync(lock, "");
    const holder = require("node:child_process").spawn(process.execPath, [
      "-e",
      `setTimeout(() => require("node:fs").rmSync(${JSON.stringify(lock)}), 3000)`,
    ]);
    const released = new Promise((resolve) => holder.once("exit", resolve));
    const result = deleteRefChecked(dir, tmpRef, { expectedOid: first });
    await released;
    assert.deepEqual(result, { ok: true, status: "removed" });
    assert.equal(
      spawnSync("git", ["-C", dir, "rev-parse", "--verify", "--quiet", tmpRef]).status,
      1,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
