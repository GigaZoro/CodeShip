// AB#12200: a landing whose lander died between its checks and its answer is settled against main on a restart.

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const {
  LEASE_TTL_MS,
  STAGING_REF_PREFIX,
  testing: {
    buildRemoteAttachCommand,
    buildRemoteLandCommand,
    landedOnMain,
    proposedCarryFile,
    remoteAttemptFile,
    reviewLocator,
    syncLocalAfterRemoteLand,
    shellQuote,
  },
} = require("./landing-turn.cjs");
const { bindLanding, land, landRemote, main } = require("./landing-turn.api.testkit.cjs");
const { recordPass } = require("./check-changed-receipt.cjs");
const { POSIX_ONLY } = require("./landing-turn.env.testkit.cjs");
const {
  copyLanderScripts,
  foreignGit,
  setup,
  setupReviewedStack,
  simulatedRemoteHost,
} = require("./landing-turn.repo.testkit.cjs");
const { logTransactions } = require("./landing-turn.records.testkit.cjs");
const { runShell } = require("./landing-turn.signals.testkit.cjs");

const LANDER = `
const fs = require("node:fs");
const { land } = require(process.env.LANDING_API);
fs.writeFileSync(process.env.LANDER_PID, String(process.pid));
land({
  cwd: process.env.LANDER_CWD,
  remote: "origin",
  check: () => true,
  finalize: process.env.DIE_BEFORE_PUSH ? () => process.kill(process.pid, "SIGKILL") : undefined,
}).then((result) => process.stdout.write(JSON.stringify(result)));
`;

/** Lands `cwd` in a process of its own, which is killed at the point `die` names; returns how that process ended. */
function crashedLanding(root, cwd, die) {
  const pidFile = path.join(root, "lander.pid");
  return spawnSync(process.execPath, ["-e", LANDER], {
    encoding: "utf8",
    env: {
      ...process.env,
      LANDING_API: require.resolve("./landing-turn.api.testkit.cjs"),
      LANDER_PID: pidFile,
      LANDER_CWD: cwd,
      ...(die === "before-push" ? { DIE_BEFORE_PUSH: "1" } : {}),
    },
  });
}

/** Kills the lander once origin took its push to main, before git can answer it. */
function killOnMainUpdate(root, origin) {
  const hook = path.join(origin, "hooks", "post-receive");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  const pidFile = shellQuote(path.join(root, "lander.pid"));
  fs.writeFileSync(
    hook,
    `#!/bin/sh\nwhile read -r old new ref; do\n  [ "$ref" = refs/heads/main ] && [ -f ${pidFile} ] && kill -9 "$(cat ${pidFile})" && rm -f ${pidFile}\ndone\nexit 0\n`,
    { mode: 0o755 },
  );
  return () => fs.rmSync(hook);
}

const mainUpdates = (transactions) =>
  transactions()
    .flat()
    .filter(({ ref }) => ref === "refs/heads/main");

// The publishing process died after main took its rebased push. Neither side saw an answer.
async function unconfirmedCopy(t) {
  const repo = await setupReviewedStack(t);
  const { cwd, git, clone, commit, base, head } = repo;
  const mover = clone("publisher");
  commit(mover, "elsewhere.txt");
  git(mover, "fetch", "-q", cwd, head);
  git(mover, "cherry-pick", base + ".." + head);
  git(mover, "push", "-q", "origin", "HEAD:main");
  const landed = git(mover, "rev-parse", "HEAD");
  assert.notEqual(landed, head);
  return { ...repo, mover, landed };
}

for (const remote of [true, false]) {
  test(
    `AB#23400: recovering an unconfirmed copy consumes the review (remote: ${remote})`,
    POSIX_ONLY,
    async (t) => {
      const { cwd, git, base, head, landed, mover, readMainPushes } = await unconfirmedCopy(t);
      const recovered = remote
        ? await landRemote({
            cwd,
            hosts: "publisher",
            probeHost: () => assert.fail("already on main"),
          })
        : await land({ cwd, remote: "origin", check: () => assert.fail("already on main") });
      assert.equal(recovered.alreadyOnMain, true);
      assert.equal(recovered.commit, landed);
      assert.equal(git(cwd, "rev-parse", "HEAD"), landed);
      git(mover, "revert", "--no-edit", "HEAD", "HEAD~1");
      git(mover, "push", "-q", "origin", "HEAD:main");
      git(cwd, "fetch", "-q", "origin");
      git(cwd, "switch", "-qc", "cs/resubmit", "origin/main");
      git(cwd, "cherry-pick", base + ".." + head);
      const before = readMainPushes();
      const retry = await land({ cwd, remote: "origin", check: () => false });
      assert.equal(retry.status, "review-failed");
      assert.deepEqual(readMainPushes(), before);
    },
  );
}

