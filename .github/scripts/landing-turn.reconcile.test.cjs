// AB#12200: a landing whose lander died between its checks and its answer is settled against main on a restart.

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const {
  STAGING_REF_PREFIX,
  land,
  landRemote,
  main,
  testing: {
    buildRemoteAttachCommand,
    buildRemoteLandCommand,
    landedOnMain,
    remoteAttemptFile,
    shellQuote,
  },
} = require("./landing-turn.cjs");
const { POSIX_ONLY } = require("./landing-turn.env.testkit.cjs");
const { setup, simulatedRemoteHost } = require("./landing-turn.repo.testkit.cjs");
const { logTransactions } = require("./landing-turn.records.testkit.cjs");
const { runShell } = require("./landing-turn.signals.testkit.cjs");

const LANDER = `
const fs = require("node:fs");
const { land } = require(process.env.LANDING_TURN);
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
      LANDING_TURN: require.resolve("./landing-turn.cjs"),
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
      const rebased = await land({ cwd: lander, remote: "origin", check });
      assert.equal(rebased.status, "rebased");
      const result = await land({ cwd: lander, remote: "origin", rebased, check });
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
    if (launch) {
      const command = buildRemoteLandCommand({
        remoteDir: checkout,
        stagingRef,
        tip: head,
        runId,
        finalizeCommand,
      });
      assert.equal((await runShell(command, env)).code, 0);
    }
    return { runName, stagingRef, head };
  };
  return { ...fixture, local, tmp, env, calls, execSsh, startedAndDied };
}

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
  "AB#12200: a restart follows the remote run its dead lander started instead of starting another, and a second restart asks no host",
  POSIX_ONLY,
  async (t) => {
    const fixture = remoteFixture();
    const { root, origin, git, local, calls } = fixture;
    try {
      const transactions = logTransactions(origin);
      // The run waits under the turn for the restart to follow it, so it cannot land before.
      const gate = path.join(root, "gate");
      const finalizeCommand = `${shellQuote(process.execPath)} -e ${shellQuote(
        `const t = setInterval(() => require("node:fs").existsSync(${JSON.stringify(gate)}) && clearInterval(t), 20)`,
      )}`;
      const { stagingRef } = await fixture.startedAndDied({ finalizeCommand });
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
    const { origin, git, local, calls } = fixture;
    try {
      const transactions = logTransactions(origin);
      const { runName, stagingRef, head } = await fixture.startedAndDied({ launch: false });

      // While the host cannot be reached, the run may still push: nothing starts another landing.
      const unreachable = await landRemote({
        cwd: local,
        hosts: ["sim-linux"],
        after: (_ms, run) => {
          setImmediate(run);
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

      // The host answers that the run is gone, and main lacks the commit: this landing starts afresh.
      const first = await landAgain(t, fixture);
      assert.equal(first.exitCode, 0, JSON.stringify(first.result));
      const landed = git(origin, "rev-parse", "main");
      assert.deepEqual(
        { status: first.result.status, commit: first.result.commit },
        { status: "landed", commit: landed },
      );
      assert.deepEqual(calls.slice(0, 2), ["attach", "probe"]);
      assert.equal(calls.filter((call) => call === "launch").length, 1);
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
