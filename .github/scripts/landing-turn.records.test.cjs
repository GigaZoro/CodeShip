const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  CHECK_METRICS_FILE_ENV,
  RECORD_ENV,
  testing: { acquireCheckoutSlot, runCheck },
} = require("./landing-turn.cjs");
const { land, main, release, tryAcquire } = require("./landing-turn.api.testkit.cjs");
const { startLandingRecord } = require("./landing-record.cjs");
const { parseTestFailures } = require("./check-test-failures.cjs");
const { copyLanderScripts, setup } = require("./landing-turn.repo.testkit.cjs");
const { POSIX_ONLY } = require("./landing-turn.env.testkit.cjs");
const { recordsOf } = require("./landing-turn.records.testkit.cjs");

test("a landing records one line with its status, commits and the time each phase took", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    git(dir, "switch", "-q", "-c", "topic/recorded");
    commit(dir, "recorded.txt");
    const base = git(dir, "rev-parse", "HEAD~1");
    const holder = clone("holder");
    const held = tryAcquire({ cwd: holder, remote: origin, runId: "holder" });
    let elapsed = 0;

    const result = await land({
      cwd: dir,
      remote: origin,
      now: () => Date.UTC(2026, 0, 1),
      recordClock: () => elapsed,
      check: () => ((elapsed += 1000), true),
      sleep: () => {
        elapsed += 5000;
        release({ cwd: holder, remote: origin }, held);
      },
    });

    assert.equal(result.status, "landed");
    // The whole record: a field added, renamed or dropped changes what landing measurements read.
    assert.deepEqual(recordsOf(dir), [
      {
        schema: 2,
        startedAt: "2026-01-01T00:00:00.000Z",
        branch: "topic/recorded",
        base,
        head: git(dir, "rev-parse", "HEAD"),
        status: "landed",
        stage: "under-turn",
        releaseConfirmed: true,
        tree: git(dir, "rev-parse", "HEAD^{tree}"),
        durationMs: 6000,
        phases: { localSlotWait: 0, preWaitCheck: 1000, waitForTurn: 5000, push: 0, leaseHold: 0 },
      },
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing records a check that failed under the turn apart from one that failed before the wait", async () => {
  const { root, git, origin, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    const mover = clone("mover");
    let elapsed = 0;
    const failing = (check, onTurnRequest) =>
      land({ cwd: dir, remote: origin, recordClock: () => elapsed, check, onTurnRequest });

    assert.equal((await failing(() => false)).status, "check-failed");
    const underTurn = await failing(
      (turn) => {
        elapsed += turn === null ? 1000 : 3000;
        return turn === null;
      },
      () => {
        commit(mover, "mover.txt");
        git(mover, "push", "-q", "origin", "HEAD:main");
      },
    );

    assert.equal(underTurn.status, "check-failed");
    const records = recordsOf(dir);
    assert.deepEqual(
      records.map(({ status, stage, base }) => [status, stage, base]),
      [
        ["check-failed", "before-wait", git(mover, "rev-parse", "HEAD~1")],
        ["check-failed", "under-turn", git(mover, "rev-parse", "HEAD")],
      ],
    );
    assert.deepEqual(records[1].phases, {
      localSlotWait: 0,
      preWaitCheck: 1000,
      waitForTurn: 0,
      rebase: 0,
      underTurnCheck: 3000,
      leaseHold: 3000,
    });
    assert.equal(records[1].head, git(dir, "rev-parse", "HEAD"));
    assert.equal(records[1].tree, git(dir, "rev-parse", "HEAD^{tree}"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("test failure metadata keeps unique, bounded repo-relative identities", () => {
  const valid = { file: "scripts/example.test.ts", name: "rejects invalid input" };
  const invalidFiles = [
    "/tmp/example.test.ts",
    "C:/example.test.ts",
    "//host/share/example.test.ts",
    "scripts/../example.test.ts",
    "scripts//example.test.ts",
    "scripts\\example.test.ts",
    "scripts/file:stream",
    "x".repeat(401),
  ];
  assert.deepEqual(parseTestFailures({ file: valid.file, name: valid.name }), []);
  assert.deepEqual(
    parseTestFailures([
      ...invalidFiles.map((file) => ({ file, name: valid.name })),
      { ...valid, name: "x".repeat(401) },
      null,
      valid,
      valid,
    ]),
    [valid],
  );
  assert.equal(
    parseTestFailures(Array.from({ length: 25 }, (_, index) => ({ ...valid, name: String(index) })))
      .length,
    20,
  );
});

test("a landing refuses a third check:changed of code that failed it twice, naming the failures, until the code or main changes", async () => {
  const { root, git, origin, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    const helper = path.join(root, "fail-check.cjs");
    fs.writeFileSync(
      helper,
      [
        'const fs = require("node:fs");',
        `const metricsPath = process.env[${JSON.stringify(CHECK_METRICS_FILE_ENV)}];`,
        'const failedSteps = JSON.parse(Buffer.from(process.argv[2], "base64").toString("utf8"));',
        "if (metricsPath && failedSteps) fs.writeFileSync(metricsPath, JSON.stringify({ schema: 1, slotWaitMs: 0, failedSteps }));",
        "process.exit(failedSteps === true ? 0 : 1);",
      ].join("\n"),
    );
    // As main() runs check:changed: the landing's own context reaches runCheck, which reports what failed.
    const checkReporting =
      (failedSteps) => (turn, base, budgetSeconds, directory, signal, checkoutContext) =>
        runCheck(directory, turn, base, budgetSeconds, signal, {
          ...checkoutContext,
          installCommand: `"${process.execPath}" -e "process.exit(0)"`,
          checkCommand: `"${process.execPath}" "${helper}" ${Buffer.from(JSON.stringify(failedSteps)).toString("base64")}`,
          stdio: "pipe",
        });
    const reports = [];
    const landWith = (check) =>
      land({ cwd: dir, remote: origin, check, report: (text) => reports.push(text) });
    const lint = [{ name: "lint", outcome: "FAIL" }];
    const tests = [
      {
        name: "test (2 files)",
        outcome: "FAIL",
        failedTests: [{ file: "scripts/example.test.ts", name: "fails its assertion" }],
      },
      { name: "typecheck @t3tools/web", outcome: "TIMEOUT" },
    ];

    // A run that only timed out, or failed outside check:changed's steps, says nothing about the code.
    for (const steps of [[{ name: "lint", outcome: "TIMEOUT" }], null, lint, tests]) {
      assert.equal((await landWith(checkReporting(steps))).status, "check-failed");
    }
    // A new commit of the same code, as a rebase onto the same main or a reworded message makes, is no reason to check.
    git(dir, "commit", "-q", "--amend", "-m", "reworded");
    const refused = await landWith(() => assert.fail("checked a third time"));

    const head = git(dir, "rev-parse", "HEAD");
    assert.deepEqual(
      [refused.status, refused.head, refused.failures.map((failure) => failure.failedSteps)],
      ["check-backoff", head, [lint, tests]],
    );
    assert.match(
      reports.at(-1),
      /failed 2 times[\s\S]*: FAIL lint\n[\s\S]*: FAIL test \(2 files\), TIMEOUT typecheck @t3tools\/web\n/,
    );
    assert.match(reports.at(-1), /"scripts\/example\.test\.ts" :: "fails its assertion"/);
    const tree = git(dir, "rev-parse", "HEAD^{tree}");
    assert.deepEqual(
      recordsOf(dir).map((record) => [record.status, record.tree === tree, record.failedSteps]),
      [
        ["check-failed", true, [{ name: "lint", outcome: "TIMEOUT" }]],
        ["check-failed", true, undefined],
        ["check-failed", true, lint],
        ["check-failed", true, tests],
        ["check-backoff", true, undefined],
      ],
    );
    // Changed code is checked again; so is the same code against a main that moved, here to the commit below it.
    commit(dir, "fix.txt");
    for (let run = 0; run < 2; run += 1) {
      assert.equal((await landWith(checkReporting(lint))).status, "check-failed");
    }
    git(dir, "push", "-q", "origin", "HEAD~1:main");
    assert.equal((await landWith(checkReporting(true))).status, "landed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a failed landing records which step failed, a hash of the failing steps, and the gate waits that took no time", async () => {
  const { root, origin, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    const helper = path.join(root, "fail-check.cjs");
    fs.writeFileSync(
      helper,
      [
        'const fs = require("node:fs");',
        `const metricsPath = process.env[${JSON.stringify(CHECK_METRICS_FILE_ENV)}];`,
        'const failedSteps = JSON.parse(Buffer.from(process.argv[2], "base64").toString("utf8"));',
        "if (metricsPath) fs.writeFileSync(metricsPath, JSON.stringify({ schema: 1, slotWaitMs: 0, failedSteps }));",
        "process.exit(1);",
      ].join("\n"),
    );
    const exiting = (code) => `"${process.execPath}" -e "process.exit(${code})"`;
    const checkWith =
      ({ install = exiting(0), failedSteps = [] }) =>
      (turn, base, budgetSeconds, directory, signal, checkoutContext) =>
        runCheck(directory, turn, base, budgetSeconds, signal, {
          ...checkoutContext,
          installCommand: install,
          checkCommand: `"${process.execPath}" "${helper}" ${Buffer.from(JSON.stringify(failedSteps)).toString("base64")}`,
          stdio: "pipe",
        });
    const landWith = (check) => land({ cwd: dir, remote: origin, check, report: () => {} });

    const suite = { name: "suite apps/server", outcome: "FAIL" };
    const attempts = [
      { failedSteps: [{ name: "lint", outcome: "FAIL" }] },
      { failedSteps: [{ name: "lint", outcome: "TIMEOUT" }, suite] },
      { failedSteps: [{ name: "typecheck @t3tools/web", outcome: "TIMEOUT" }] },
      { failedSteps: [] },
      { install: exiting(1) },
    ];
    for (const [index, options] of attempts.entries()) {
      // New code each time, so the back-off on code that failed twice does not refuse the run.
      commit(dir, `attempt-${index}.txt`);
      assert.equal((await landWith(checkWith(options))).status, "check-failed");
    }

    const records = recordsOf(dir);
    assert.deepEqual(
      records.map((record) => record.failedStep),
      ["lint", "test", "timeout", "other", "install"],
    );
    const hashes = records.map((record) => record.failedGroupHash);
    assert.ok(hashes.slice(0, 3).every((hash) => /^[0-9a-f]{12}$/.test(hash)));
    assert.equal(new Set(hashes.slice(0, 3)).size, 3);
    assert.deepEqual(hashes.slice(3), [undefined, undefined]);
    // Waits that took no time are measured, so a percentile over them is over every landing, not only the waiters.
    assert.deepEqual(
      records.map(({ phases }) => [phases.localSlotWait, phases.checkSlotWait]),
      [
        [0, 0],
        [0, 0],
        [0, 0],
        [0, 0],
        [0, undefined],
      ],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing that failed while waiting for a checkout slot records the slot as its failed step", async () => {
  const { root, origin, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    const held = await acquireCheckoutSlot({ cwd: dir, role: "preWait", warmLimit: 1 });
    try {
      await assert.rejects(
        land({
          cwd: dir,
          remote: origin,
          warmLimit: 1,
          check: () => true,
          waitSlot: () => {
            throw new Error("slot wait broke");
          },
        }),
        /slot wait broke/,
      );
    } finally {
      held.release();
    }
    const [record] = recordsOf(dir);
    assert.equal(record.status, "error");
    assert.equal(record.failedStep, "slot");
    assert.ok(record.phases.localSlotWait >= 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a failed check's step reaches the result line, and the submitting clone of a remote landing records it", async (t) => {
  const { root, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    const logs = [];
    t.mock.method(console, "log", (line) => logs.push(String(line)));
    const failure = { failedStep: "lint", failedGroupHash: "0123456789ab" };
    const code = await main(["land"], {
      cwd: dir,
      check: (turn, base, budgetSeconds, directory, signal, checkoutContext) => {
        checkoutContext.recordCheckFailure(failure);
        return false;
      },
    });
    assert.equal(code, 1);
    assert.deepEqual(JSON.parse(logs.at(-1)), { status: "check-failed", ...failure });

    const submitter = clone("submitter");
    commit(submitter, "work.txt");
    await main(["land", "--remote", "linux-box"], {
      cwd: submitter,
      probeHost: async ({ host }) => ({
        host,
        ok: true,
        dir: "/srv/CodeShip",
        load1: 0.2,
        cpus: 8,
      }),
      runRemote: async () => ({ code: 1, stdout: `${logs.at(-1)}\n` }),
    });
    const [remote] = recordsOf(submitter);
    assert.deepEqual(
      [remote.status, remote.failedStep, remote.failedGroupHash],
      ["check-failed", "lint", "0123456789ab"],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing that rebases before its wait and its relaunch record one line between them, a conflict one of its own and its result line", async (t) => {
  const { root, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "mine.txt");
    const mover = clone("mover");
    commit(mover, "mover.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    let elapsed = 0;
    let carried;

    const rebased = await land({
      cwd: dir,
      remote: "origin",
      now: () => Date.UTC(2026, 0, 1),
      // Each reading is a second after the last.
      recordClock: () => (elapsed += 1000),
      check: () => assert.fail("checked"),
      onRebased: (state) => (carried = state),
    });
    assert.equal(rebased.status, "rebased");
    assert.deepEqual(recordsOf(dir), []);

    // As the first process starts the relaunch: its record's state in the environment, which no check may inherit.
    process.env[RECORD_ENV] = carried;
    const logs = [];
    t.mock.method(console, "log", (line) => logs.push(String(line)));
    t.mock.method(console, "error", () => {});
    const code = await main(["land-rebased", "--base", rebased.base, "--head", rebased.head], {
      cwd: dir,
      check: () => !(RECORD_ENV in process.env),
    });

    assert.equal(code, 0);
    const [record, ...others] = recordsOf(dir);
    assert.deepEqual(others, []);
    assert.deepEqual(
      [record.status, record.startedAt, record.base, record.head],
      ["landed", "2026-01-01T00:00:00.000Z", rebased.base, rebased.head],
    );
    assert.deepEqual(Object.keys(record.phases), [
      "rebase",
      "localSlotWait",
      "preWaitCheck",
      "waitForTurn",
      "push",
      "leaseHold",
    ]);
    // The turn is held from its take until the work under it ends, the push included.
    assert.ok(record.phases.leaseHold >= record.phases.push, JSON.stringify(record.phases));
    // The first process's rebase and its three seconds, with what the relaunch took added.
    assert.equal(record.phases.rebase, 1000);
    assert.ok(record.durationMs >= 3000, `${record.durationMs}`);

    for (const [lander, text] of [
      [dir, "mine\n"],
      [mover, "theirs\n"],
    ]) {
      git(lander, "pull", "-q", "--rebase", "origin", "main");
      fs.writeFileSync(path.join(lander, "base.txt"), text);
      git(lander, "commit", "-qam", text.trim());
    }
    git(mover, "push", "-q", "origin", "HEAD:main");
    await assert.rejects(
      () => land({ cwd: dir, remote: "origin", check: () => assert.fail("checked") }),
      /git rebase failed[^]*conflicting files: base\.txt/,
    );
    const conflict = recordsOf(dir).at(-1);
    assert.deepEqual(conflict.conflictFiles, ["base.txt"]);
    assert.deepEqual(
      [recordsOf(dir).length, conflict.status, conflict.stage, Object.keys(conflict.phases)],
      [2, "conflict", "before-wait", ["rebase"]],
    );
    // A caller, a remote landing's included, reads the conflict from the result line, as every other outcome.
    assert.equal(
      await main(["land", "--local"], { cwd: dir, check: () => assert.fail("checked") }),
      1,
    );
    assert.deepEqual(JSON.parse(logs.at(-1)), { status: "conflict", files: ["base.txt"] });
  } finally {
    delete process.env[RECORD_ENV];
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "a stop sent to a landing alone ends the landing it relaunched after its rebase",
  POSIX_ONLY,
  async () => {
    const { root, origin, git, clone, commit } = setup();
    const pids = path.join(root, "check-pids");
    try {
      const seed = clone("seed-relaunch");
      copyLanderScripts(seed);
      git(seed, "add", ".");
      git(seed, "commit", "-qm", "add landing scripts");
      git(seed, "push", "-q", "origin", "HEAD:main");
      const local = clone("local-relaunch");
      git(local, "switch", "-q", "-c", "cs/relaunch");
      commit(local, "relaunch.txt");
      const mover = clone("mover-relaunch");
      commit(mover, "newer.txt");
      git(mover, "push", "-q", "origin", "HEAD:main");
      const moved = git(origin, "rev-parse", "main");

      const bin = path.join(root, "bin");
      const finished = path.join(root, "check-finished");
      fs.mkdirSync(bin);
      // A check the stop misses outlives its sleep and lands; one it ends never writes the marker.
      fs.writeFileSync(
        path.join(bin, "vp"),
        [
          "#!/bin/sh",
          'case "$*" in *check:changed*)',
          "  sleep 120 & SLEEPER=$!",
          '  printf "%s %s\\n" "$$" "$SLEEPER" > "$CHECK_PIDS"; echo VP-CHECK-WAITING; wait "$SLEEPER"',
          '  : > "$CHECK_FINISHED"',
          "  ;; esac",
          "exit 0",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const lander = spawn(
        process.execPath,
        [path.join(local, ".github", "scripts", "landing-turn.cjs"), "land", "--local"],
        {
          cwd: local,
          env: {
            ...process.env,
            PATH: `${bin}:${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
            CHECK_PIDS: pids,
            CHECK_FINISHED: finished,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      // The check inherits the lander's output, so it closes only once every process of the check is gone.
      const closed = new Promise((resolve) => lander.on("close", (code) => resolve(code)));
      let output = "";
      await new Promise((resolve, reject) => {
        const watch = (chunk) => {
          output += chunk.toString("utf8");
          if (output.includes("VP-CHECK-WAITING")) resolve();
        };
        lander.stdout.on("data", watch);
        lander.stderr.on("data", watch);
        lander.on("exit", () =>
          reject(new Error(`the landing ended before its check ran:\n${output}`)),
        );
      });

      lander.kill("SIGTERM");
      assert.notEqual(await closed, 0);
      assert.equal(
        fs.existsSync(finished),
        false,
        "the relaunched landing's check ran on after the stop",
      );
      assert.equal(git(origin, "rev-parse", "main"), moved);
    } finally {
      if (fs.existsSync(pids)) {
        for (const pid of fs.readFileSync(pids, "utf8").trim().split(" ").map(Number)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch (error) {
            if (error.code !== "ESRCH") throw error;
          }
        }
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test("a record that cannot be written warns once and leaves the landing's outcome as it was", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    // A file where the records' folder goes.
    fs.writeFileSync(path.join(dir, ".git", "t3-landing"), "");
    const warnings = [];
    t.mock.method(process.stderr, "write", (chunk) => warnings.push(String(chunk)) > 0);

    const failed = await land({ cwd: dir, remote: origin, check: () => false });
    const landed = await land({ cwd: dir, remote: origin, check: () => true });
    t.mock.restoreAll();

    assert.deepEqual([failed, landed.status], [{ status: "check-failed" }, "landed"]);
    assert.equal(git(origin, "rev-parse", "main"), git(dir, "rev-parse", "HEAD"));
    const unrecorded = warnings.filter((line) => line.includes("could not record the landing"));
    assert.equal(unrecorded.length, 2, warnings.join(""));
    for (const line of unrecorded) assert.match(line, /^[^\n]+\n$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the landing records stay bounded: a full file replaces the one before it", async () => {
  const { root, origin, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    const folder = path.join(dir, ".git", "t3-landing");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "landings.1.jsonl"), '{"old":0}\n');
    fs.writeFileSync(path.join(folder, "landings.jsonl"), '{"old":1}\n'.repeat(999));
    const fail = () => land({ cwd: dir, remote: origin, check: () => false });

    await fail();
    await fail();

    const rotated = recordsOf(dir, "landings.1.jsonl");
    assert.deepEqual(
      [rotated.length, rotated[0], rotated.at(-1).status, recordsOf(dir).length],
      [1000, { old: 1 }, "check-failed", 1],
    );

    // A lock left by a lander that died while rotating: the next landing clears it, the one after rotates.
    const lock = path.join(folder, "landings.jsonl.lock");
    fs.mkdirSync(lock);
    const longAgo = new Date(Date.UTC(2026, 0, 1));
    fs.utimesSync(lock, longAgo, longAgo);
    fs.writeFileSync(path.join(folder, "landings.jsonl"), '{"old":2}\n'.repeat(999));
    await fail();
    await fail();
    assert.deepEqual(
      [recordsOf(dir, "landings.1.jsonl").length, fs.existsSync(lock), recordsOf(dir).length],
      [1001, false, 0],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a relaunch keeps only the carried fields of their own type", (t) => {
  const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), "landing-record-"));
  t.after(() => fs.rmSync(gitDir, { recursive: true, force: true }));
  t.mock.method(process.stderr, "write", () => true);
  const carried = [
    JSON.stringify({ startedAt: {}, elapsedMs: "x", phases: { rebase: 5, push: "y" } }),
    JSON.stringify({ phases: "abc" }),
    "123",
    "not json",
  ];

  for (const value of carried) {
    startLandingRecord({ now: () => Date.UTC(2026, 0, 1), clock: () => 0, carried: value }).write(
      () => gitDir,
      "landed",
    );
  }

  const records = fs
    .readFileSync(path.join(gitDir, "t3-landing", "landings.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    records.map(({ startedAt, durationMs, phases }) => [startedAt, durationMs, phases]),
    [
      ["2026-01-01T00:00:00.000Z", 0, { rebase: 5 }],
      ["2026-01-01T00:00:00.000Z", 0, {}],
      ["2026-01-01T00:00:00.000Z", 0, {}],
      ["2026-01-01T00:00:00.000Z", 0, {}],
    ],
  );
});

test("startLandingRecord keeps a failed Windows check's failure lines, bounded", (t) => {
  const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), "landing-record-windows-"));
  t.after(() => fs.rmSync(gitDir, { recursive: true, force: true }));
  const record = startLandingRecord({ now: () => Date.UTC(2026, 0, 1), clock: () => 0 });
  record.note({
    windowsFailures: [
      "apps/server/src/a.test.ts:12 AssertionError: expected 1 to be 2",
      "x".repeat(1000),
      42,
      ...Array.from({ length: 20 }, (_, index) => `line ${index}`),
    ],
  });
  record.write(() => gitDir, "windows-check-failed");
  const [written] = fs
    .readFileSync(path.join(gitDir, "t3-landing", "landings.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(written.windowsFailures.length, 10);
  assert.equal(
    written.windowsFailures[0],
    "apps/server/src/a.test.ts:12 AssertionError: expected 1 to be 2",
  );
  assert.equal(written.windowsFailures[1].length, 300);
});

test("startLandingRecord.add accumulates positive phase durations, ignores invalid values, and survives carry()", (t) => {
  const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), "landing-record-add-"));
  t.after(() => fs.rmSync(gitDir, { recursive: true, force: true }));

  const ignored = startLandingRecord({ now: () => Date.UTC(2026, 0, 1), clock: () => 0 });
  for (const invalid of [
    0,
    -1,
    -0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "100",
    null,
    undefined,
  ]) {
    ignored.add("checkSlotWait", invalid);
  }
  ignored.write(() => gitDir, "landed");

  const first = startLandingRecord({ now: () => Date.UTC(2026, 0, 1), clock: () => 0 });
  first.add("checkSlotWait", 120.4);
  first.add("checkSlotWait", 0);
  first.add("checkSlotWait", 80.3);
  const carried = first.carry();

  const relaunched = startLandingRecord({
    now: () => Date.UTC(2026, 0, 1),
    clock: () => 0,
    carried,
  });
  relaunched.add("checkSlotWait", 50);
  relaunched.write(() => gitDir, "landed");

  const records = fs
    .readFileSync(path.join(gitDir, "t3-landing", "landings.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    records.map((entry) => entry.phases),
    [{}, { checkSlotWait: 251 }],
  );
});

test("land() accumulates inner check:changed slotWaitMs across preWaitCheck and underTurnCheck into landings.jsonl, and the part waited under the turn", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    const helper = path.join(root, "emit-metrics.cjs");
    fs.writeFileSync(
      helper,
      [
        'const fs = require("node:fs");',
        `const metricsPath = process.env[${JSON.stringify(CHECK_METRICS_FILE_ENV)}];`,
        "if (metricsPath) fs.writeFileSync(metricsPath, JSON.stringify({ schema: 1, slotWaitMs: Number(process.argv[2]), ...(process.env.T3_LANDING_TURN ? { turnSlotWaitMs: 300 } : {}) }));",
      ].join("\n"),
    );
    const noopInstall = `"${process.execPath}" -e "process.exit(0)"`;
    const mover = clone("mover");
    let checkCalls = 0;
    const result = await land({
      cwd: dir,
      remote: origin,
      onTurnRequest: () => {
        commit(mover, "moved.txt");
        git(mover, "push", "-q", "origin", "HEAD:main");
      },
      check: async (turn, base, budgetSeconds, directory, signal, checkoutContext) => {
        checkCalls += 1;
        const waitMs = turn === null ? 1200 : 800;

        return runCheck(directory, turn, base, budgetSeconds, signal, {
          ...checkoutContext,
          installCommand: noopInstall,
          checkCommand: `"${process.execPath}" "${helper}" ${waitMs}`,
          stdio: "pipe",
        });
      },
    });
    assert.equal(result.status, "landed");
    assert.equal(checkCalls, 2);
    const [landRecord] = recordsOf(dir);
    assert.equal(landRecord.phases.checkSlotWait, 2000);
    assert.equal(landRecord.phases.turnSlotWait, 300);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing's record counts the installs its checks ran or skipped and the test groups they replayed, and times their publish", async () => {
  const { root, clone, commit, origin } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    const result = await land({
      cwd: dir,
      remote: origin,
      warmLimit: 1,
      check: (turn, base, budgetSeconds, directory, signal, checkoutContext) => {
        checkoutContext.recordInstall("skipped");
        checkoutContext.recordTestCache({ hits: 12, misses: 3, publishMs: 400 });
        checkoutContext.recordTestCache({ hits: 1, misses: 0, publishMs: 0 });
        return true;
      },
    });
    assert.equal(result.status, "landed");
    const [record] = recordsOf(dir);
    assert.deepEqual(record.installs, { ran: 0, skipped: 1 });
    assert.deepEqual(
      [record.testCache, record.phases.testCachePublish],
      [{ hits: 13, misses: 3 }, 400],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("land() records checkMode from check:changed metrics in landings.jsonl", async () => {
  const { root, origin, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    const helper = path.join(root, "emit-mode.cjs");
    fs.writeFileSync(
      helper,
      [
        'const fs = require("node:fs");',
        `const metricsPath = process.env[${JSON.stringify(CHECK_METRICS_FILE_ENV)}];`,
        'if (metricsPath) fs.writeFileSync(metricsPath, JSON.stringify({ schema: 1, slotWaitMs: 0, failedSteps: [], checkMode: process.env.CHECK_CHANGED_FAIL_FAST === "1" ? "fail-fast" : "full" }));',
      ].join("\n"),
    );
    const result = await land({
      cwd: dir,
      remote: origin,
      check: (turn, base, budgetSeconds, directory, signal, checkoutContext) =>
        runCheck(directory, turn, base, budgetSeconds, signal, {
          ...checkoutContext,
          installCommand: `"${process.execPath}" -e "process.exit(0)"`,
          checkCommand: `"${process.execPath}" "${helper}"`,
          stdio: "pipe",
        }),
    });
    assert.equal(result.status, "landed");
    const [landRecord] = recordsOf(dir);
    assert.equal(landRecord.checkMode, "fail-fast");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing record carries each check class's scope and CPU pressure, and ignores unknown classes", () => {
  const record = startLandingRecord({ now: () => 0, clock: () => 0 });
  record.noteCheckLoad("turn", { arm: "on", scoped: true, psiStart: 41.5, psiEnd: 12.25 });
  record.noteCheckLoad("preWait", { scoped: false, psiStart: "x", psiEnd: null });
  record.noteCheckLoad("surprise", { scoped: true, psiStart: 1, psiEnd: 1 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-record-loads-"));
  try {
    record.write(() => dir, "landed");
    const [line] = fs
      .readFileSync(path.join(dir, "t3-landing", "landings.jsonl"), "utf8")
      .trim()
      .split("\n");
    assert.deepEqual(JSON.parse(line).checkLoads, {
      turn: { arm: "on", scoped: true, psiStart: 41.5, psiEnd: 12.25 },
      preWait: { arm: "ineligible", scoped: false, psiStart: null, psiEnd: null },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