test(
  "AB#23400: a publisher killed after pushing a rebased tip remembers its use",
  POSIX_ONLY,
  async (t) => {
    const { root, cwd, origin, git, clone, commit, base, head, readMainPushes } =
      await setupReviewedStack(t);
    const mover = clone("publisher");
    commit(mover, "elsewhere.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    git(cwd, "pull", "-q", "--rebase", "origin", "main");
    const rebased = git(cwd, "rev-parse", "HEAD");
    assert.notEqual(rebased, head);
    const main = git(cwd, "rev-parse", "origin/main");
    recordPass(cwd, git(cwd, "rev-parse", "HEAD^{tree}"), main, { epoch: null });
    // The failed first push must leave this review usable by the retry.
    const reject = path.join(origin, "hooks", "update");
    fs.writeFileSync(reject, '#!/bin/sh\n[ "$1" != refs/heads/main ]\n', { mode: 0o755 });
    await assert.rejects(land({ cwd, remote: "origin", check: () => true }), /git push failed/);
    fs.unlinkSync(reject);
    assert.equal(git(origin, "rev-parse", "main"), git(mover, "rev-parse", "HEAD"));
    const stopKilling = killOnMainUpdate(root, origin);
    const crashed = crashedLanding(root, cwd, "after-push");
    stopKilling();
    assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
    assert.equal(git(origin, "rev-parse", "main"), rebased);
    const recovered = await land({
      cwd,
      remote: "origin",
      check: () => assert.fail("already on main"),
    });
    assert.equal(recovered.alreadyOnMain, true);
    git(mover, "pull", "-q", "--ff-only", "origin", "main");
    git(mover, "revert", "--no-edit", "HEAD", "HEAD~1");
    git(mover, "push", "-q", "origin", "HEAD:main");
    git(cwd, "fetch", "-q", "origin");
    git(cwd, "switch", "-qc", "cs/resubmit", "origin/main");
    git(cwd, "cherry-pick", base + ".." + head);
    const before = readMainPushes();
    const retry = await land({ cwd, remote: "origin", check: () => false });
    assert.deepEqual(readMainPushes(), before);
    assert.equal(retry.status, "review-failed");
  },
);

test(
  "AB#23400: an unavailable receipt after publication does not prevent checkout sync",
  POSIX_ONLY,
  async (t) => {
    const { cwd, git, base, head, source, landed } = await unconfirmedCopy(t);
    fs.unlinkSync(path.join(source.env.REVIEW_RECEIPT_STATE_DIR, "approvals.jsonl"));
    await syncLocalAfterRemoteLand({
      cwd,
      remote: "origin",
      branch: "main",
      tip: head,
      topic: "cs/workstation",
      landedCommit: landed,
      original: { base, head },
    });
    assert.equal(git(cwd, "rev-parse", "HEAD"), landed);
  },
);

for (const [history, expected] of [
  ["unused", "approved"],
  ["used", "review already used on main"],
  ["unavailable", "review service unavailable"],
]) {
  test(
    `AB#23400: the origin lacks the publisher tip and its known main is ${history}`,
    POSIX_ONLY,
    async (t) => {
      const {
        LANDING_REVIEW_PROGRAM,
      } = require("../../apps/server/src/peer/landingReviewProgram.ts");
      const repo = history === "used" ? await unconfirmedCopy(t) : await setupReviewedStack(t);
      const { cwd, git, head, base, landed, commit, source } = repo;
      const mover = repo.mover ?? repo.clone("publisher");
      const locator = await reviewLocator(cwd, head, base);
      assert.equal(locator.head, head);
      if (history === "used") {
        await syncLocalAfterRemoteLand({
          cwd,
          remote: "origin",
          branch: "main",
          tip: head,
          topic: "cs/workstation",
          landedCommit: landed,
          original: { base, head },
          move: false,
        });
        git(mover, "revert", "--no-edit", "HEAD", "HEAD~1");
        git(mover, "push", "-q", "origin", "HEAD:main");
        git(cwd, "fetch", "-q", "origin");
      } else if (history === "unavailable") {
        git(cwd, "update-ref", "-d", "refs/remotes/origin/main");
      }
      commit(mover, "newer.txt");
      const oldMain = git(mover, "rev-parse", "HEAD");
      assert.throws(() => git(cwd, "rev-parse", "--verify", "--quiet", oldMain + "^{commit}"));
      git(mover, "fetch", "-q", cwd, head);
      git(mover, "cherry-pick", base + ".." + head);
      const request = { ...locator, oldMain, newMain: git(mover, "rev-parse", "HEAD") };
      const decision = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", LANDING_REVIEW_PROGRAM],
        {
          cwd: source.env.HOME,
          encoding: "utf8",
          timeout: 15000,
          input: JSON.stringify({ request, worktree: cwd, dbPath: source.database }),
        },
      );
      assert.equal(decision.status, 0);
      assert.equal(decision.stdout, expected);
    },
  );
}

