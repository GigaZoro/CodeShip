const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  STAGING_REF_PREFIX,
  TURN_MAX_MS,
  overlappingWorktrees,
  testing: {
    buildRemoteAttachCommand,
    buildRemoteCleanupCommand,
    buildRemoteLandCommand,
    buildRemoteStopCommand,
    sweepCheckouts,
  },
} = require("./landing-turn.cjs");
const {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_PRESERVED,
  REMOTE_RUN_STARTUP_GRACE_MS,
  acquireCleanupLock,
  releaseCleanupLock,
  sweepRemoteLandings,
  teardownRemoteRun,
  writeRunMeta,
} = require("./remote-landing-cleanup.cjs");
const { WORKTREE_LOCK_FILE, dirtyMarkerHost, serializeLock } = require("./worktree-lock.cjs");
const { checkoutFixture, setup } = require("./landing-turn.repo.testkit.cjs");
const { runShell } = require("./landing-turn.signals.testkit.cjs");
const { POSIX_ONLY } = require("./landing-turn.env.testkit.cjs");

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

function waitForStdoutLine(child, expectedLine) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      if (buf.split("\n").includes(expectedLine)) {
        cleanup();
        resolve();
      }
    };
    const onClose = (code) => {
      cleanup();
      reject(new Error(`child exited (${code}) before emitting ${JSON.stringify(expectedLine)}`));
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      child.stdout.off("data", onData);
      child.off("close", onClose);
      child.off("error", onError);
    };
    child.stdout.on("data", onData);
    child.on("close", onClose);
    child.on("error", onError);
  });
}

function listRemoteBranches(git, repo) {
  return git(repo, "branch", "--list", "remote-land-*")
    .split("\n")
    .map((line) => line.replace(/^[+* ]+/, "").trim())
    .filter(Boolean)
    .sort();
}

function listRemoteTmpRefs(git, repo) {
  return git(repo, "for-each-ref", "--format=%(refname)", "refs/tmp/remote-land-*")
    .split("\n")
    .filter(Boolean)
    .sort();
}

function writeLiveWorktreeLock(git, wtPath, nowMs) {
  const wtGitDir = git(wtPath, "rev-parse", "--path-format=absolute", "--git-dir");
  const host = dirtyMarkerHost();
  fs.writeFileSync(
    path.join(wtGitDir, WORKTREE_LOCK_FILE),
    serializeLock({
      token: randomUUID(),
      pid: process.pid,
      startedAt: new Date(nowMs).toISOString(),
      hostScoped: host !== null,
      ...(host !== null ? { host } : {}),
    }),
  );
  return wtGitDir;
}

