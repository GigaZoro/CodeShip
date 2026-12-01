const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  STAGING_REF_PREFIX,
  testing: {
    buildRemoteAttachCommand,
    buildRemoteLandCommand,
    buildRemoteStopCommand,
    createRemoteRunReader,
  },
} = require("./landing-turn.cjs");
const { runShell } = require("./landing-turn.testkit.cjs");

// oxlint-disable-next-line t3code/no-global-process-runtime -- plain CommonJS node:test script
const POSIX_ONLY = { skip: process.platform === "win32" };

test(
  "AB#8993: attach frames resume from whole-frame byte offsets across dropped sessions",
  POSIX_ONLY,
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "landing-attach-"));
    try {
      const env = { ...process.env, HOME: tmp, TMPDIR: tmp };
      const runName = "t3-remote-land-attachtest";
      const runDir = path.join(tmp, runName);
      fs.mkdirSync(runDir);
      // The first stdout frame ends inside "é", so its second byte arrives in the next frame and the next session.
      const outText = `${"a".repeat(65535)}é\n`;
      fs.writeFileSync(path.join(runDir, "out.log"), outText);
      fs.writeFileSync(path.join(runDir, "err.log"), "warn\n");
      fs.writeFileSync(path.join(runDir, "exit"), "3\n");
      const attach = async (offsets) => {
        const session = await runShell(buildRemoteAttachCommand(runName, offsets), env);
        return { code: session.code, bytes: session.stdoutBytes };
      };

      const written = [];
      const reader = createRemoteRunReader((text) => written.push(text));
      const first = await attach({ out: 0, err: 0 });
      assert.equal(first.code, 0);
      // A login banner without a newline, then the session drops partway into the second frame's header.
      const secondFrame = first.bytes.indexOf("o 2\n", 65536);
      reader.take("Last login: today");
      for (const byte of first.bytes.subarray(0, secondFrame + 2)) reader.take(Buffer.from([byte]));
      reader.endSession();
      assert.deepEqual(reader.offsets(), { out: 65536, err: 0 });
      assert.equal(reader.ended(), false);

      const second = await attach(reader.offsets());
      assert.equal(second.code, 0);
      reader.take(second.bytes);
      reader.endSession();
      assert.equal(reader.ended(), true);
      assert.equal(reader.exitCode(), 3);
      assert.equal(reader.finish(), null);
      assert.equal(written.join(""), `Last login: today\n${outText}warn\n`);

      // A run that died without writing its exit code is lost; a run folder that is gone fails the attach with 254.
      fs.rmSync(path.join(runDir, "exit"));
      fs.writeFileSync(path.join(runDir, "pid"), "99999999\n");
      const lostReader = createRemoteRunReader(() => {});
      lostReader.take((await attach(reader.offsets())).bytes);
      assert.equal(lostReader.ended(), true);
      assert.equal(lostReader.exitCode(), null);
      fs.rmSync(runDir, { recursive: true });
      assert.equal((await attach({ out: 0, err: 0 })).code, 254);

      // A stop that reaches the host before its launch leaves an ended run, so the late launch starts nothing.
      assert.equal((await runShell(buildRemoteStopCommand("t3-remote-land-late"), env)).code, 0);
      const lateLaunch = buildRemoteLandCommand({
        remoteDir: tmp,
        stagingRef: `${STAGING_REF_PREFIX}late`,
        tip: "0".repeat(40),
        runId: "late",
      });
      assert.equal((await runShell(lateLaunch, env)).code, 0);
      assert.deepEqual(fs.readdirSync(path.join(tmp, "t3-remote-land-late")), ["exit"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);