for (const partial of [false, true]) {
  test(
    `AB#23400: a pruned unpublished copy leaves the review usable (partial: ${partial})`,
    POSIX_ONLY,
    async (t) => {
      const { cwd, git, head, base, readMainPushes } = await setupReviewedStack(
        t,
        partial ? "partial clone" : undefined,
      );
      if (partial)
        assert.equal(git(cwd, "config", "remote.origin.partialclonefilter"), "blob:none");
      const file = proposedCarryFile(cwd, head);
      const tree = git(cwd, "rev-parse", "HEAD^{tree}");
      const proposed = git(cwd, "commit-tree", tree, "-p", base, "-m", "Unpublished copy");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "invalid");
      const invalid = await land({
        cwd,
        remote: "origin",
        check: () => assert.fail("invalid marker"),
      });
      assert.equal(invalid.status, "review-failed");
      assert.deepEqual(readMainPushes(), []);
      fs.writeFileSync(file, proposed);
      git(cwd, "prune", "--expire=now");
      const missing = foreignGit(
        cwd,
        ["rev-parse", "--verify", "--quiet", proposed + "^{commit}"],
        {
          GIT_NO_LAZY_FETCH: "1",
        },
      );
      assert.equal(missing.status, 1);
      assert.equal(missing.stderr, "");
      recordPass(cwd, tree, base, { epoch: null });
      const retry = await land({ cwd, remote: "origin", check: () => true });
      assert.equal(retry.status, "landed");
      assert.deepEqual(readMainPushes(), [{ oldSha: base, newSha: head }]);
    },
  );
}

test(
  "AB#23400: an empty rebase after a later edit names the possible prior landing",
  POSIX_ONLY,
  async (t) => {
    const { cwd, git, head, mover, readMainPushes } = await unconfirmedCopy(t);
    fs.writeFileSync(path.join(mover, "first.txt"), "A later edit\n");
    git(mover, "commit", "-qam", "Edit the landed file");
    git(mover, "push", "-q", "origin", "HEAD:main");
    const before = readMainPushes();
    const messages = [];
    const result = await land({
      cwd,
      remote: "origin",
      check: () => assert.fail("empty rebase"),
      report: (line) => messages.push(line),
    });
    assert.deepEqual(readMainPushes(), before);
    assert.equal(git(cwd, "rev-parse", "HEAD"), head);
    assert.equal(result.status, "review-failed");
    assert.match(messages.join("\n"), /already landed/);
  },
);

for (const offload of [true, false]) {
  test(
    `AB#23400: an old topic cannot hide a carry behind its fork point (remote: ${offload})`,
    POSIX_ONLY,
    async (t) => {
      const { cwd, git, base, head, landed, mover, origin, remote, readMainPushes } =
        await unconfirmedCopy(t);
      await syncLocalAfterRemoteLand({
        cwd,
        remote: "origin",
        branch: "main",
        tip: head,
        topic: "cs/workstation",
        landedCommit: landed,
        original: { base, head },
        move: false,
      });
      assert.equal(git(cwd, "rev-parse", "HEAD"), head);
      git(mover, "revert", "--no-edit", "HEAD", "HEAD~1");
      git(mover, "push", "-q", "origin", "HEAD:main");
      const reverted = git(mover, "rev-parse", "HEAD");
      const before = readMainPushes();
      const result = offload
        ? await landRemote({
            cwd,
            hosts: "publisher",
            execSsh: async ({ remoteCommand, onStdout }) => {
              const answer = await runShell(remoteCommand, remote.env);
              if (onStdout) onStdout(answer.stdoutBytes);
              return { ...answer, stdout: onStdout ? "" : answer.stdout };
            },
          })
        : await land({ cwd, remote: "origin", check: () => assert.fail("already used") });
      assert.deepEqual(readMainPushes(), before);
      assert.equal(git(origin, "rev-parse", "main"), reverted);
      assert.equal(result.status, "review-failed");
      assert.equal(git(cwd, "rev-parse", "HEAD"), head);
      if (offload) assert.equal(result.reason, "review already used on main");
    },
  );
}

