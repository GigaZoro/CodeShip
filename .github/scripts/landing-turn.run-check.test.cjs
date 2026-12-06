const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  CHECK_METRICS_FILE_ENV,
  testing: { runCheck, withPrivateCheckout },
} = require("./landing-turn.cjs");
const { checkoutFixture } = require("./landing-turn.repo.testkit.cjs");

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
      recordSlotWait: (ms) => seen.push({ slotWaitMs: ms }),
      recordFailedSteps: (steps) => seen.push({ failedSteps: steps }),
    };
    assert.equal(await runCase(JSON.stringify({ schema: 1, slotWaitMs: 1250 }), 0, collect), true);
    assert.equal(await runCase(JSON.stringify({ schema: 1, slotWaitMs: 750 }), 1, collect), false);
    for (const bad of ["not-json", "NONE", JSON.stringify({ schema: 1, slotWaitMs: 0 })]) {
      assert.equal(await runCase(bad, 0, collect), true);
    }
    assert.deepEqual(seen, [{ slotWaitMs: 1250 }, { slotWaitMs: 750 }]);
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
    assert.equal(installRecords.length, 7);
    assert.ok(installRecords.every((keys) => keys.length === 0));

    const checkRecords = readLines(checkLog);
    assert.equal(checkRecords.length, 7);
    const tmpBase = fs.realpathSync(os.tmpdir());
    for (const { matching, metricsPath } of checkRecords.slice(0, 6)) {
      assert.deepEqual(matching, [CHECK_METRICS_FILE_ENV]);
      assert.equal(path.basename(metricsPath), "metrics.json");
      const metricsDir = path.dirname(metricsPath);
      assert.ok(path.basename(metricsDir).startsWith("t3-check-metrics-"));
      assert.equal(fs.realpathSync(path.dirname(metricsDir)), tmpBase);
      assert.equal(fs.existsSync(metricsDir), false, `expected ${metricsDir} to be removed`);
    }
    assert.deepEqual(checkRecords[6], { matching: [], metricsPath: "" });

    // Failed steps reach the landing record without a slot wait; only named FAIL and TIMEOUT steps pass.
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
    assert.deepEqual(seen, [{ failedSteps: kept }]);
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

test("runCheck reports its class, scope and CPU pressure to the landing record, and runs unscoped off Linux", async () => {
  const { root, dir, second } = checkoutFixture();
  try {
    const loads = [];
    const policy = {
      settings: {
        slots: 1,
        nice: 0,
        max_workers: 1,
        min_available_memory_gib: 6,
        workloads: ["node"],
      },
    };
    const passed = await withPrivateCheckout(
      { cwd: dir, commit: second, warmLimit: 1 },
      (directory, context) =>
        runCheck(directory, "turn", second, 60, undefined, {
          ...context,
          command: `"${process.execPath}" -e "process.exit(0)"`,
          stdio: "pipe",
          policy,
          platform: "darwin",
          recordCheckLoad: (checkClass, load) => loads.push([checkClass, load]),
        }),
    );
    assert.equal(passed, true);
    assert.equal(loads.length, 1);
    assert.equal(loads[0][0], "turn");
    assert.equal(loads[0][1].scoped, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("runCheck takes the scope only on a managed machine whose user manager can start one", async () => {
  const { root, dir, second } = checkoutFixture();
  try {
    const policy = {
      settings: {
        slots: 1,
        nice: 0,
        max_workers: 1,
        min_available_memory_gib: 6,
        workloads: ["node"],
      },
    };
    const scopedFor = async (options) => {
      const loads = [];
      await withPrivateCheckout({ cwd: dir, commit: second, warmLimit: 1 }, (directory, context) =>
        runCheck(directory, null, second, 60, undefined, {
          ...context,
          command: `"${process.execPath}" -e "process.exit(0)"`,
          stdio: "pipe",
          recordCheckLoad: (_class, load) => loads.push(load),
          env: { T3_LANDING_CPU_WEIGHTS: "on" },
          ...options,
        }),
      );
      return loads[0].scoped;
    };
    // A fake systemd-run on PATH would be needed to run the scope; here only the decision is observed, on darwin.
    assert.equal(
      await scopedFor({ policy, platform: "darwin", scopesAvailable: () => true }),
      false,
    );
    assert.equal(await scopedFor({ policy: { settings: null }, platform: "darwin" }), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
