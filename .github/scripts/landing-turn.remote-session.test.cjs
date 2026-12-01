const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const {
  STAGING_REF_PREFIX,
  testing: { buildRemoteCancelCommand, buildRemoteFollowCommand, buildRemoteLandCommand },
} = require("./landing-turn.cjs");
const { running, runShell, setup } = require("./landing-turn.testkit.cjs");

// oxlint-disable-next-line t3code/no-global-process-runtime -- plain CommonJS node:test script
const POSIX_ONLY = { skip: process.platform === "win32" };

test(
  "AB#7668: POSIX SIGTERM during landRemote stops SSH child, cancels the remote run and deletes staging ref; a remote run outlives its session until cancelled",
  POSIX_ONLY,
  async () => {
    const { root, origin, git, clone, commit } = setup();
    try {
      // Part 1: Local SIGTERM during landRemote stops SSH child and deletes refs/heads/landing-staging/<id>.
      const local = clone("sigterm-local");
      commit(local, "work.txt");
      const fakeBin = path.join(root, "fake-bin");
      const sshPidFile = path.join(root, "ssh-pids.txt");
      const cancelFile = path.join(root, "ssh-cancel.txt");
      fs.mkdirSync(fakeBin, { recursive: true });
      const fakeSsh = path.join(fakeBin, "ssh");
      fs.writeFileSync(
        fakeSsh,
        [
          "#!/bin/sh",
          'case "$*" in',
          '  *"exec node -e"*)',
          '    printf \'%s\\n\' \'{"ok":true,"dir":"/tmp/fake","load1":0.1,"cpus":4}\'',
          "    exit 0",
          "    ;;",
          "  *\"'cancel'\"*)",
          '    printf "%s\\n" "$*" > "$SSH_CANCEL_FILE"',
          "    exit 0",
          "    ;;",
          "esac",
          '"$NODE_BIN" -e \'require("node:net").createServer().listen(0, "127.0.0.1")\' &',
          "WAIT_PID=$!",
          'printf "%s %s\\n" "$$" "$WAIT_PID" > "$SSH_PID_FILE"',
          'printf "SSH_LAND_READY\\n"',
          'wait "$WAIT_PID"',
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
            SSH_CANCEL_FILE: cancelFile,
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
      assert.ok(fs.readFileSync(cancelFile, "utf8").includes("'cancel'"));
      assert.equal(git(origin, "for-each-ref", STAGING_REF_PREFIX), "");

      // Part 2: the remote run outlives a hung-up session; cancelling it stops its node child and removes its worktree.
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
          '  process.stderr.write("REMOTE_CHILD_READY\\n");',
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
      const remoteTmp = path.join(root, "remote-sigterm-tmp");
      fs.mkdirSync(remoteTmp, { recursive: true });
      const remoteChildStopped = path.join(root, "remote-child-stopped");

      const remoteCmd = buildRemoteLandCommand({
        remoteDir: remoteCheckout,
        stagingRef,
        tip: stubTip,
        runId: "sigterm-remote",
      });
      const remoteSessionEnv = {
        ...process.env,
        HOME: root,
        TMPDIR: remoteTmp,
        PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
        REMOTE_CHILD_STOPPED: remoteChildStopped,
      };
      const remoteChild = spawn("sh", ["-c", remoteCmd], {
        env: remoteSessionEnv,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      remoteChild.stdout.resume();
      await new Promise((resolve, reject) => {
        let remoteStderr = "";
        remoteChild.on("error", reject);
        remoteChild.stderr.on("data", (chunk) => {
          remoteStderr += chunk.toString("utf8");
          if (remoteStderr.includes("REMOTE_CHILD_READY")) resolve();
        });
      });
      const sessionClosed = new Promise((resolve) => remoteChild.on("close", resolve));
      // oxlint-disable-next-line t3code/no-raw-process-group-signal -- standalone CommonJS test; the detached leader has not exited
      process.kill(-remoteChild.pid, "SIGHUP");
      await sessionClosed;
      const runDir = path.join(remoteTmp, "t3-remote-land-sigterm-remote");
      assert.equal(fs.existsSync(path.join(runDir, "rc")), false);
      assert.equal(running(Number(fs.readFileSync(path.join(runDir, "pid"), "utf8"))), true);

      const cancelled = await runShell(
        buildRemoteCancelCommand({ runId: "sigterm-remote" }),
        remoteSessionEnv,
      );
      assert.equal(cancelled.code, 0);
      const followed = await runShell(
        buildRemoteFollowCommand({ runId: "sigterm-remote", offset: 0 }),
        remoteSessionEnv,
      );
      assert.equal(followed.code, 143);
      assert.ok(followed.stdout.includes("T3-REMOTE-LAND exit 143"));
      assert.ok(followed.stderr.includes("REMOTE_CHILD_READY"));
      assert.equal(fs.readFileSync(remoteChildStopped, "utf8"), "term");
      assert.equal(git(remoteCheckout, "branch", "--list", "remote-land-*"), "");
      assert.equal(git(remoteCheckout, "for-each-ref", "refs/tmp/remote-land-"), "");
      assert.deepEqual(fs.readdirSync(remoteTmp), ["t3-remote-land-sigterm-remote"]);
      assert.deepEqual(fs.readdirSync(runDir).sort(), ["log", "out", "pid", "rc"]);

      // A run whose supervisor died without an exit code, as on a host reboot, ends instead of being followed forever.
      const deadRunDir = path.join(remoteTmp, "t3-remote-land-dead-run");
      fs.mkdirSync(deadRunDir);
      fs.writeFileSync(path.join(deadRunDir, "log"), "");
      fs.writeFileSync(path.join(deadRunDir, "out"), "");
      const ended = spawn(process.execPath, ["-e", ""]);
      await new Promise((resolve) => ended.on("close", resolve));
      fs.writeFileSync(path.join(deadRunDir, "pid"), `${ended.pid}\n`);
      const deadFollow = await runShell(
        buildRemoteFollowCommand({ runId: "dead-run", offset: 0 }),
        remoteSessionEnv,
      );
      assert.equal(deadFollow.code, 1);
      assert.ok(deadFollow.stdout.includes("T3-REMOTE-LAND exit 1"));
      assert.ok(deadFollow.stderr.includes("ended without an exit code"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