test("AB#12200: a commit main already holds is named as main's own copy, and nothing else is", () => {
  const { root, git, clone } = setup();
  try {
    const dir = clone("history");
    const lines = (changes) =>
      Array.from({ length: 10 }, (_, index) => changes[index + 1] ?? String(index + 1)).join("\n");
    const write = (changes, message, date) => {
      fs.writeFileSync(path.join(dir, "lines.txt"), `${lines(changes)}\n`);
      git(dir, "add", ".");
      git(dir, "commit", "-qm", message, `--date=${date}`);
      return git(dir, "rev-parse", "HEAD");
    };
    const fork = write({}, "lines", "1000000000 +0000");
    git(dir, "switch", "-q", "-c", "topic");
    const tip = write({ 5: "five" }, "topic", "1000000100 +0000");
    git(dir, "switch", "-q", "main");
    // Main changed a line next to the topic's, so the copy's diff, and its patch id, are not the topic's.
    write({ 3: "three" }, "nearby", "1000000200 +0000");
    git(dir, "cherry-pick", tip);
    const copy = git(dir, "rev-parse", "HEAD");
    write({ 3: "three", 5: "five", 9: "nine" }, "later", "1000000300 +0000");
    const later = git(dir, "rev-parse", "HEAD");
    assert.equal(git(dir, "cherry", later, tip).split(" ")[0], "+");

    assert.equal(landedOnMain(dir, later, tip), copy);
    assert.equal(landedOnMain(dir, later, fork), fork);
    assert.equal(landedOnMain(dir, fork, tip), null);
    // The same author, date and message over other content: main lacks that change.
    git(dir, "switch", "-q", "topic");
    fs.writeFileSync(path.join(dir, "lines.txt"), `${lines({ 5: "FIVE" })}\n`);
    git(dir, "commit", "-q", "-a", "--amend", "--no-edit");
    assert.equal(landedOnMain(dir, later, git(dir, "rev-parse", "HEAD")), null);
    // Main has the change in a commit of its own, with nothing of the topic's name.
    git(dir, "switch", "-q", "-c", "squashed", fork);
    write({ 5: "five" }, "someone else's", "1000000400 +0000");
    assert.equal(
      landedOnMain(dir, git(dir, "rev-parse", "HEAD"), tip),
      git(dir, "rev-parse", "HEAD"),
    );
    // A commit that changes nothing fits any tree: main lacks it until it holds its copy.
    git(dir, "switch", "-q", "-c", "empty", fork);
    git(dir, "commit", "-q", "--allow-empty", "-m", "nothing");
    assert.equal(landedOnMain(dir, later, git(dir, "rev-parse", "HEAD")), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#12200: a copy whose budget file the landing's merge driver added up is named only when replaying the topic gives it", () => {
  const { root, git, clone } = setup();
  try {
    const dir = clone("budget");
    copyLanderScripts(dir);
    // The driver writes the file in this form.
    const budget = (total) => `${JSON.stringify({ total }, null, 2)}\n`;
    const write = (files, message, date) => {
      for (const [name, text] of Object.entries(files))
        fs.writeFileSync(path.join(dir, name), text);
      git(dir, "add", ".");
      git(dir, "commit", "-qm", message, `--date=${date}`);
      return git(dir, "rev-parse", "HEAD");
    };
    const fork = write(
      { ".gitattributes": "budget.json merge=agent-context-budget\n", "budget.json": budget(10) },
      "budget",
      "1000000000 +0000",
    );
    git(dir, "switch", "-q", "-c", "topic");
    const tip = write(
      { "budget.json": budget(13), "feature.txt": "feature\n" },
      "topic",
      "1000000100 +0000",
    );
    git(dir, "switch", "-q", "main");
    write({ "budget.json": budget(15) }, "main grew", "1000000200 +0000");
    // What a landing's rebase leaves on main: its driver added both sides' growth up.
    const copy = write(
      { "budget.json": budget(18), "feature.txt": "feature\n" },
      "topic",
      "1000000100 +0000",
    );
    assert.equal(landedOnMain(dir, copy, tip), copy);
    // The same content under another name: main lacks this commit's budget, so it has not landed.
    git(dir, "switch", "-q", "-c", "other", `${copy}~1`);
    const other = write(
      { "budget.json": budget(18), "feature.txt": "feature\n" },
      "someone else's",
      "1000000300 +0000",
    );
    assert.equal(landedOnMain(dir, other, tip), null);
    // A mover that committed under the topic's name in the same second, changing only the budget: main lacks the topic.
    git(dir, "switch", "-q", "-c", "raced", fork);
    const raced = write({ "budget.json": budget(15) }, "topic", "1000000100 +0000");
    assert.equal(landedOnMain(dir, raced, tip), null);
    // The same name over a file no driver merges: main lacks that change.
    git(dir, "switch", "-q", "topic");
    fs.writeFileSync(path.join(dir, "feature.txt"), "changed\n");
    git(dir, "commit", "-q", "-a", "--amend", "--no-edit");
    assert.equal(landedOnMain(dir, copy, git(dir, "rev-parse", "HEAD")), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "AB#12200: a lander killed after origin took its push answers on two restarts with that commit, pushing nothing again",
  POSIX_ONLY,
  async () => {
    const { root, origin, git, clone, commit } = setup();
    try {
      const transactions = logTransactions(origin);
      const lander = clone("lander");
      commit(lander, "mine.txt");
      const stopKilling = killOnMainUpdate(root, origin);
      const crashed = crashedLanding(root, lander, "after-push");
      stopKilling();
      assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
      assert.equal(crashed.stdout, "");
      const landed = git(lander, "rev-parse", "HEAD");
      assert.equal(git(origin, "rev-parse", "main"), landed);

      let checks = 0;
      const check = () => {
        checks += 1;
        return true;
      };
      const again = { status: "landed", commit: landed, alreadyOnMain: true };
      assert.deepEqual(await land({ cwd: lander, remote: "origin", check }), again);
      // Main moved on since: the answer is still this lander's commit, and the worktree stays on it.
      const mover = clone("mover");
      commit(mover, "newer.txt");
      git(mover, "push", "-q", "origin", "HEAD:main");
      assert.deepEqual(await land({ cwd: lander, remote: "origin", check }), again);
      assert.equal(git(lander, "rev-parse", "HEAD"), landed);

      assert.equal(checks, 0);
      assert.deepEqual(
        mainUpdates(transactions).map(({ newSha }) => newSha),
        [landed, git(mover, "rev-parse", "HEAD")],
      );
      assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "AB#12200: a lander killed after its checks and before its push lands once on restart, checked again only for a moved main",
  POSIX_ONLY,
  async () => {
    const { root, origin, git, clone, commit } = setup();
    try {
      const transactions = logTransactions(origin);
      const lander = clone("lander");
      commit(lander, "mine.txt");
      const crashed = crashedLanding(root, lander, "before-push");
      assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
      assert.equal(mainUpdates(transactions).length, 0);
      // The dead lander still holds the turn, and its checks passed against a main that has moved since.
      assert.notEqual(git(origin, "for-each-ref", "refs/heads/landing-lease/main"), "");
      const mover = clone("mover");
      commit(mover, "newer.txt");
      git(mover, "push", "-q", "origin", "HEAD:main");

      let checks = 0;
      const check = () => {
        checks += 1;
        return true;
      };
      // Without /proc the dead holder can only be recognized by expiry. Restart after its lease.
      const holder = JSON.parse(
        git(origin, "show", "-s", "--format=%B", "refs/heads/landing-lease/main").split("\n")[0],
      );
      const restart = {
        cwd: lander,
        remote: "origin",
        check,
        machine: "restart-host",
        now: () => Date.parse(holder.renewed_at) + 2 * LEASE_TTL_MS,
      };
      const rebased = await land(restart);
      assert.equal(rebased.status, "rebased");
      const result = await land({ ...restart, rebased });
      const landed = git(lander, "rev-parse", "HEAD");
      assert.deepEqual(result, { status: "landed", commit: landed });
      assert.equal(checks, 1);
      assert.deepEqual(await land({ cwd: lander, remote: "origin", check }), {
        status: "landed",
        commit: landed,
        alreadyOnMain: true,
      });
      assert.equal(checks, 1);
      assert.deepEqual(
        mainUpdates(transactions).map(({ newSha }) => newSha),
        [git(mover, "rev-parse", "HEAD"), landed],
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test("AB#12200: a dead lander's push that reaches main while the restart waits is answered, not pushed again", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const transactions = logTransactions(origin);
    const lander = clone("lander");
    commit(lander, "mine.txt");
    const tip = git(lander, "rev-parse", "HEAD");
    const late = clone("late-push");
    git(late, "fetch", "-q", lander, tip);
    let checks = 0;
    const result = await land({
      cwd: lander,
      remote: "origin",
      check: () => {
        checks += 1;
        // The earlier lander's push, still on its way when that lander died, lands now.
        git(late, "push", "-q", "origin", `${tip}:main`);
        return true;
      },
    });
    assert.deepEqual(result, { status: "landed", commit: tip, alreadyOnMain: true });
    assert.equal(checks, 1);
    assert.deepEqual(
      mainUpdates(transactions).map(({ newSha }) => newSha),
      [tip],
    );
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** A branch to land through a simulated host, behind a main that moved, with what a lander that died there left. */
function remoteFixture() {
  const fixture = setup();
  const { git, clone } = fixture;
  const { checkout, tmp, env } = simulatedRemoteHost(fixture);
  const local = clone("local");
  git(local, "switch", "-q", "-c", "cs/remote");
  fixture.commit(local, "feature.txt");
  // Main moves first, so the host lands a rebased copy of the local commit.
  const mover = clone("mover");
  fixture.commit(mover, "moved.txt");
  git(mover, "push", "-q", "origin", "HEAD:main");
  const calls = [];
  const execSsh = ({ remoteCommand, onStdout }) => {
    calls.push(remoteCommand.match(/t3-remote-land-(launch|attach|cleanup|stop)/)?.[1] ?? "probe");
    return runShell(remoteCommand, env).then((result) => {
      if (onStdout && result.stdoutBytes.length > 0) onStdout(result.stdoutBytes);
      return { ...result, stdout: onStdout ? "" : result.stdout };
    });
  };
  /** What a lander that died right after its launch left: the staging ref, its record, and the run on the host. */
  const startedAndDied = async ({ launch = true, finalizeCommand } = {}) => {
    const runId = randomUUID();
    const runName = `t3-remote-land-${runId}`;
    const stagingRef = `${STAGING_REF_PREFIX}${runId}`;
    const head = git(local, "rev-parse", "HEAD");
    git(local, "push", "-q", "origin", `${head}:${stagingRef}`);
    fs.writeFileSync(
      remoteAttemptFile(local),
      JSON.stringify({ host: "sim-linux", runName, stagingRef, head }),
    );
    const launchCommand = buildRemoteLandCommand({
      remoteDir: checkout,
      stagingRef,
      tip: head,
      runId,
      finalizeCommand,
    });
    if (launch) assert.equal((await runShell(launchCommand, env)).code, 0);
    return { runName, stagingRef, head, launchCommand };
  };
  return { ...fixture, local, tmp, env, calls, execSsh, startedAndDied };
}

const REMOTE_LANDER = `
const fs = require("node:fs");
const { main } = require(process.env.LANDING_API);
const { runShell } = require(process.env.SIGNALS_TESTKIT);
fs.writeFileSync(process.env.LANDER_PID, String(process.pid));
const env = { ...process.env, HOME: process.env.REMOTE_HOME, TMPDIR: process.env.REMOTE_TMP };
const execSsh = ({ remoteCommand, onStdout }) => {
  if (process.env.TERM_ON_ATTACH && remoteCommand.includes("t3-remote-land-attach")) {
    // A session that never ends, whose timer holds the event loop open as a live ssh child would: a stop signal is
    // delivered on a later turn of the loop. It stops the lander once the run holds its commit, as the stop removes
    // the staging ref the run fetches.
    let stopped = false;
    setInterval(() => {
      if (!stopped && fs.existsSync(process.env.TERM_ON_ATTACH)) {
        stopped = true;
        process.kill(process.pid, "SIGTERM");
      }
    }, 20);
    return new Promise(() => {});
  }
  if (process.env.TERM_ON_ATTACH && remoteCommand.includes("t3-remote-land-stop")) {
    return Promise.resolve({ code: 1, signal: null, stdout: "", stderr: "the run still runs" });
  }
  return runShell(remoteCommand, env).then((result) => {
    if (onStdout && result.stdoutBytes.length > 0) onStdout(result.stdoutBytes);
    return { ...result, stdout: onStdout ? "" : result.stdout };
  });
};
const finalize = process.env.FINALIZE ? ["--finalize", process.env.FINALIZE] : [];
main(["land", "--remote", "sim-linux", ...finalize], { cwd: process.env.LANDER_CWD, execSsh });
`;

/**
 * Lands the fixture's branch remotely from a process of its own. `termOnAttach`, a file, stops it once that file
 * exists, with a stop the run outlives; otherwise it lands until something kills it. Returns how that process ended.
 */
function remoteLander(fixture, { termOnAttach, finalizeCommand } = {}) {
  return spawnSync(process.execPath, ["-e", REMOTE_LANDER], {
    encoding: "utf8",
    timeout: 120_000,
    killSignal: "SIGKILL",
    env: {
      ...process.env,
      LANDING_API: require.resolve("./landing-turn.api.testkit.cjs"),
      SIGNALS_TESTKIT: require.resolve("./landing-turn.signals.testkit.cjs"),
      LANDER_PID: path.join(fixture.root, "lander.pid"),
      LANDER_CWD: fixture.local,
      REMOTE_HOME: fixture.env.HOME,
      REMOTE_TMP: fixture.tmp,
      ...(termOnAttach ? { TERM_ON_ATTACH: termOnAttach } : {}),
      ...(finalizeCommand ? { FINALIZE: finalizeCommand } : {}),
    },
  });
}

const recordedRun = (local) => JSON.parse(fs.readFileSync(remoteAttemptFile(local), "utf8"));

test("a local clock failure keeps the earlier run and names it, an origin failure leaves it pending", async (t) => {
  const { root, local, startedAndDied } = remoteFixture();
  try {
    const { runName } = await startedAndDied({ launch: false });
    const scripts = path.join(local, ".github/scripts");
    let stopped = false;
    t.mock.method(require(path.join(scripts, "awake-clock.cjs")), "awakeNow", () => {
      if (stopped) throw new Error("clock unavailable");
      return 0;
    });
    const options = {
      cwd: local,
      hosts: ["sim-linux"],
      execSsh: async ({ remoteCommand }) => {
        stopped = remoteCommand.includes("t3-remote-land-stop");
        return { code: stopped ? 0 : 254, stdout: "", stderr: "", signal: null };
      },
      probeHost: async () => ({ ok: false, reason: "ssh-missing" }),
    };
    const script = bindLanding(require(path.join(scripts, "landing-turn.cjs")));
    await assert.rejects(
      script.landRemote(options),
      new RegExp(`${runName} on sim-linux.*may still push.*land.*again.*follow.*clock unavailable`),
    );
    assert.equal(recordedRun(local).runName, runName);
    assert.equal(
      (await landRemote({ ...options, branch: "missing" })).status,
      "remote-disconnected",
    );
    assert.equal(recordedRun(local).runName, runName);
    assert.equal((await landRemote(options)).status, "remote-refused");
    assert.equal(fs.existsSync(remoteAttemptFile(local)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a local error after launch warns that the lost run may still push", POSIX_ONLY, async (t) => {
  const fixture = remoteFixture();
  const { local, root } = fixture;
  try {
    const scripts = path.join(local, ".github/scripts");
    let lost = false;
    t.mock.method(require(path.join(scripts, "awake-clock.cjs")), "awakeNow", () => {
      if (lost) throw new Error("clock unavailable");
      return 0;
    });
    const script = bindLanding(require(path.join(scripts, "landing-turn.cjs")));
    await assert.rejects(
      script.landRemote({
        cwd: local,
        hosts: ["sim-linux"],
        execSsh: async (options) => {
          if (options.remoteCommand.includes("t3-remote-land-launch"))
            return { code: 0, stdout: "", stderr: "", signal: null };
          if (!options.remoteCommand.includes("t3-remote-land-attach"))
            return fixture.execSsh(options);
          lost = true;
          return { code: 254, stdout: "", stderr: "", signal: null };
        },
      }),
      (error) => {
        assert.match(
          error.message,
          new RegExp(
            `${recordedRun(local).runName} on sim-linux.*may still push.*land.*again.*follow.*clock unavailable`,
          ),
        );
        return true;
      },
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const landAgain = async (t, fixture) => {
  const logs = [];
  t.mock.method(console, "log", (line) => logs.push(String(line)));
  const exitCode = await main(["land", "--remote", "sim-linux"], {
    cwd: fixture.local,
    execSsh: fixture.execSsh,
  });
  t.mock.restoreAll();
  return { exitCode, result: JSON.parse(logs.at(-1)) };
};

test(
  "AB#12200: a restart follows the remote run its stopped lander could not end instead of starting another, and a second restart asks no host",
  POSIX_ONLY,
  async (t) => {
    const fixture = remoteFixture();
    const { root, origin, git, local, calls } = fixture;
    try {
      const transactions = logTransactions(origin);
      // The run waits under the turn for the restart to follow it, so it cannot land before.
      const ready = path.join(root, "ready");
      const gate = path.join(root, "gate");
      const finalizeCommand = `${shellQuote(process.execPath)} -e ${shellQuote(
        `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(ready)}, ""); const t = setInterval(() => fs.existsSync(${JSON.stringify(gate)}) && clearInterval(t), 20)`,
      )}`;
      const stopped = remoteLander(fixture, { termOnAttach: ready, finalizeCommand });
      assert.equal(stopped.signal, "SIGTERM", JSON.stringify(stopped));
      assert.match(stopped.stderr, /the run still runs/);
      const { stagingRef } = recordedRun(local);
      const execSsh = fixture.execSsh;
      fixture.execSsh = (options) => {
        if (options.remoteCommand.includes("t3-remote-land-attach")) fs.writeFileSync(gate, "");
        return execSsh(options);
      };

      const first = await landAgain(t, fixture);
      assert.equal(first.exitCode, 0);
      const landed = git(origin, "rev-parse", "main");
      const { status, commit, remote, reattached } = first.result;
      assert.deepEqual(
        { status, commit, remote, reattached },
        { status: "landed", commit: landed, remote: "sim-linux", reattached: true },
      );
      assert.ok(!calls.includes("launch") && !calls.includes("probe"), calls.join(","));
      assert.ok(calls.includes("attach"));
      assert.equal(git(local, "rev-parse", "HEAD"), landed);
      assert.equal(git(origin, "for-each-ref", stagingRef), "");
      assert.equal(fs.existsSync(remoteAttemptFile(local)), false);

      calls.length = 0;
      const second = await landAgain(t, fixture);
      assert.equal(second.exitCode, 0);
      assert.deepEqual(second.result, { status: "landed", commit: landed, alreadyOnMain: true });
      assert.deepEqual(calls, []);
      assert.deepEqual(
        mainUpdates(transactions).map(({ newSha }) => newSha),
        [landed],
      );
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  },
);

test(
  "AB#12200: a lander killed after its remote run's push answers on two restarts from main, asking no host",
  POSIX_ONLY,
  async (t) => {
    const fixture = remoteFixture();
    const { origin, git, local, env, calls } = fixture;
    try {
      const transactions = logTransactions(origin);
      const stopKilling = killOnMainUpdate(fixture.root, origin);
      const killed = remoteLander(fixture);
      stopKilling();
      assert.equal(killed.signal, "SIGKILL", JSON.stringify(killed));
      assert.equal(killed.stdout, "");
      const { runName, head } = recordedRun(local);
      const landed = git(origin, "rev-parse", "main");
      assert.notEqual(landed, head);

      const first = await landAgain(t, fixture);
      assert.equal(first.exitCode, 0);
      assert.deepEqual(first.result, {
        status: "landed",
        commit: landed,
        alreadyOnMain: true,
        remote: "sim-linux",
        reattached: true,
      });
      assert.equal(git(local, "rev-parse", "HEAD"), landed);
      assert.equal(fs.existsSync(remoteAttemptFile(local)), false);
      const second = await landAgain(t, fixture);
      assert.deepEqual(second.result, { status: "landed", commit: landed, alreadyOnMain: true });
      assert.deepEqual(calls, []);
      assert.deepEqual(
        mainUpdates(transactions).map(({ newSha }) => newSha),
        [landed],
      );
      // The run still cleans up after its lander died.
      await runShell(buildRemoteAttachCommand(runName, { out: 0, err: 0 }), env);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  },
);

test(
  "AB#12200: a lander that loses its remote run after the push answers from main with the rebased commit",
  POSIX_ONLY,
  async (t) => {
    const fixture = remoteFixture();
    const { origin, git, local, tmp, env } = fixture;
    try {
      const transactions = logTransactions(origin);
      const execSsh = fixture.execSsh;
      fixture.execSsh = async (options) => {
        const runName = options.remoteCommand.match(/t3-remote-land-attach '([^']+)'/)?.[1];
        if (!runName) return execSsh(options);
        // The run ends, then its folder goes, as a host reboot that empties TMPDIR does.
        await runShell(buildRemoteAttachCommand(runName, { out: 0, err: 0 }), env);
        fs.rmSync(path.join(tmp, runName), { recursive: true, force: true });
        return execSsh(options);
      };
      const { exitCode, result } = await landAgain(t, fixture);
      const landed = git(origin, "rev-parse", "main");
      assert.equal(exitCode, 0);
      assert.deepEqual(result, { status: "landed", commit: landed, remote: "sim-linux" });
      assert.deepEqual(fixture.calls, ["probe", "launch", "attach"]);
      assert.equal(git(local, "rev-parse", "HEAD"), landed);
      assert.equal(fs.existsSync(remoteAttemptFile(local)), false);
      assert.deepEqual(
        mainUpdates(transactions).map(({ newSha }) => newSha),
        [landed],
      );
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  },
);

test(
  "AB#12200: a remote run whose answer is gone after its push is answered from main with its rebased commit",
  POSIX_ONLY,
  async (t) => {
    const fixture = remoteFixture();
    const { origin, git, local, tmp, env, calls } = fixture;
    try {
      const { runName, stagingRef, head } = await fixture.startedAndDied();
      // Wait for the run to end, then lose its answer as a host reboot that empties TMPDIR does.
      await runShell(buildRemoteAttachCommand(runName, { out: 0, err: 0 }), env);
      fs.rmSync(path.join(tmp, runName), { recursive: true, force: true });
      const transactions = logTransactions(origin);
      const landed = git(origin, "rev-parse", "main");
      assert.notEqual(landed, head);

      const first = await landAgain(t, fixture);
      assert.equal(first.exitCode, 0);
      assert.deepEqual(first.result, {
        status: "landed",
        commit: landed,
        alreadyOnMain: true,
        remote: "sim-linux",
        reattached: true,
      });
      assert.deepEqual(calls, []);
      assert.equal(git(local, "rev-parse", "HEAD"), landed);
      assert.equal(git(origin, "for-each-ref", stagingRef), "");
      const second = await landAgain(t, fixture);
      assert.deepEqual(second.result, { status: "landed", commit: landed, alreadyOnMain: true });
      assert.deepEqual(calls, []);
      assert.deepEqual(mainUpdates(transactions), []);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  },
);

test(
  "AB#12200: a remote run that ended before its push lands afresh once, and a host that cannot be reached keeps it pending",
  POSIX_ONLY,
  async (t) => {
    const fixture = remoteFixture();
    const { origin, git, local, tmp, env, calls } = fixture;
    try {
      const transactions = logTransactions(origin);
      const { runName, stagingRef, head, launchCommand } = await fixture.startedAndDied({
        launch: false,
      });

      // While the host cannot be reached, the run may still push: nothing starts another landing.
      // Only the waits between tries are skipped. Fired at once, git's time limit would kill each read of main, and a
      // killed read can leave the ref's lock behind for the landings below.
      const mainCallMs = 5 * 60 * 1000;
      const unreachable = await landRemote({
        cwd: local,
        hosts: ["sim-linux"],
        mainCallMs,
        after: (ms, run) => {
          if (ms !== mainCallMs) setImmediate(run);
          return () => {};
        },
        execSsh: async () => ({ code: 255, signal: null, stdout: "", stderr: "" }),
      });
      assert.deepEqual(unreachable, {
        status: "remote-disconnected",
        remote: "sim-linux",
        run: runName,
        head,
      });
      assert.equal(fs.existsSync(remoteAttemptFile(local)), true);
      assert.notEqual(git(origin, "for-each-ref", stagingRef), "");

      // The host has no such run, and main lacks the commit: the restart claims the run's folder, then starts afresh.
      const first = await landAgain(t, fixture);
      assert.equal(first.exitCode, 0, JSON.stringify(first.result));
      const landed = git(origin, "rev-parse", "main");
      assert.deepEqual(
        { status: first.result.status, commit: first.result.commit },
        { status: "landed", commit: landed },
      );
      assert.deepEqual(calls.slice(0, 3), ["attach", "stop", "probe"]);
      assert.equal(calls.filter((call) => call === "launch").length, 1);
      // The dead lander's launch, still on its way, starts nothing.
      assert.equal((await runShell(launchCommand, env)).code, 0);
      assert.deepEqual(fs.readdirSync(path.join(tmp, runName)), ["exit"]);
      assert.equal(git(origin, "for-each-ref", STAGING_REF_PREFIX), "");
      assert.equal(fs.existsSync(remoteAttemptFile(local)), false);
      const second = await landAgain(t, fixture);
      assert.deepEqual(second.result, { status: "landed", commit: landed, alreadyOnMain: true });
      assert.deepEqual(
        mainUpdates(transactions).map(({ newSha }) => newSha),
        [landed],
      );
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  },
);