test("AB#9100: overlappingWorktrees ignores unique-named and legacy remote-land worktrees while reporting real local worktrees", () => {
  const { root, git, clone, commit } = setup();
  try {
    const repo = clone("repo");
    const base = git(repo, "rev-parse", "HEAD");
    git(repo, "switch", "-q", "-c", "cs/current");
    commit(repo, "shared.txt");

    const realWt = path.join(root, "real-feature");
    git(repo, "worktree", "add", "-q", "-b", "cs/other-feature", realWt, base);
    commit(realWt, "shared.txt");

    const newId = randomUUID();
    const newRunDir = path.join(root, `t3-remote-land-${newId}`);
    const newWt = path.join(newRunDir, `remote-land-${newId}`);
    fs.mkdirSync(newRunDir, { recursive: true });
    git(repo, "worktree", "add", "-q", "-b", `remote-land-${newId}`, newWt, base);
    commit(newWt, "shared.txt");

    const legacyRunDir = path.join(root, "t3-remote-land-aB3_xZ");
    const legacyWt = path.join(legacyRunDir, "worktree");
    fs.mkdirSync(legacyRunDir, { recursive: true });
    git(repo, "worktree", "add", "-q", "-b", `remote-land-${randomUUID()}`, legacyWt, base);
    commit(legacyWt, "shared.txt");

    const overlaps = overlappingWorktrees({ cwd: repo, base });
    assert.deepEqual(
      overlaps.map((entry) => entry.branch),
      ["cs/other-feature"],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#9100: sweepCheckouts preserves unrelated/packed/modified branches while cleaning positively owned and corroborated UUID orphans", async () => {
  const { root, dir, first, git, poolFolder } = checkoutFixture();
  try {
    const tmpBase = path.join(root, "remote-tmp");
    fs.mkdirSync(tmpBase, { recursive: true });
    const common = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const originMain = git(dir, "rev-parse", "refs/remotes/origin/main");

    // Create an unmerged commit not on origin/main, plus a second commit ahead of it.
    git(dir, "switch", "-q", "-c", "tmp-unmerged", first);
    fs.writeFileSync(path.join(dir, "unmerged.txt"), "keep\n");
    git(dir, "add", "unmerged.txt");
    git(dir, "commit", "-qm", "unmerged work");
    const unmerged = git(dir, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(dir, "extra.txt"), "extra\n");
    git(dir, "add", "extra.txt");
    git(dir, "commit", "-qm", "extra commit");
    const extraCommit = git(dir, "rev-parse", "HEAD");
    git(dir, "switch", "-q", "main");
    git(dir, "branch", "-D", "tmp-unmerged");

    const nowMs = fs.statSync(tmpBase).mtimeMs;
    const oldMs = nowMs - 10 * 60 * 1000;

    // 1. Parked unmerged human branches (loose and packed): MUST be preserved.
    git(dir, "update-ref", "refs/heads/remote-land-debug", unmerged);
    git(dir, "update-ref", "refs/heads/remote-land-packed-debug", unmerged);

    // 2. Hand-created unmerged UUID branch with no corroborating tmp ref: MUST be preserved.
    const handUuid = randomUUID();
    git(dir, "update-ref", `refs/heads/remote-land-${handUuid}`, unmerged);

    // 3. UUID branch whose tip moved ahead of refs/tmp/remote-land-<uuid>: MUST be preserved.
    const modifiedUuid = randomUUID();
    git(dir, "update-ref", `refs/heads/remote-land-${modifiedUuid}`, extraCommit);
    git(dir, "update-ref", `refs/tmp/remote-land-${modifiedUuid}`, unmerged);

    // 4. Corroborated UUID orphan (matching refs/tmp at identical SHA, old): MUST be deleted.
    const sameTipUuid = randomUUID();
    git(dir, "update-ref", `refs/heads/remote-land-${sameTipUuid}`, unmerged);
    git(dir, "update-ref", `refs/tmp/remote-land-${sameTipUuid}`, unmerged);

    // 5. Already-merged UUID orphan (ancestor of origin/main, old): MUST be deleted.
    const mergedUuid = randomUUID();
    git(dir, "update-ref", `refs/heads/remote-land-${mergedUuid}`, originMain);

    // 6. Stale orphan tmp ref (no branch, old): MUST be deleted.
    const staleTmpUuid = randomUUID();
    git(dir, "update-ref", `refs/tmp/remote-land-${staleTmpUuid}`, unmerged);

    // Pack refs first to prove packed unrelated branches are NEVER deleted immediately, then backdate packed-refs.
    git(dir, "pack-refs", "--all");
    setMtime(path.join(common, "packed-refs"), oldMs);

    // 7. Re-create a loose old human branch + a fresh in-flight loose tmp ref (< 5 min).
    git(dir, "update-ref", "refs/heads/remote-land-loose-debug", unmerged);
    setMtime(path.join(common, "refs", "heads", "remote-land-loose-debug"), oldMs);
    const freshTmpUuid = randomUUID();
    git(dir, "update-ref", `refs/tmp/remote-land-${freshTmpUuid}`, unmerged);

    const folder = poolFolder();
    fs.mkdirSync(folder, { recursive: true });
    await sweepCheckouts(dir, folder, () => nowMs, 1, { tmpDirs: [tmpBase] });

    assert.deepEqual(
      listRemoteBranches(git, dir),
      [
        `remote-land-${handUuid}`,
        `remote-land-${modifiedUuid}`,
        "remote-land-debug",
        "remote-land-loose-debug",
        "remote-land-packed-debug",
      ].sort(),
    );
    assert.deepEqual(
      listRemoteTmpRefs(git, dir),
      [`refs/tmp/remote-land-${freshTmpUuid}`, `refs/tmp/remote-land-${modifiedUuid}`].sort(),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#9100: sweepCheckouts verifies ownership, backlinks, and safe parent directories while sweeping dead/legacy/dangling remote runs", async () => {
  const { root, dir, first, git, listed, poolFolder } = checkoutFixture();
  try {
    const tmpBase = path.join(root, "remote-tmp");
    fs.mkdirSync(tmpBase, { recursive: true });
    const nowMs = fs.statSync(tmpBase).mtimeMs;
    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;
    const oldEnough = nowMs - TURN_MAX_MS - hourMs;

    // 1. Lookalike checkout OUTSIDE tmpDirs on ordinary branch `feature`: MUST be preserved untouched.
    const lookalikeParent = path.join(root, "projects", "t3-remote-land-repro");
    const lookalikeWt = path.join(lookalikeParent, "worktree");
    fs.mkdirSync(lookalikeParent, { recursive: true });
    fs.writeFileSync(path.join(lookalikeParent, "important.txt"), "keep\n");
    git(dir, "worktree", "add", "-q", "-b", "feature", lookalikeWt, first);
    setMtime(path.join(lookalikeWt, ".git"), oldEnough);
    setMtime(lookalikeParent, oldEnough);

    // 2. Lookalike checkout INSIDE tmpDirs on ordinary branch `other-feature`: MUST be preserved.
    const tmpLookalikeParent = path.join(tmpBase, `t3-remote-land-${randomUUID()}`);
    const tmpLookalikeWt = path.join(tmpLookalikeParent, "worktree");
    fs.mkdirSync(tmpLookalikeParent, { recursive: true });
    git(dir, "worktree", "add", "-q", "-b", "other-feature", tmpLookalikeWt, first);
    setMtime(path.join(tmpLookalikeWt, ".git"), oldEnough);
    setMtime(tmpLookalikeParent, oldEnough);

    // 3. Checkout whose `.git` was replaced with a standalone repo directory: MUST NOT delete checkout or parent.
    const replacedUuid = randomUUID();
    const replacedDir = path.join(tmpBase, `t3-remote-land-${replacedUuid}`);
    const replacedWt = path.join(replacedDir, "worktree");
    fs.mkdirSync(replacedDir, { recursive: true });
    fs.writeFileSync(path.join(replacedDir, "pid"), `${DEAD_PID}\n`);
    git(dir, "worktree", "add", "-q", "-B", `remote-land-${replacedUuid}`, replacedWt, first);
    fs.rmSync(replacedWt, { recursive: true, force: true });
    git(root, "init", "-q", "-b", "main", replacedWt);
    fs.writeFileSync(path.join(replacedWt, "standalone.txt"), "keep\n");

    // 4. Dead owned run (new layout with meta.json + stale initializing lock): worktree/reg/branch/ref go, logs stay 2d.
    const common = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const deadUuid = randomUUID();
    const deadBranch = `remote-land-${deadUuid}`;
    const deadDir = path.join(tmpBase, `t3-${deadBranch}`);
    const deadWt = path.join(deadDir, deadBranch);
    fs.mkdirSync(deadDir, { recursive: true });
    fs.writeFileSync(path.join(deadDir, "pid"), `${DEAD_PID}\n`);
    fs.writeFileSync(path.join(deadDir, "out.log"), "some output\n");
    writeRunMeta({
      remoteDir: dir,
      runDir: deadDir,
      branch: deadBranch,
      tmpRef: `refs/tmp/${deadBranch}`,
      tip: first,
    });
    git(dir, "update-ref", `refs/tmp/${deadBranch}`, first);
    git(dir, "worktree", "add", "-q", "-B", deadBranch, deadWt, first);
    git(dir, "worktree", "lock", "--reason", "initializing", deadWt);
    setEntryTreeMtime(
      path.join(common, "worktrees", deadBranch),
      nowMs - REMOTE_RUN_STARTUP_GRACE_MS - 60_000,
    );

    // 5. Dead owned run containing an unexpected user file: worktree goes, user file and runDir stay even when expired.
    const extraFileUuid = randomUUID();
    const extraBranch = `remote-land-${extraFileUuid}`;
    const extraDir = path.join(tmpBase, `t3-${extraBranch}`);
    const extraWt = path.join(extraDir, extraBranch);
    fs.mkdirSync(extraDir, { recursive: true });
    fs.writeFileSync(path.join(extraDir, "pid"), `${DEAD_PID}\n`);
    fs.writeFileSync(path.join(extraDir, "user-notes.txt"), "do not delete\n");
    writeRunMeta({
      remoteDir: dir,
      runDir: extraDir,
      branch: extraBranch,
      tmpRef: `refs/tmp/${extraBranch}`,
      tip: first,
    });
    git(dir, "worktree", "add", "-q", "-B", extraBranch, extraWt, first);

    // 6. Legacy pre-AB#8993 run in tmpBase with UUID branch and old mtime: cleaned completely.
    const legacyUuid = randomUUID();
    const legacyDir = path.join(tmpBase, "t3-remote-land-aB3_xZ");
    const legacyWt = path.join(legacyDir, "worktree");
    fs.mkdirSync(legacyDir, { recursive: true });
    git(dir, "update-ref", `refs/tmp/remote-land-${legacyUuid}`, first);
    git(dir, "worktree", "add", "-q", "-B", `remote-land-${legacyUuid}`, legacyWt, first);
    setMtime(path.join(legacyWt, ".git"), oldEnough);
    setMtime(legacyDir, oldEnough);

    // 7. Dangling legacy registration whose folder vanished + relative-gitdir dead run: cleaned.
    const goneUuid = randomUUID();
    const goneDir = path.join(tmpBase, `t3-remote-land-${goneUuid}`);
    const goneWt = path.join(goneDir, "worktree");
    fs.mkdirSync(goneDir, { recursive: true });
    git(dir, "update-ref", `refs/tmp/remote-land-${goneUuid}`, first);
    git(dir, "worktree", "add", "-q", "-B", `remote-land-${goneUuid}`, goneWt, first);
    fs.rmSync(goneDir, { recursive: true, force: true });

    const relUuid = randomUUID();
    const relBranch = `remote-land-${relUuid}`;
    const relDir = path.join(tmpBase, `t3-${relBranch}`);
    const relWt = path.join(relDir, relBranch);
    fs.mkdirSync(relDir, { recursive: true });
    fs.writeFileSync(path.join(relDir, "pid"), `${DEAD_PID}\n`);
    writeRunMeta({
      remoteDir: dir,
      runDir: relDir,
      branch: relBranch,
      tmpRef: `refs/tmp/${relBranch}`,
      tip: first,
    });
    git(
      dir,
      "-c",
      "worktree.useRelativePaths=true",
      "worktree",
      "add",
      "-q",
      "-B",
      relBranch,
      relWt,
      first,
    );

    // 8. Live run, user-locked runs (reason + empty), foreign clone dir, and unrelated stale registration: preserved.
    const liveUuid = randomUUID();
    const liveBranch = `remote-land-${liveUuid}`;
    const liveDir = path.join(tmpBase, `t3-${liveBranch}`);
    const liveWt = path.join(liveDir, liveBranch);
    fs.mkdirSync(liveDir, { recursive: true });
    fs.writeFileSync(path.join(liveDir, "pid"), `${process.pid}\n`);
    fs.writeFileSync(path.join(liveDir, "out.log"), "running\n");
    writeRunMeta({
      remoteDir: dir,
      runDir: liveDir,
      branch: liveBranch,
      tmpRef: `refs/tmp/${liveBranch}`,
    });
    git(dir, "update-ref", `refs/tmp/${liveBranch}`, first);
    git(dir, "worktree", "add", "-q", "-B", liveBranch, liveWt, first);

    const lockedReasonUuid = randomUUID();
    const lockedReasonBranch = `remote-land-${lockedReasonUuid}`;
    const lockedReasonDir = path.join(tmpBase, `t3-${lockedReasonBranch}`);
    const lockedReasonWt = path.join(lockedReasonDir, lockedReasonBranch);
    fs.mkdirSync(lockedReasonDir, { recursive: true });
    fs.writeFileSync(path.join(lockedReasonDir, "pid"), `${DEAD_PID}\n`);
    writeRunMeta({
      remoteDir: dir,
      runDir: lockedReasonDir,
      branch: lockedReasonBranch,
      tmpRef: `refs/tmp/${lockedReasonBranch}`,
      tip: first,
    });
    git(dir, "worktree", "add", "-q", "-B", lockedReasonBranch, lockedReasonWt, first);
    git(dir, "worktree", "lock", "--reason", "debugging", lockedReasonWt);

    const lockedEmptyUuid = randomUUID();
    const lockedEmptyBranch = `remote-land-${lockedEmptyUuid}`;
    const lockedEmptyDir = path.join(tmpBase, `t3-${lockedEmptyBranch}`);
    const lockedEmptyWt = path.join(lockedEmptyDir, lockedEmptyBranch);
    fs.mkdirSync(lockedEmptyDir, { recursive: true });
    fs.writeFileSync(path.join(lockedEmptyDir, "pid"), `${DEAD_PID}\n`);
    writeRunMeta({
      remoteDir: dir,
      runDir: lockedEmptyDir,
      branch: lockedEmptyBranch,
      tmpRef: `refs/tmp/${lockedEmptyBranch}`,
      tip: first,
    });
    git(dir, "worktree", "add", "-q", "-B", lockedEmptyBranch, lockedEmptyWt, first);
    git(dir, "worktree", "lock", lockedEmptyWt);

    const unrelated = path.join(root, "unrelated-missing");
    git(dir, "worktree", "add", "-q", "--detach", unrelated, first);
    fs.rmSync(unrelated, { recursive: true, force: true });

    const foreignClone = path.join(root, "foreign-clone");
    git(root, "init", "-q", "-b", "main", foreignClone);
    const foreignBranch = `remote-land-${randomUUID()}`;
    const foreignDir = path.join(tmpBase, `t3-${foreignBranch}`);
    fs.mkdirSync(foreignDir, { recursive: true });
    writeRunMeta({
      remoteDir: foreignClone,
      runDir: foreignDir,
      branch: foreignBranch,
      tmpRef: `refs/tmp/${foreignBranch}`,
    });
    fs.writeFileSync(path.join(foreignDir, "exit"), "0\n");
    setMtime(path.join(foreignDir, "exit"), nowMs - 10 * dayMs);
    setMtime(foreignDir, nowMs - 10 * dayMs);

    const folder = poolFolder();
    fs.mkdirSync(folder, { recursive: true });
    await sweepCheckouts(dir, folder, () => nowMs, 1, { tmpDirs: [tmpBase] });

    const listedAfter = listed();
    // Lookalike checkouts and standalone replacement repo survived completely intact.
    assert.equal(fs.existsSync(lookalikeWt), true);
    assert.equal(fs.readFileSync(path.join(lookalikeParent, "important.txt"), "utf8"), "keep\n");
    assert.equal(listedAfter.includes(path.resolve(lookalikeWt)), true);
    assert.equal(fs.existsSync(tmpLookalikeWt), true);
    assert.equal(listedAfter.includes(path.resolve(tmpLookalikeWt)), true);
    assert.equal(fs.readFileSync(path.join(replacedWt, "standalone.txt"), "utf8"), "keep\n");

    // Owned dead/legacy/dangling/relative remote runs were cleaned up; user-notes run kept its unexpected file.
    assert.equal(fs.existsSync(deadWt), false);
    assert.equal(fs.existsSync(path.join(deadDir, "out.log")), true);
    assert.equal(fs.existsSync(extraWt), false);
    assert.equal(fs.readFileSync(path.join(extraDir, "user-notes.txt"), "utf8"), "do not delete\n");
    assert.equal(fs.existsSync(legacyDir), false);
    assert.equal(listedAfter.includes(path.resolve(goneWt)), false);
    assert.equal(fs.existsSync(relWt), false);

    // Live, user-locked, unrelated, and foreign entries survived.
    assert.equal(listedAfter.includes(path.resolve(liveWt)), true);
    assert.equal(listedAfter.includes(path.resolve(lockedReasonWt)), true);
    assert.equal(listedAfter.includes(path.resolve(lockedEmptyWt)), true);
    assert.equal(listedAfter.includes(path.resolve(unrelated)), true);
    assert.equal(fs.existsSync(foreignDir), true);

    assert.deepEqual(
      listRemoteBranches(git, dir),
      [liveBranch, lockedEmptyBranch, lockedReasonBranch, `remote-land-${replacedUuid}`].sort(),
    );
    assert.deepEqual(listRemoteTmpRefs(git, dir), [`refs/tmp/${liveBranch}`]);

    // After keep window expires: dead log folder goes, but user-notes folder and foreign clone still stay.
    await sweepCheckouts(dir, folder, () => nowMs + 3 * dayMs, 1, { tmpDirs: [tmpBase] });
    assert.equal(fs.existsSync(deadDir), false);
    assert.equal(fs.existsSync(path.join(extraDir, "user-notes.txt")), true);
    assert.equal(fs.existsSync(foreignDir), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#9100: interrupted Git initialization cleans uniquely named UUID entries while preserving ambiguous worktree entries and complete user locks", async () => {
  const { root, dir, first, git, poolFolder } = checkoutFixture();
  try {
    const tmpBase = path.join(root, "remote-tmp");
    fs.mkdirSync(tmpBase, { recursive: true });
    const common = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const wtAdminRoot = path.join(common, "worktrees");
    fs.mkdirSync(wtAdminRoot, { recursive: true });
    const nowMs = fs.statSync(tmpBase).mtimeMs;
    const oldMs = nowMs - 2 * 60 * 1000;

    const makeInterrupted = (name, { gitdirContent, lockedContent, mtimeMs = oldMs }) => {
      const entry = path.join(wtAdminRoot, name);
      fs.mkdirSync(entry, { recursive: true });
      if (gitdirContent !== undefined) fs.writeFileSync(path.join(entry, "gitdir"), gitdirContent);
      if (lockedContent !== undefined) fs.writeFileSync(path.join(entry, "locked"), lockedContent);
      setEntryTreeMtime(entry, mtimeMs);
      return entry;
    };

    const uuidMissing = `remote-land-${randomUUID()}`;
    const uuidTruncated = `remote-land-${randomUUID()}`;
    const uuidEmptyLock = `remote-land-${randomUUID()}`;
    const uuidFresh = `remote-land-${randomUUID()}`;
    const eMissing = makeInterrupted(uuidMissing, { lockedContent: "initializing\n" });
    const eTruncated = makeInterrupted(uuidTruncated, {
      gitdirContent: `${tmpBase}/t3-${uuidTruncated}/half`,
      lockedContent: "initializ",
    });
    const eEmptyLock = makeInterrupted(uuidEmptyLock, { lockedContent: "" });
    const eFresh = makeInterrupted(uuidFresh, { lockedContent: "initializing\n", mtimeMs: nowMs });
    // Ambiguous generic admin entry with missing gitdir: MUST NOT be deleted.
    const eAmbiguous = makeInterrupted("worktree", { lockedContent: "initializing\n" });

    // Complete registration with empty `locked` file (`git worktree lock` with no reason): MUST be preserved.
    const userLockedUuid = `remote-land-${randomUUID()}`;
    const userLockedDir = path.join(tmpBase, `t3-${userLockedUuid}`);
    const userLockedWt = path.join(userLockedDir, userLockedUuid);
    fs.mkdirSync(userLockedDir, { recursive: true });
    fs.writeFileSync(path.join(userLockedDir, "pid"), `${DEAD_PID}\n`);
    writeRunMeta({
      remoteDir: dir,
      runDir: userLockedDir,
      branch: userLockedUuid,
      tmpRef: `refs/tmp/${userLockedUuid}`,
      tip: first,
    });
    git(dir, "worktree", "add", "-q", "-B", userLockedUuid, userLockedWt, first);
    git(dir, "worktree", "lock", userLockedWt);

    const folder = poolFolder();
    fs.mkdirSync(folder, { recursive: true });
    await sweepCheckouts(dir, folder, () => nowMs, 1, { tmpDirs: [tmpBase] });

    assert.equal(fs.existsSync(eMissing), false);
    assert.equal(fs.existsSync(eTruncated), false);
    assert.equal(fs.existsSync(eEmptyLock), false);
    assert.equal(fs.existsSync(eFresh), true, "fresh in-flight add must be preserved");
    assert.equal(fs.existsSync(eAmbiguous), true, "ambiguous worktree entry must not be deleted");
    assert.equal(fs.existsSync(path.join(wtAdminRoot, userLockedUuid)), true);
    assert.equal(fs.existsSync(userLockedWt), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#9100: concurrent cleanup serialization deterministically prevents corrupting foreign and same-path replacement registrations", async () => {
  const { root, dir, first, git } = checkoutFixture();
  try {
    const tmpBase = path.join(root, "remote-tmp");
    fs.mkdirSync(tmpBase, { recursive: true });
    const common = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const staleUuid = randomUUID();
    const staleBranch = `remote-land-${staleUuid}`;
    const staleDir = path.join(tmpBase, `t3-${staleBranch}`);
    const staleWt = path.join(staleDir, "worktree");
    fs.mkdirSync(staleDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, "pid"), `${DEAD_PID}\n`);
    git(dir, "worktree", "add", "-q", "-B", staleBranch, staleWt, first);

    const adminEntry = path.join(common, "worktrees", "worktree");
    assert.equal(fs.existsSync(adminEntry), true);

    // 1. Different-path replacement reusing the `worktree` admin name under verified lock contention.
    const heldLock = acquireCleanupLock(common, { waitMs: 5000 });
    assert.ok(heldLock);
    // Non-blocking sweep skips immediately while lock is held without deleting staleWt.
    assert.equal(
      sweepRemoteLandings({
        remoteDir: dir,
        tmpDirs: [tmpBase],
        now: () => fs.statSync(tmpBase).mtimeMs,
      }),
      EXIT_OK,
    );
    assert.equal(fs.existsSync(staleWt), true);

    const cleanupScript = path.join(__dirname, "remote-landing-cleanup.cjs");
    const child = spawn(
      process.execPath,
      [
        "-e",
        [
          "const assert = require('node:assert/strict');",
          "const rc = require(process.argv[1]);",
          "assert.equal(rc.acquireCleanupLock(process.argv[5], { waitMs: 0 }), null);",
          "process.stdout.write('CONTENDED\\n');",
          "process.exitCode = rc.teardownRemoteRun({ remoteDir: process.argv[2], runDir: process.argv[3], branch: process.argv[4], tip: process.argv[6] });",
        ].join(" "),
        cleanupScript,
        dir,
        staleDir,
        staleBranch,
        common,
        first,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const replacementParent = path.join(root, "replacement");
    const replacementWt = path.join(replacementParent, "worktree");
    fs.mkdirSync(replacementParent, { recursive: true });
    try {
      // Wait deterministically until the child proves the cleanup lock is contended and enters blocking teardown.
      await waitForStdoutLine(child, "CONTENDED");
      git(dir, "worktree", "remove", "--force", staleWt);
      git(dir, "worktree", "add", "-q", "-b", "cs/replacement", replacementWt, first);
      fs.writeFileSync(path.join(replacementWt, "keep-replacement.txt"), "safe\n");
      assert.equal(fs.existsSync(adminEntry), true, "replacement reused the `worktree` admin name");
    } finally {
      releaseCleanupLock(heldLock);
    }

    const exitCode = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    assert.equal(exitCode, EXIT_OK);
    assert.equal(fs.existsSync(path.join(adminEntry, "HEAD")), true);
    assert.equal(fs.existsSync(path.join(adminEntry, "gitdir")), true);
    assert.equal(git(replacementWt, "branch", "--show-current"), "cs/replacement");
    assert.equal(
      fs.readFileSync(path.join(replacementWt, "keep-replacement.txt"), "utf8"),
      "safe\n",
    );

    // 2. Same-path replacement under lock contention: replacement on `cs/same-path` at the exact original path.
    const sameUuid = randomUUID();
    const sameBranch = `remote-land-${sameUuid}`;
    const sameDir = path.join(tmpBase, `t3-${sameBranch}`);
    const sameWt = path.join(sameDir, sameBranch);
    fs.mkdirSync(sameDir, { recursive: true });
    fs.writeFileSync(path.join(sameDir, "pid"), `${DEAD_PID}\n`);
    writeRunMeta({
      remoteDir: dir,
      runDir: sameDir,
      branch: sameBranch,
      tmpRef: `refs/tmp/${sameBranch}`,
      tip: first,
    });
    git(dir, "worktree", "add", "-q", "-B", sameBranch, sameWt, first);

    const heldSame = acquireCleanupLock(common, { waitMs: 5000 });
    assert.ok(heldSame);
    const sameChild = spawn(
      process.execPath,
      [
        "-e",
        [
          "const assert = require('node:assert/strict');",
          "const rc = require(process.argv[1]);",
          "assert.equal(rc.acquireCleanupLock(process.argv[5], { waitMs: 0 }), null);",
          "process.stdout.write('CONTENDED\\n');",
          "process.exitCode = rc.teardownRemoteRun({ remoteDir: process.argv[2], runDir: process.argv[3], branch: process.argv[4], tip: process.argv[6], removeRunDir: true });",
        ].join(" "),
        cleanupScript,
        dir,
        sameDir,
        sameBranch,
        common,
        first,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      await waitForStdoutLine(sameChild, "CONTENDED");
      git(dir, "worktree", "remove", "--force", sameWt);
      git(dir, "worktree", "add", "-q", "-b", "cs/same-path", sameWt, first);
      fs.writeFileSync(path.join(sameWt, "keep-same-path.txt"), "intact\n");
    } finally {
      releaseCleanupLock(heldSame);
    }
    const sameExit = await new Promise((resolve, reject) => {
      sameChild.on("error", reject);
      sameChild.on("close", resolve);
    });
    assert.equal(sameExit, EXIT_PRESERVED);
    assert.equal(git(sameWt, "branch", "--show-current"), "cs/same-path");
    assert.equal(fs.readFileSync(path.join(sameWt, "keep-same-path.txt"), "utf8"), "intact\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "AB#9100: POSIX remote run, detached sweep, cleanup, and stop share active-child liveness, fail closed on missing repo path, and surface real failures",
  POSIX_ONLY,
  async () => {
    const { root, git, clone } = setup();
    try {
      const seed = clone("seed-stub");
      const stubDir = path.join(seed, ".github", "scripts");
      fs.mkdirSync(stubDir, { recursive: true });
      fs.writeFileSync(
        path.join(stubDir, "landing-turn.cjs"),
        'console.log(JSON.stringify({ status: "check-failed" })); process.exit(1);\n',
      );
      git(seed, "add", ".");
      git(seed, "commit", "-qm", "stub lander");
      const tip = git(seed, "rev-parse", "HEAD");
      const stagingRef = `${STAGING_REF_PREFIX}cleanup-test`;
      git(seed, "push", "-q", "origin", `${tip}:${stagingRef}`);

      const remoteCheckout = clone("remote-checkout");
      const remoteTmp = path.join(root, "remote-tmp");
      fs.mkdirSync(remoteTmp, { recursive: true });
      const nowMs = fs.statSync(remoteTmp).mtimeMs;

      const listed = () =>
        git(remoteCheckout, "worktree", "list", "--porcelain")
          .split("\n")
          .filter((line) => line.startsWith("worktree "))
          .map((line) => path.resolve(line.slice("worktree ".length)));

      // Unrelated stale worktree registration: must survive every remote operation.
      const unrelated = path.join(root, "unrelated-stale");
      git(remoteCheckout, "worktree", "add", "-q", "--detach", unrelated, tip);
      fs.rmSync(unrelated, { recursive: true, force: true });

      // Dead leftover run with meta.json + initializing lock, plus an expired log-only folder.
      const staleUuid = randomUUID();
      const staleBranch = `remote-land-${staleUuid}`;
      const staleDir = path.join(remoteTmp, `t3-${staleBranch}`);
      const staleWt = path.join(staleDir, staleBranch);
      fs.mkdirSync(staleDir, { recursive: true });
      fs.writeFileSync(path.join(staleDir, "pid"), `${DEAD_PID}\n`);
      fs.writeFileSync(path.join(staleDir, "out.log"), "old\n");
      writeRunMeta({
        remoteDir: remoteCheckout,
        runDir: staleDir,
        branch: staleBranch,
        tmpRef: `refs/tmp/${staleBranch}`,
      });
      git(remoteCheckout, "update-ref", `refs/tmp/${staleBranch}`, tip);
      git(remoteCheckout, "worktree", "add", "-q", "-B", staleBranch, staleWt, tip);
      git(remoteCheckout, "worktree", "lock", "--reason", "initializing", staleWt);

      const staleEntry = git(staleWt, "rev-parse", "--absolute-git-dir");
      setEntryTreeMtime(staleEntry, nowMs - REMOTE_RUN_STARTUP_GRACE_MS - 60_000);

      const expiredDir = path.join(remoteTmp, `t3-remote-land-${randomUUID()}`);
      fs.mkdirSync(expiredDir, { recursive: true });
      fs.writeFileSync(path.join(expiredDir, "exit"), "0\n");
      const longExpired = Date.parse("2020-01-01T00:00:00Z");
      setMtime(path.join(expiredDir, "exit"), longExpired);
      setMtime(expiredDir, longExpired);

      // Active-child run (dead wrapper PID, LIVE `t3-landing-active.json`): MUST survive detached sweep AND local sweep AND stop!
      const activeUuid = randomUUID();
      const activeBranch = `remote-land-${activeUuid}`;
      const activeDir = path.join(remoteTmp, `t3-${activeBranch}`);
      const activeWt = path.join(activeDir, activeBranch);
      fs.mkdirSync(activeDir, { recursive: true });
      fs.writeFileSync(path.join(activeDir, "pid"), `${DEAD_PID}\n`);
      fs.writeFileSync(path.join(activeDir, "out.log"), "running child\n");
      writeRunMeta({
        remoteDir: remoteCheckout,
        runDir: activeDir,
        branch: activeBranch,
        tmpRef: `refs/tmp/${activeBranch}`,
      });
      git(remoteCheckout, "update-ref", `refs/tmp/${activeBranch}`, tip);
      git(remoteCheckout, "worktree", "add", "-q", "-B", activeBranch, activeWt, tip);
      writeLiveWorktreeLock(git, activeWt, nowMs);

      // User-locked dead run WITHOUT meta.json or remote-dir (Finding 3).
      const lockedNoMetaUuid = randomUUID();
      const lockedNoMetaBranch = `remote-land-${lockedNoMetaUuid}`;
      const lockedNoMetaName = `t3-${lockedNoMetaBranch}`;
      const lockedNoMetaDir = path.join(remoteTmp, lockedNoMetaName);
      const lockedNoMetaWt = path.join(lockedNoMetaDir, "worktree");
      fs.mkdirSync(lockedNoMetaDir, { recursive: true });
      fs.writeFileSync(path.join(lockedNoMetaDir, "pid"), `${DEAD_PID}\n`);
      git(remoteCheckout, "worktree", "add", "-q", "-B", lockedNoMetaBranch, lockedNoMetaWt, tip);
      git(remoteCheckout, "worktree", "lock", "--reason", "keep", lockedNoMetaWt);

      const remoteEnv = {
        ...process.env,
        HOME: root,
        TMPDIR: remoteTmp,
        PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
      };

      // 1. Launch real remote run and follow it via attach until `exit` is written.
      const runUuid = randomUUID();
      const runName = `t3-remote-land-${runUuid}`;
      const launched = await runShell(
        buildRemoteLandCommand({ remoteDir: remoteCheckout, stagingRef, tip, runId: runUuid }),
        remoteEnv,
      );
      assert.equal(launched.code, 0, launched.stderr);
      const attached = await runShell(
        buildRemoteAttachCommand(runName, { out: 0, err: 0 }),
        remoteEnv,
      );
      assert.equal(attached.code, 0, attached.stderr);
      const runDir = path.join(remoteTmp, runName);
      assert.equal(fs.readFileSync(path.join(runDir, "exit"), "utf8").trim(), "1");

      // Own unique-named worktree/branch/ref, stale worktree/branch/ref, and expired folder were cleaned.
      assert.equal(fs.existsSync(path.join(runDir, `remote-land-${runUuid}`)), false);
      assert.equal(fs.existsSync(staleWt), false);
      assert.equal(fs.existsSync(expiredDir), false);
      assert.equal(listed().includes(path.resolve(staleWt)), false);

      // Unrelated stale worktree, active-child run, and user-locked run all survived detached sweep.
      assert.equal(listed().includes(path.resolve(unrelated)), true);
      assert.equal(
        listed().includes(path.resolve(activeWt)),
        true,
        "detached sweep must preserve live landing child",
      );
      assert.equal(listed().includes(path.resolve(lockedNoMetaWt)), true);
      assert.deepEqual(
        listRemoteBranches(git, remoteCheckout),
        [activeBranch, lockedNoMetaBranch].sort(),
      );
      assert.deepEqual(listRemoteTmpRefs(git, remoteCheckout), [`refs/tmp/${activeBranch}`]);

      // Local sweepCheckouts agrees with detached sweep on the active-child run.
      assert.equal(
        sweepRemoteLandings({ cwd: remoteCheckout, tmpDirs: [remoteTmp], now: () => nowMs }),
        EXIT_OK,
      );
      assert.equal(
        listed().includes(path.resolve(activeWt)),
        true,
        "local sweep must preserve live landing child",
      );

      // 2. Dead-run stop on active-child run preserves it cleanly (exit 2 mapped to 0).
      const stopActive = await runShell(
        buildRemoteStopCommand(`t3-${activeBranch}`, remoteCheckout),
        remoteEnv,
      );
      assert.equal(stopActive.code, 0, stopActive.stderr);
      assert.equal(fs.existsSync(activeWt), true);
      assert.equal(listed().includes(path.resolve(activeWt)), true);

      // 3. Dead-run stop WITHOUT remoteDir and WITHOUT meta.json/remote-dir FAILS CLOSED and preserves locked worktree.
      const stopNoRepo = await runShell(buildRemoteStopCommand(lockedNoMetaName), remoteEnv);
      assert.equal(stopNoRepo.code, EXIT_FAILED);
      assert.match(stopNoRepo.stderr, /repository path unavailable/);
      assert.equal(fs.existsSync(lockedNoMetaWt), true);
      assert.equal(listed().includes(path.resolve(lockedNoMetaWt)), true);

      // Passing remoteDir to stop checks locks: preserves user-locked worktree and exits 0.
      const stopWithRepoLocked = await runShell(
        buildRemoteStopCommand(lockedNoMetaName, remoteCheckout),
        remoteEnv,
      );
      assert.equal(stopWithRepoLocked.code, 0, stopWithRepoLocked.stderr);
      assert.equal(fs.existsSync(lockedNoMetaWt), true);
      assert.equal(listed().includes(path.resolve(lockedNoMetaWt)), true);

      // Dead-run stop with remoteDir preserves a fresh `initializing` lock (grace window), then cleans once stale.
      const crashedUuid = randomUUID();
      const crashedBranch = `remote-land-${crashedUuid}`;
      const crashedName = `t3-${crashedBranch}`;
      const crashedDir = path.join(remoteTmp, crashedName);
      const crashedWt = path.join(crashedDir, crashedBranch);
      fs.mkdirSync(crashedDir, { recursive: true });
      fs.writeFileSync(path.join(crashedDir, "pid"), `${DEAD_PID}\n`);
      git(remoteCheckout, "update-ref", `refs/tmp/${crashedBranch}`, tip);
      git(remoteCheckout, "worktree", "add", "-q", "-B", crashedBranch, crashedWt, tip);
      git(remoteCheckout, "worktree", "lock", "--reason", "initializing", crashedWt);

      const stopFreshInit = await runShell(
        buildRemoteStopCommand(crashedName, remoteCheckout),
        remoteEnv,
      );
      assert.equal(stopFreshInit.code, 0, stopFreshInit.stderr);
      assert.equal(
        fs.existsSync(crashedWt),
        true,
        "fresh initializing lock must be preserved by stop",
      );

      const crashedAdmin = path.join(
        git(remoteCheckout, "rev-parse", "--path-format=absolute", "--git-common-dir"),
        "worktrees",
        crashedBranch,
      );
      setEntryTreeMtime(crashedAdmin, nowMs - REMOTE_RUN_STARTUP_GRACE_MS - 60_000);
      const stopUnlocked = await runShell(
        buildRemoteStopCommand(crashedName, remoteCheckout),
        remoteEnv,
      );
      assert.equal(stopUnlocked.code, 0, stopUnlocked.stderr);
      assert.equal(fs.existsSync(crashedDir), false);
      assert.equal(listed().includes(path.resolve(crashedWt)), false);
      assert.equal(git(remoteCheckout, "branch", "--list", crashedBranch), "");
      assert.equal(git(remoteCheckout, "for-each-ref", `refs/tmp/${crashedBranch}`), "");

      // 4. Genuine cleanup failure is surfaced (not masked by `|| true`): read-only parent blocks `rm -rf`.
      const blockedName = `t3-remote-land-${randomUUID()}`;
      const roParent = path.join(root, "ro-tmp");
      const blockedDir = path.join(roParent, blockedName);
      fs.mkdirSync(blockedDir, { recursive: true });
      fs.writeFileSync(path.join(blockedDir, "exit"), "0\n");
      fs.chmodSync(roParent, 0o555);
      try {
        const failedCleanup = await runShell(buildRemoteCleanupCommand(blockedName), {
          ...remoteEnv,
          TMPDIR: roParent,
        });
        // Root bypasses directory write bits; only assert EACCES when running unprivileged.
        if (typeof process.getuid === "function" && process.getuid() !== 0) {
          assert.equal(failedCleanup.code, EXIT_FAILED);
          assert.match(failedCleanup.stderr, /could not remove remote run folder/);
          assert.equal(fs.existsSync(blockedDir), true);
        }
      } finally {
        fs.chmodSync(roParent, 0o755);
      }
      const okCleanup = await runShell(buildRemoteCleanupCommand(blockedName), {
        ...remoteEnv,
        TMPDIR: roParent,
      });
      assert.equal(okCleanup.code, EXIT_OK, okCleanup.stderr);
      assert.equal(fs.existsSync(blockedDir), false);

      // Check preserved exit code directly via teardownRemoteRun for the user-locked worktree.
      assert.equal(
        sweepRemoteLandings({ remoteDir: remoteCheckout, tmpDirs: [remoteTmp], now: () => nowMs }),
        EXIT_OK,
      );
      assert.equal(
        teardownRemoteRun({
          remoteDir: remoteCheckout,
          runDir: path.join(remoteTmp, lockedNoMetaName),
          removeRunDir: true,
          now: () => nowMs,
        }),
        EXIT_PRESERVED,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "AB#9100: sweepRemoteLandings stays O(1) in Git calls across many retained log folders and registrations",
  POSIX_ONLY,
  () => {
    const { root, dir, first, git } = checkoutFixture();
    try {
      const tmpBase = path.join(root, "scale-tmp");
      fs.mkdirSync(tmpBase, { recursive: true });
      const nowMs = fs.statSync(tmpBase).mtimeMs;

      // Seed 30 retained log-only folders for this clone and 30 unrelated worktree registrations.
      for (let i = 0; i < 30; i += 1) {
        const branch = `remote-land-${randomUUID()}`;
        const runDir = path.join(tmpBase, `t3-${branch}`);
        fs.mkdirSync(runDir, { recursive: true });
        fs.writeFileSync(path.join(runDir, "out.log"), "done\n");
        fs.writeFileSync(path.join(runDir, "exit"), "0\n");
        writeRunMeta({ remoteDir: dir, runDir, branch, tmpRef: `refs/tmp/${branch}` });

        const otherWt = path.join(root, `other-${i}`);
        git(dir, "worktree", "add", "-q", "--detach", otherWt, first);
      }

      // Wrap `git` on PATH to count exact git subprocesses spawned during sweepRemoteLandings.
      const realGit = path.join(
        process.env.PATH.split(path.delimiter).find((p) => fs.existsSync(path.join(p, "git"))),
        "git",
      );
      const binDir = path.join(root, "count-bin");
      const countLog = path.join(root, "git-calls.log");
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(
        path.join(binDir, "git"),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(countLog)}\nexec ${JSON.stringify(realGit)} "$@"\n`,
        { mode: 0o755 },
      );

      const savedPath = process.env.PATH;
      process.env.PATH = `${binDir}:${savedPath}`;
      try {
        const code = sweepRemoteLandings({
          remoteDir: dir,
          tmpDirs: [tmpBase],
          now: () => nowMs,
        });
        assert.equal(code, EXIT_OK);
      } finally {
        process.env.PATH = savedPath;
      }

      const calls = fs.readFileSync(countLog, "utf8").trim().split("\n").filter(Boolean);
      assert.ok(
        calls.length <= 4,
        `expected O(1) Git calls for 30 retained folders + 30 registrations, got ${calls.length}:\n${calls.join("\n")}`,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
