const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  STAGING_REF_PREFIX,
  testing: {
    buildRemoteAttachCommand,
    buildRemoteLandCommand,
    buildRemoteStopCommand,
    remoteAttemptFile,
    syncLocalAfterRemoteLand,
  },
} = require("./landing-turn.cjs");
const { landRemote, main } = require("./landing-turn.api.testkit.cjs");
const { setup, simulatedRemoteHost } = require("./landing-turn.repo.testkit.cjs");
const { runShell, running } = require("./landing-turn.signals.testkit.cjs");
const { POSIX_ONLY } = require("./landing-turn.env.testkit.cjs");
const { recordsOf } = require("./landing-turn.records.testkit.cjs");
const { writeRunMeta } = require("./remote-landing-cleanup.cjs");
const { reportRequiredOutcome } = require("./required-operation.cjs");

test("the initiating command records remote failures once and skips conflicts", async (t) => {
  const { root, clone, commit, git } = setup();
  try {
    const cwd = clone("remote-receipts");
    commit(cwd, "work.txt");
    const tip = git(cwd, "rev-parse", "HEAD");
    t.mock.method(console, "log", () => {});
    t.mock.method(process.stderr, "write", () => true);
    const outcomes = [];
    const receipts = [];
    for (const [result, code] of [
      [{ status: "conflict", files: ["work.txt"] }, 1],
      [{ status: "check-failed" }, 1],
      [{ status: "landed", commit: tip, releaseConfirmed: false }, 1],
      [{ status: "landed", commit: tip }, 1],
      [null, 1],
      [null, 255],
    ]) {
      const before = outcomes.length;
      const exit = await main(["land", "--remote", "linux-box"], {
        cwd,
        probeHost: async ({ host }) => ({
          host,
          ok: true,
          dir: "/srv/CodeShip",
          load1: 0.1,
          cpus: 4,
        }),
        runRemote: async () => ({ code, stdout: JSON.stringify(result) + "\n" }),
        terminalOutcome: (status) => outcomes.push(status),
      });
      assert.equal(exit, 1);
      const outcome = outcomes[before];
      reportRequiredOutcome(
        "landing",
        exit,
        () => {
          receipts.push(outcome);
          return { status: 0 };
        },
        { outcome },
      );
    }
    assert.deepEqual(outcomes, [
      "conflict",
      "check-failed",
      "landed",
      "remote-failed",
      "remote-failed",
      "remote-disconnected",
    ]);
    assert.deepEqual(receipts, outcomes.slice(1));
    fs.writeFileSync(path.join(cwd, "dirty.txt"), "work");
    assert.equal(
      await main(["land", "--remote", "linux-box"], {
        cwd,
        terminalOutcome: (status) => outcomes.push(status),
        probeHost: () => assert.fail("preflight must stop the launch"),
      }),
      1,
    );
    assert.equal(outcomes.at(-1), "uncommitted");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "a worker that throws before printing a result leaves its only receipt to the initiating command",
  POSIX_ONLY,
  async (t) => {
    const { root, clone, commit, git } = setup();
    try {
      const worker = clone("worker");
      commit(worker, "work.txt");
      git(worker, "remote", "set-url", "origin", path.join(root, "missing.git"));
      const receipts = path.join(root, "receipts");
      fs.writeFileSync(path.join(root, "t3"), '#!/bin/sh\ncat >> "$REPORTS"\n', { mode: 0o755 });
      const run = spawnSync(
        process.execPath,
        [path.join(__dirname, "landing-turn.cjs"), "land", "--local"],
        {
          cwd: worker,
          encoding: "utf8",
          timeout: 60000,
          env: {
            ...process.env,
            PATH: root + ":" + process.env.PATH,
            REPORTS: receipts,
            T3_LANDING_REMOTE_WORKER: "1",
          },
        },
      );
      assert.equal(run.status, 1, run.stderr);
      assert.equal(run.stdout.trim(), "");
      const cwd = clone("caller");
      commit(cwd, "work.txt");
      t.mock.method(console, "log", () => {});
      let outcome;
      const code = await main(["land", "--remote", "linux-box"], {
        cwd,
        probeHost: async ({ host }) => ({
          host,
          ok: true,
          dir: "/srv/CodeShip",
          load1: 0.1,
          cpus: 4,
        }),
        runRemote: async () => ({ code: run.status, stdout: run.stdout }),
        terminalOutcome: (status) => {
          outcome = status;
        },
      });
      assert.equal(outcome, "remote-failed");
      const local = [];
      reportRequiredOutcome(
        "landing",
        code,
        (_cmd, _args, opts) => {
          local.push(JSON.parse(opts.input));
          return { status: 0 };
        },
        { outcome },
      );
      assert.equal(local.length, 1);
      assert.equal(fs.existsSync(receipts), false, "a failed worker also reported this command");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test("AB#7668: syncLocalAfterRemoteLand fails closed on broken index and untracked files, preserves FETCH_HEAD, and uses reset --keep when clean", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const local = clone("sync-local");
    const mover = clone("sync-mover");

    git(local, "switch", "-q", "-c", "cs/sync-test");
    commit(local, "mine.txt");
    const tip = git(local, "rev-parse", "HEAD");

    commit(mover, "remote-landed.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    const landedCommit = git(origin, "rev-parse", "main");
    assert.notEqual(landedCommit, tip);

    const stderrLines = [];
    t.mock.method(process.stderr, "write", (chunk) => stderrLines.push(String(chunk)) > 0);

    // 1. Corrupt .git/index so `git status` fails: must NOT fail open or reset HEAD.
    const indexPath = path.join(local, ".git", "index");
    const originalIndex = fs.readFileSync(indexPath);
    fs.writeFileSync(indexPath, "not-a-valid-git-index");
    await syncLocalAfterRemoteLand({
      cwd: local,
      remote: "origin",
      branch: "main",
      tip,
      topic: "cs/sync-test",
      landedCommit,
    });
    assert.equal(git(local, "rev-parse", "HEAD"), tip);
    assert.equal(git(local, "for-each-ref", "refs/worktree/landing-turn/"), "");
    fs.writeFileSync(indexPath, originalIndex);

    // 2. Untracked file with status.showUntrackedFiles=no: must still detect it and refuse reset.
    git(local, "config", "status.showUntrackedFiles", "no");
    const untrackedFile = path.join(local, "hidden-untracked.txt");
    fs.writeFileSync(untrackedFile, "keep me\n");
    await syncLocalAfterRemoteLand({
      cwd: local,
      remote: "origin",
      branch: "main",
      tip,
      topic: "cs/sync-test",
      landedCommit,
    });
    assert.equal(git(local, "rev-parse", "HEAD"), tip);
    assert.equal(fs.readFileSync(untrackedFile, "utf8"), "keep me\n");
    assert.equal(git(local, "for-each-ref", "refs/worktree/landing-turn/"), "");
    fs.rmSync(untrackedFile);
    git(local, "config", "--unset", "status.showUntrackedFiles");

    // 3. Clean worktree: syncs via `reset --keep`, does NOT overwrite FETCH_HEAD, cleans sync ref.
    const fetchHeadPath = path.join(local, ".git", "FETCH_HEAD");
    fs.writeFileSync(fetchHeadPath, "sentinel-fetch-head\n");
    await syncLocalAfterRemoteLand({
      cwd: local,
      remote: "origin",
      branch: "main",
      tip,
      topic: "cs/sync-test",
      landedCommit,
    });
    assert.equal(git(local, "rev-parse", "HEAD"), landedCommit);
    assert.equal(git(local, "status", "--porcelain"), "");
    assert.equal(fs.readFileSync(fetchHeadPath, "utf8"), "sentinel-fetch-head\n");
    assert.equal(git(local, "for-each-ref", "refs/worktree/landing-turn/"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#7668: fail-closed remote stdout parsing rejects missing commit, SSH exit 255, remote-unavailable, and bogus statuses", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const local = clone("fail-closed");
    commit(local, "work.txt");
    const tip = git(local, "rev-parse", "HEAD");
    const mainBefore = git(origin, "rev-parse", "main");

    const logs = [];
    t.mock.method(console, "log", (line) => logs.push(String(line)));
    t.mock.method(process.stderr, "write", () => true);

    let localChecks = 0;
    const baseOpts = {
      cwd: local,
      check: () => ((localChecks += 1), true),
      probeHost: async ({ host }) => ({
        host,
        ok: true,
        dir: "/srv/CodeShip",
        load1: 0.1,
        cpus: 4,
      }),
    };

    // 1. Streamed stdout ending with {"status":"landed"} (missing commit) fails closed.
    assert.equal(
      await main(["land", "--remote", "linux-box"], {
        ...baseOpts,
        runRemote: async () => ({
          code: 0,
          stdout: 'running checks...\n{"status":"landed"}\n',
        }),
      }),
      1,
    );
    assert.equal(JSON.parse(logs.at(-1)).status, "remote-failed");

    // 2. Streamed stdout ending with valid landed SHA but SSH exit 255 fails closed.
    assert.equal(
      await main(["land", "--remote", "linux-box"], {
        ...baseOpts,
        runRemote: async () => ({
          code: 255,
          stdout: `${JSON.stringify({ status: "landed", commit: tip })}\n`,
        }),
      }),
      1,
    );
    assert.equal(JSON.parse(logs.at(-1)).status, "remote-disconnected");

    // 3. Streamed stdout ending with valid landed SHA (releaseConfirmed !== false) but exit 1 fails closed.
    assert.equal(
      await main(["land", "--remote", "linux-box"], {
        ...baseOpts,
        runRemote: async () => ({
          code: 1,
          stdout: `${JSON.stringify({ status: "landed", commit: tip })}\n`,
        }),
      }),
      1,
    );
    assert.equal(JSON.parse(logs.at(-1)).status, "remote-failed");

    // 4. Streamed stdout ending with {"status":"remote-unavailable"} fails closed and never falls back.
    assert.equal(
      await main(["land", "--remote", "linux-box"], {
        ...baseOpts,
        runRemote: async () => ({
          code: 0,
          stdout: '{"status":"remote-unavailable"}\n',
        }),
      }),
      1,
    );
    assert.equal(JSON.parse(logs.at(-1)).status, "remote-failed");

    // 5. Streamed stdout ending with {"status":"bogus-status"} fails closed and never lands in landings.jsonl.
    assert.equal(
      await main(["land", "--remote", "linux-box"], {
        ...baseOpts,
        runRemote: async () => ({
          code: 0,
          stdout: '{"status":"bogus-status"}\n',
        }),
      }),
      1,
    );
    assert.equal(JSON.parse(logs.at(-1)).status, "remote-failed");

    // Local fallback never ran, main never moved, staging refs are clean, and landings.jsonl has no bogus status.
    assert.equal(localChecks, 0);
    assert.equal(git(origin, "rev-parse", "main"), mainBefore);
    assert.equal(git(origin, "for-each-ref", STAGING_REF_PREFIX), "");
    const records = recordsOf(local);
    assert.equal(records.length, 5);
    assert.equal(
      records.some((record) => record.status === "bogus-status"),
      false,
    );
    assert.equal(
      records.some((record) => record.status === "remote-unavailable"),
      false,
    );
    assert.equal(
      records.some((record) => record.status === "landed"),
      false,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "AB#7668: POSIX SIGTERM during landRemote stops SSH child, stops the remote run and deletes staging ref; remote stop forwards SIGTERM to background child",
  POSIX_ONLY,
  async () => {
    const { root, origin, git, clone, commit } = setup();
    try {
      // Part 1: Local SIGTERM during landRemote stops SSH child and deletes refs/heads/landing-staging/<id>.
      const local = clone("sigterm-local");
      commit(local, "work.txt");
      const fakeBin = path.join(root, "fake-bin");
      const sshPidFile = path.join(root, "ssh-pids.txt");
      const sshStopFile = path.join(root, "ssh-stop.txt");
      fs.mkdirSync(fakeBin, { recursive: true });
      const fakeSsh = path.join(fakeBin, "ssh");
      fs.writeFileSync(
        fakeSsh,
        [
          "#!/bin/sh",
          'case "$*" in',
          "  *t3-remote-land-launch*)",
          "    exit 0",
          "    ;;",
          "  *t3-remote-land-stop*)",
          '    printf "stop\\n" >> "$SSH_STOP_FILE"',
          "    exit 0",
          "    ;;",
          "  *t3-remote-land-attach*)",
          '    "$NODE_BIN" -e \'require("node:net").createServer().listen(0, "127.0.0.1")\' &',
          "    WAIT_PID=$!",
          '    printf "%s %s\\n" "$$" "$WAIT_PID" > "$SSH_PID_FILE"',
          '    printf "SSH_LAND_READY\\n" >&2',
          '    wait "$WAIT_PID"',
          "    exit 0",
          "    ;;",
          '  *"exec node -e"*)',
          '    printf \'%s\\n\' \'{"ok":true,"dir":"/tmp/fake","load1":0.1,"cpus":4}\'',
          "    exit 0",
          "    ;;",
          "esac",
          "exit 1",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );

      let sawStagingRefBeforeSigterm = false;
      const localChild = spawn(
        process.execPath,
        [path.join(__dirname, "landing-turn.cjs"), "land", "--remote", "fake-box"],
        {
          cwd: local,
          env: {
            ...process.env,
            PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
            SSH_PID_FILE: sshPidFile,
            SSH_STOP_FILE: sshStopFile,
            NODE_BIN: process.execPath,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stderrBuf = "";
      let sentSigterm = false;
      const localExit = await new Promise((resolve, reject) => {
        localChild.on("error", reject);
        localChild.stderr.on("data", (chunk) => {
          stderrBuf += chunk.toString("utf8");
          if (!sentSigterm && stderrBuf.includes("SSH_LAND_READY")) {
            sentSigterm = true;
            sawStagingRefBeforeSigterm = git(origin, "for-each-ref", STAGING_REF_PREFIX).length > 0;
            localChild.kill("SIGTERM");
          }
        });
        localChild.on("close", (code, signal) => resolve({ code, signal }));
      });

      assert.equal(sentSigterm, true);
      assert.equal(sawStagingRefBeforeSigterm, true);
      assert.equal(localExit.signal, "SIGTERM");
      const [sshPid, waitPid] = fs.readFileSync(sshPidFile, "utf8").trim().split(/\s+/).map(Number);
      assert.ok(Number.isInteger(sshPid) && sshPid > 0);
      assert.ok(Number.isInteger(waitPid) && waitPid > 0);
      assert.equal(running(sshPid), false);
      assert.equal(running(waitPid), false);
      assert.equal(fs.readFileSync(sshStopFile, "utf8"), "stop\n");
      assert.equal(git(origin, "for-each-ref", STAGING_REF_PREFIX), "");

      // Part 2: the detached remote run survives its session, and the stop command forwards SIGTERM to its node
      // child, cleans up the temporary worktree and removes the run folder.
      const remoteSeed = clone("remote-sigterm-seed");
      const stubDir = path.join(remoteSeed, ".github", "scripts");
      fs.mkdirSync(stubDir, { recursive: true });
      fs.writeFileSync(
        path.join(stubDir, "landing-turn.cjs"),
        [
          'const fs = require("node:fs");',
          'const net = require("node:net");',
          'process.on("SIGTERM", () => {',
          '  fs.writeFileSync(process.env.REMOTE_CHILD_STOPPED, "term");',
          "  process.exit(143);",
          "});",
          'const server = net.createServer().listen(0, "127.0.0.1", () => {',
          '  process.stdout.write("REMOTE_CHILD_READY\\n");',
          "});",
          "void server;",
          "",
        ].join("\n"),
      );
      git(remoteSeed, "add", ".");
      git(remoteSeed, "commit", "-qm", "add remote sigterm stub");
      const stubTip = git(remoteSeed, "rev-parse", "HEAD");
      const stagingRef = `${STAGING_REF_PREFIX}sigterm-remote`;
      git(remoteSeed, "push", "-q", "origin", `${stubTip}:${stagingRef}`);

      const remoteCheckout = clone("remote-sigterm-checkout");
      const offlineCheckout = path.join(root, "offline");
      git(remoteCheckout, "worktree", "add", "-q", "-b", "offline", offlineCheckout);
      fs.rmSync(offlineCheckout, { recursive: true });
      const remoteTmp = path.join(root, "remote-sigterm-tmp");
      fs.mkdirSync(remoteTmp, { recursive: true });
      const remoteChildStopped = path.join(root, "remote-child-stopped");

      const remoteEnv = {
        ...process.env,
        HOME: root,
        TMPDIR: remoteTmp,
        PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
        REMOTE_CHILD_STOPPED: remoteChildStopped,
      };
      const runId = "sigterm-remote";
      const launched = await runShell(
        buildRemoteLandCommand({ remoteDir: remoteCheckout, stagingRef, tip: stubTip, runId }),
        remoteEnv,
      );
      assert.equal(launched.code, 0, launched.stderr);
      const runName = `t3-remote-land-${runId}`;
      // An attach session that ends (as SSH drops) leaves the run going; its output arrives in frames.
      const attach = spawn("sh", ["-c", buildRemoteAttachCommand(runName, { out: 0, err: 0 })], {
        env: remoteEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let attachStdout = "";
      let sentRemoteTerm = false;
      await new Promise((resolve, reject) => {
        attach.on("error", reject);
        attach.stdout.on("data", (chunk) => {
          attachStdout += chunk.toString("utf8");
          if (!sentRemoteTerm && attachStdout.includes("REMOTE_CHILD_READY")) {
            sentRemoteTerm = true;
            attach.kill("SIGKILL");
          }
        });
        attach.on("close", resolve);
      });
      assert.ok(attachStdout.startsWith("\no "), attachStdout);
      assert.equal(fs.existsSync(remoteChildStopped), false);
      const stopped = await runShell(buildRemoteStopCommand(runName), remoteEnv);
      assert.equal(stopped.code, 0, stopped.stderr);
      assert.equal(stopped.stdout.trim(), "143");

      assert.equal(sentRemoteTerm, true);
      assert.equal(fs.readFileSync(remoteChildStopped, "utf8"), "term");
      assert.equal(git(remoteCheckout, "branch", "--list", "remote-land-*"), "");
      assert.equal(git(remoteCheckout, "for-each-ref", "refs/tmp/remote-land-*"), "");
      assert.match(
        git(remoteCheckout, "worktree", "list", "--porcelain"),
        /branch refs\/heads\/offline/,
      );
      assert.deepEqual(fs.readdirSync(remoteTmp), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "AB#12200: a remote stop that its run outlives fails and keeps the run's folder, so the lander keeps its record",
  POSIX_ONLY,
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "landing-stop-outlived-"));
    const runName = "t3-remote-land-outlived";
    const runDir = path.join(root, "tmp", runName);
    fs.mkdirSync(runDir, { recursive: true });
    const run = spawn(
      process.execPath,
      ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); console.log("ready")'],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    try {
      await new Promise((resolve, reject) => {
        run.on("error", reject);
        run.stdout.once("data", resolve);
      });
      fs.writeFileSync(path.join(runDir, "pid"), String(run.pid));
      // The stop gives the run 30 seconds to end.
      const stopped = await runShell(buildRemoteStopCommand(runName), {
        ...process.env,
        HOME: root,
        TMPDIR: path.join(root, "tmp"),
      });
      assert.equal(stopped.code, 1, stopped.stderr);
      assert.match(
        stopped.stderr,
        /remote landing t3-remote-land-outlived still runs after its stop/,
      );
      assert.equal(running(run.pid), true);
      assert.deepEqual(fs.readdirSync(runDir), ["pid"]);
    } finally {
      run.kill("SIGKILL");
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "AB#12959: a restart stops a run that died without an exit code in the checkout its record names, then starts afresh",
  POSIX_ONLY,
  async (t) => {
    const fixture = setup();
    const { root, clone, commit, git } = fixture;
    try {
      const { checkout, tmp, env } = simulatedRemoteHost(fixture);
      const local = clone("local");
      git(local, "switch", "-q", "-c", "cs/remote");
      commit(local, "feature.txt");
      let stderr = "";
      t.mock.method(process.stderr, "write", (chunk) => {
        stderr += chunk;
        return true;
      });
      const landing = {
        cwd: local,
        hosts: ["sim-linux"],
        probeHost: async ({ host }) => ({ host, ok: true, dir: checkout, load1: 0.1, cpus: 4 }),
      };
      const answer = (code) => ({ code, signal: null, stdout: "", stderr: "" });

      // The launch is on its way when the first landing looks for its run, so the host has no such run yet.
      const first = await landRemote({
        ...landing,
        execSsh: async ({ remoteCommand }) =>
          answer(remoteCommand.includes("t3-remote-land-launch") ? 0 : 254),
      });
      assert.equal(first.status, "remote-disconnected");
      const recorded = JSON.parse(fs.readFileSync(remoteAttemptFile(local), "utf8"));
      assert.equal(recorded.dir, checkout);

      // The run starts after the restart looked for it, and dies before it can write how it ended.
      const runDir = path.join(tmp, recorded.runName);
      const branch = recorded.runName.replace(/^t3-/, "");
      const tmpRef = `refs/tmp/${branch}`;
      const dead = spawnSync(process.execPath, ["-e", ""]).pid;
      const second = await landRemote({
        ...landing,
        probeHost: async ({ host }) => ({ host, ok: false, fallback: "host-key" }),
        execSsh: async ({ remoteCommand }) => {
          if (!remoteCommand.includes("t3-remote-land-stop")) return answer(254);
          fs.mkdirSync(runDir);
          fs.writeFileSync(path.join(runDir, "pid"), String(dead));
          writeRunMeta({ remoteDir: checkout, runDir, branch, tmpRef, tip: recorded.head });
          git(checkout, "fetch", "-q", local, `HEAD:${tmpRef}`);
          return runShell(remoteCommand, env);
        },
      });
      assert.match(stderr, /ended without landing [0-9a-f]{12}; this one starts afresh/);
      assert.equal(second.status, "remote-refused");
      assert.equal(fs.existsSync(runDir), false);
      assert.equal(git(checkout, "for-each-ref", tmpRef), "");
      assert.equal(fs.existsSync(remoteAttemptFile(local)), false);
    } finally {
      t.mock.restoreAll();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
