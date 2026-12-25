const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  CHECK_METRICS_FILE_ENV,
  testing: { checkScope, runCheck, withPrivateCheckout },
} = require("./landing-turn.cjs");
const { checkoutFixture } = require("./landing-turn.repo.testkit.cjs");
const { signalServer } = require("./landing-turn.signals.testkit.cjs");

test("runCheck rebuilds and retries install once when install fails in a reused warm checkout", async () => {
  const { root, dir, second } = checkoutFixture();
  try {
    // Seed a warm checkout with a poisoned marker file inside node_modules.
    await withPrivateCheckout({ cwd: dir, commit: second, warmLimit: 1 }, (directory) => {
      fs.mkdirSync(path.join(directory, "node_modules"), { recursive: true });
      fs.writeFileSync(path.join(directory, "node_modules/poison"), "bad");
    });

    // Install script fails while node_modules/poison exists, succeeds after clean rebuild removes it.
    const installScript = path.join(root, "install.js");
    const runsLog = path.join(root, "install-runs.log");
    fs.writeFileSync(
      installScript,
      [
        'const fs = require("node:fs");',
        `fs.appendFileSync(${JSON.stringify(runsLog)}, "install\\n");`,
        'if (fs.existsSync("node_modules/poison")) process.exit(1);',
      ].join("\n"),
    );

    const passed = await withPrivateCheckout(
      { cwd: dir, commit: second, warmLimit: 1 },
      (directory, context) => {
        assert.equal(context.reused, true);
        return runCheck(directory, null, second, undefined, undefined, {
          ...context,
          installCommand: `"${process.execPath}" "${installScript}"`,
          checkCommand: `"${process.execPath}" -e "process.exit(0)"`,
          stdio: "pipe",
        });
      },
    );

    assert.equal(passed, true);
    assert.deepEqual(fs.readFileSync(runsLog, "utf8").trim().split("\n"), ["install", "install"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("runCheck passes abort signal into rebuild(signal) and stops without retrying install on abort", async () => {
  const { root, dir, second } = checkoutFixture();
  try {
    await withPrivateCheckout({ cwd: dir, commit: second, warmLimit: 1 }, () => {});

    const runsLog = path.join(root, "install-runs.log");
    const installScript = path.join(root, "install-fail.js");
    fs.writeFileSync(
      installScript,
      [
        'const fs = require("node:fs");',
        `fs.appendFileSync(${JSON.stringify(runsLog)}, "install\\n");`,
        "process.exit(1);",
      ].join("\n"),
    );

    const lost = new AbortController();
    let seenSignal = null;
    const passed = await withPrivateCheckout(
      { cwd: dir, commit: second, warmLimit: 1 },
      (directory, context) => {
        assert.equal(context.reused, true);
        return runCheck(directory, "turn", second, 60, lost.signal, {
          ...context,
          rebuild: async (signal) => {
            seenSignal = signal;
            lost.abort(new Error("lost turn during rebuild"));
            await context.rebuild(signal);
          },
          installCommand: `"${process.execPath}" "${installScript}"`,
          checkCommand: `"${process.execPath}" -e "process.exit(0)"`,
          stdio: "pipe",
        });
      },
    );

    assert.equal(passed, false);
    assert.equal(seenSignal, lost.signal);
    assert.deepEqual(fs.readFileSync(runsLog, "utf8").trim().split("\n"), ["install"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("runCheck skips spawning checkCommand when checkout teardown starts right after install", async () => {
  const { root, dir } = checkoutFixture();
  try {
    let stopping = false;
    let spawns = 0;
    const ok = await runCheck(dir, "turn-1", "HEAD", undefined, undefined, {
      installCommand: `"${process.execPath}" -e "process.exit(0)"`,
      checkCommand: `"${process.execPath}" -e "process.exit(0)"`,
      stdio: "ignore",
      isStopping: () => stopping,
      onSpawn: () => {
        spawns += 1;
        // Simulate SIGTERM arriving right as installCommand finishes and before checkCommand starts.
        stopping = true;
      },
    });
    assert.equal(ok, false);
    assert.equal(spawns, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("runCheck isolates metrics in a private temp dir, sweeps *.tmp, guards callback errors, and strips mixed-case metrics env", async () => {
  const { root, dir } = checkoutFixture();
  const prior = Object.entries(process.env).filter(
    ([key]) => key.toUpperCase() === CHECK_METRICS_FILE_ENV,
  );
  try {
    for (const [key] of prior) delete process.env[key];
    // Mixed-case first so Windows keeps the mixed-case key name; POSIX carries both keys.
    process.env.Check_Changed_Metrics_File = "/outer/mixed.json";
    process.env[CHECK_METRICS_FILE_ENV] = "/outer/upper.json";

    const installLog = path.join(root, "install-env.log");
    const checkLog = path.join(root, "check-env.log");
    const helper = path.join(root, "emit-metrics.cjs");
    fs.writeFileSync(
      helper,
      [
        'const fs = require("node:fs");',
        `const matching = Object.keys(process.env).filter((k) => k.toUpperCase() === ${JSON.stringify(CHECK_METRICS_FILE_ENV)});`,
        `if (process.argv[2] === "install") { fs.appendFileSync(${JSON.stringify(installLog)}, JSON.stringify(matching) + "\\n"); process.exit(0); }`,
        `const metricsPath = process.env[${JSON.stringify(CHECK_METRICS_FILE_ENV)}] ?? "";`,
        `fs.appendFileSync(${JSON.stringify(checkLog)}, JSON.stringify({ matching, metricsPath }) + "\\n");`,
        'if (metricsPath && process.argv[3] !== "NONE") {',
        '  fs.writeFileSync(metricsPath, Buffer.from(process.argv[3], "base64").toString("utf8"));',
        '  fs.writeFileSync(metricsPath + ".999.tmp", "partial");',
        "}",
        "process.exit(Number(process.argv[4] ?? 0));",
      ].join("\n"),
    );
    const installCommand = `"${process.execPath}" "${helper}" install`;
    const runCase = (payload, exitCode, recorders) => {
      const encoded = payload === "NONE" ? "NONE" : Buffer.from(payload, "utf8").toString("base64");
      return runCheck(dir, null, "HEAD", undefined, undefined, {
        installCommand,
        checkCommand: `"${process.execPath}" "${helper}" check ${encoded} ${exitCode}`,
        stdio: "pipe",
        ...recorders,
      });
    };

    const seen = [];
    const collect = {
      recordSlotWait: (ms, underTurnMs) =>
        seen.push({ slotWaitMs: ms, ...(underTurnMs === undefined ? {} : { underTurnMs }) }),
      recordFailedSteps: (steps) => seen.push({ failedSteps: steps }),
    };
    assert.equal(await runCase(JSON.stringify({ schema: 1, slotWaitMs: 1250 }), 0, collect), true);
    assert.equal(await runCase(JSON.stringify({ schema: 1, slotWaitMs: 750 }), 1, collect), false);
    for (const payload of ["not-json", "NONE", JSON.stringify({ schema: 1, slotWaitMs: 0 })]) {
      assert.equal(await runCase(payload, 0, collect), true);
    }
    for (const turnSlotWaitMs of [0, 400, -1, "400"]) {
      const payload = JSON.stringify({ schema: 1, slotWaitMs: 900, turnSlotWaitMs });
      assert.equal(await runCase(payload, 0, collect), true);
    }
    // A wait of zero is measured too, so the slot-wait percentiles cover every check, not only those that waited.
    assert.deepEqual(seen, [
      { slotWaitMs: 1250 },
      { slotWaitMs: 750 },
      { slotWaitMs: 0 },
      // The part waited under the turn is measured only for a check that held it.
      { slotWaitMs: 900, underTurnMs: 0 },
      { slotWaitMs: 900, underTurnMs: 400 },
      { slotWaitMs: 900 },
      { slotWaitMs: 900 },
    ]);
    // Throwing callback must never mask the check result; omitted callbacks create no temp metrics file.
    const boom = () => {
      throw new Error("boom");
    };
    assert.equal(
      await runCase(JSON.stringify({ schema: 1, slotWaitMs: 300 }), 0, { recordSlotWait: boom }),
      true,
    );
    assert.equal(await runCase("NONE", 0, undefined), true);

    const readLines = (file) =>
      fs
        .readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    const installRecords = readLines(installLog);
    assert.equal(installRecords.length, 11);
    assert.ok(installRecords.every((keys) => keys.length === 0));

    const checkRecords = readLines(checkLog);
    assert.equal(checkRecords.length, 11);
    const tmpBase = fs.realpathSync(os.tmpdir());
    for (const { matching, metricsPath } of checkRecords.slice(0, 10)) {
      assert.deepEqual(matching, [CHECK_METRICS_FILE_ENV]);
      assert.equal(path.basename(metricsPath), "metrics.json");
      const metricsDir = path.dirname(metricsPath);
      assert.ok(path.basename(metricsDir).startsWith("t3-check-metrics-"));
      assert.equal(fs.realpathSync(path.dirname(metricsDir)), tmpBase);
      assert.equal(fs.existsSync(metricsDir), false, `expected ${metricsDir} to be removed`);
    }
    assert.deepEqual(checkRecords[10], { matching: [], metricsPath: "" });

    // Failed steps reach the landing record beside a zero slot wait; only named FAIL and TIMEOUT steps pass.
    const failedSteps = [
      { name: "lint", outcome: "FAIL" },
      { name: "test (3 files)", outcome: "STOPPED" },
      { name: "", outcome: "FAIL" },
      "typecheck",
      { name: "x".repeat(201), outcome: "FAIL" },
      { name: "typecheck @t3tools/web", outcome: "TIMEOUT", extra: "dropped" },
    ];
    seen.length = 0;
    const failedPayload = JSON.stringify({ schema: 1, slotWaitMs: 0, failedSteps });
    assert.equal(await runCase(failedPayload, 1, collect), false);
    const kept = [failedSteps[0], { name: "typecheck @t3tools/web", outcome: "TIMEOUT" }];
    assert.deepEqual(seen, [{ slotWaitMs: 0 }, { failedSteps: kept }]);
  } finally {
    for (const key of Object.keys(process.env)) {
      if (key.toUpperCase() === CHECK_METRICS_FILE_ENV) delete process.env[key];
    }
    for (const [key, value] of prior) {
      if (value !== undefined) process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("runCheck sets CHECK_CHANGED_FAIL_FAST=1 for pre-wait and under-turn checks, keeps T3_LANDING_TURN under-turn only, drops an inherited Windows part, and forwards checkMode", async () => {
  const { root, dir } = checkoutFixture();
  try {
    const envLog = path.join(root, "check-env.log");
    const helper = path.join(root, "capture-env.cjs");
    fs.writeFileSync(
      helper,
      [
        'const fs = require("node:fs");',
        `const metricsPath = process.env[${JSON.stringify(CHECK_METRICS_FILE_ENV)}];`,
        `fs.appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({ failFast: process.env.CHECK_CHANGED_FAIL_FAST ?? null, turn: process.env.T3_LANDING_TURN ?? null, failFastKeys: Object.keys(process.env).filter((k) => k.toUpperCase() === "CHECK_CHANGED_FAIL_FAST"), windowsPart: Object.keys(process.env).filter((k) => /^T3_WINDOWS_CHECK_/i.test(k)) }) + "\\n");`,
        'if (metricsPath) fs.writeFileSync(metricsPath, JSON.stringify({ schema: 1, slotWaitMs: 0, failedSteps: [], checkMode: "fail-fast" }));',
      ].join("\n"),
    );
    const modes = [];
    const run = (turn) =>
      runCheck(dir, turn, "HEAD", undefined, undefined, {
        installCommand: `"${process.execPath}" -e "process.exit(0)"`,
        checkCommand: `"${process.execPath}" "${helper}"`,
        stdio: "pipe",
        env: {
          ...process.env,
          Check_Changed_Fail_Fast: "0",
          // With either one the check would run part of the change, and its pass would count for all of it.
          T3_Windows_Check_Part: "tests",
          T3_WINDOWS_CHECK_TESTS: "scripts/check-changed.test.ts",
        },
        recordCheckMode: (mode) => modes.push(mode),
      });

    assert.equal(await run(null), true);
    assert.equal(await run("turn-1"), true);

    const seen = fs
      .readFileSync(envLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(seen, [
      { failFast: "1", turn: null, failFastKeys: ["CHECK_CHANGED_FAIL_FAST"], windowsPart: [] },
      { failFast: "1", turn: "turn-1", failFastKeys: ["CHECK_CHANGED_FAIL_FAST"], windowsPart: [] },
    ]);
    assert.deepEqual(modes, ["fail-fast", "fail-fast"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("runCheck restores command priority after a failed turn and records unsupported hosts unweighted", async () => {
  const events = [];
  const options = {
    command: `"${process.execPath}" -e "process.exit(1)"`,
    stdio: "pipe",
    env: { ...process.env, T3_LANDING_CPU_WEIGHTS: "on" },
    policy: { linuxServer: true, settings: { slots: 4, max_workers: 9, nice: 0 } },
    scopeFor: (kind) => {
      events.push(kind);
      return { restore: () => events.push("restored") };
    },
    recordCheckLoad: (kind, load) => events.push([kind, load.scoped]),
  };
  for (const platform of ["linux", "darwin"]) {
    assert.equal(
      await runCheck(os.tmpdir(), "lease", "base", 60, undefined, { ...options, platform }),
      false,
    );
  }
  assert.deepEqual(events, ["turn", "restored", ["turn", true], ["turn", false]]);
});

test("an existing command scope is promoted while speculation is running and its initial weight is restored", async () => {
  const calls = [];
  const loads = [];
  let promote;
  const unit = "t3code-command-a90f32b6.scope";
  const passed = await runCheck(os.tmpdir(), null, "base", 60, undefined, {
    command: `"${process.execPath}" -e "process.exit(process.env.GOMAXPROCS === '9' ? 0 : 1)"`,
    env: { ...process.env, T3_LANDING_CPU_WEIGHTS: "on", GOMAXPROCS: "9" },
    policy: { linuxServer: true, settings: { slots: 4, max_workers: 9, nice: 0 } },
    platform: "linux",
    checkClass: "speculative",
    scopeFor: (kind) =>
      checkScope(kind, {
        read: (file) =>
          file === "/proc/self/cgroup" ? "0::/app.slice/app-t3code.slice/" + unit : "20",
        run: (command, args) => {
          calls.push([command, ...args]);
          return true;
        },
      }),
    onPromotion: (callback) => {
      promote = callback;
    },
    onSpawn: () => promote(),
    recordCheckLoad: (kind, load) => loads.push([kind, load.arm, load.scoped]),
  });
  assert.equal(passed, true);
  assert.deepEqual(
    calls,
    [300, 1000, 20].map((weight) => [
      "/usr/bin/systemctl",
      "--user",
      "--runtime",
      "set-property",
      unit,
      "CPUWeight=" + weight,
    ]),
  );
  assert.deepEqual(loads, [
    ["speculative", "on", true],
    ["turn", "on", true],
  ]);
});

for (const weights of ["on", "off"]) {
  test(`a running check and its retry learn that the turn came, with CPU weights ${weights}`, async () => {
    const { root, dir, second } = checkoutFixture();
    let promote;
    const signals = await signalServer(root, (_name, answer) => {
      promote();
      answer();
    });
    try {
      const log = path.join(root, "checks.log");
      const helper = path.join(root, "check.cjs");
      fs.writeFileSync(
        helper,
        [
          'const fs = require("node:fs");',
          "const file = process.env.CHECK_CHANGED_PROMOTION_FILE;",
          "const atStart = fs.existsSync(file);",
          `if (!atStart) require("node:child_process").execSync(${JSON.stringify(signals.command("checking"))});`,
          `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ file, atStart, afterTurn: fs.existsSync(file) }) + "\\n");`,
          // The first run fails, so the unchanged install it skipped runs and the check runs again.
          "process.exit(atStart ? 0 : 1);",
        ].join("\n"),
      );
      const options = { installCommand: `"${process.execPath}" -e "0"`, stdio: "pipe" };
      const checkIn = (extra) =>
        withPrivateCheckout({ cwd: dir, commit: second, warmLimit: 1 }, (directory, context) =>
          runCheck(directory, null, second, undefined, undefined, {
            ...context,
            ...options,
            ...extra,
          }),
        );
      assert.equal(await checkIn({ checkCommand: `"${process.execPath}" -e "0"` }), true);

      const passed = await checkIn({
        checkCommand: `"${process.execPath}" "${helper}"`,
        checkClass: "speculative",
        env: { ...process.env, T3_LANDING_CPU_WEIGHTS: weights },
        policy: { linuxServer: true, settings: { slots: 4, max_workers: 9, nice: 0 } },
        platform: "linux",
        scopeFor: () => ({ promote: () => true }),
        recordCheckLoad: () => {},
        onPromotion: (callback) => {
          promote = callback;
        },
      });

      assert.equal(passed, true);
      const runs = fs
        .readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        runs.map(({ atStart, afterTurn }) => [atStart, afterTurn]),
        [
          [false, true],
          [true, true],
        ],
      );
      assert.equal(runs[0].file, runs[1].file);
      assert.equal(fs.existsSync(path.dirname(runs[0].file)), false);
    } finally {
      await signals.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test("a check no turn can reach gets no promotion file, not even its caller's", async () => {
  const run = (extra) =>
    runCheck(os.tmpdir(), "lease", "base", 60, undefined, {
      command: `"${process.execPath}" -e "process.exit(Object.keys(process.env).some((key) => key.toUpperCase() === 'CHECK_CHANGED_PROMOTION_FILE') ? 1 : 0)"`,
      stdio: "pipe",
      env: { ...process.env, Check_Changed_Promotion_File: "/outer/turn" },
      ...extra,
    });
  assert.equal(await run(), true);
  assert.equal(await run({ onPromotion: () => {} }), false);
});

test("a promotion file that cannot be written costs the check only its slot priority", async (t) => {
  let promote;
  const loads = [];
  t.mock.method(process.stderr, "write", () => true);
  const passed = await runCheck(os.tmpdir(), null, "base", 60, undefined, {
    command: `"${process.execPath}" -e "0"`,
    stdio: "pipe",
    checkClass: "speculative",
    onPromotion: (callback) => {
      promote = callback;
    },
    onSpawn: () => {
      const failing = t.mock.method(fs, "writeFileSync", () => {
        throw new Error("no space left on device");
      });
      promote();
      failing.mock.restore();
    },
    recordCheckLoad: (kind) => loads.push(kind),
  });
  assert.equal(passed, true);
  assert.deepEqual(loads, ["speculative", "turn"]);
  assert.match(
    process.stderr.write.mock.calls.map((call) => String(call.arguments[0])).join(""),
    /landing: could not .*slot priority.*: no space left on device/,
  );
});

test("transient checks promote the active unit and keep turn priority for retries", () => {
  const calls = [];
  const scope = checkScope("speculative", {
    read: () => "0::/user.slice/session-3.scope",
    run: (command, args) => {
      calls.push([command, ...args]);
      return true;
    },
  });
  const first = scope.prefix();
  assert.ok(first.includes("CPUWeight=300"));
  assert.equal(scope.promote(), true);
  assert.deepEqual(calls.at(-1), [
    "/usr/bin/systemctl",
    "--user",
    "--runtime",
    "set-property",
    first.at(-1).slice("--unit=".length),
    "CPUWeight=1000",
  ]);
  const retry = scope.prefix();
  assert.ok(retry.includes("CPUWeight=1000"));
  assert.notEqual(first.at(-1), retry.at(-1));
  assert.equal(
    checkScope("turn", {
      read: () => "0::/app.slice/app-t3code.slice/t3code-codex-abc.scope",
      run: () => assert.fail(),
    }),
    null,
  );
});
