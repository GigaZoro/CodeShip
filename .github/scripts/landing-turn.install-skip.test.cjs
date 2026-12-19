const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const {
  testing: { runCheck, withPrivateCheckout, acquireCheckoutSlot, INSTALL_STAMP },
} = require("./landing-turn.cjs");
const { checkoutFixture } = require("./landing-turn.repo.testkit.cjs");

// An install that logs each run and leaves a node_modules behind, as `vp i` does.
function installFixture(root) {
  const runsLog = path.join(root, "runs.log");
  const script = path.join(root, "step.js");
  fs.writeFileSync(
    script,
    [
      'const fs = require("node:fs");',
      `fs.appendFileSync(${JSON.stringify(runsLog)}, process.argv[2] + "\\n");`,
      'if (process.argv[2] === "install") fs.mkdirSync("node_modules", { recursive: true });',
      'if (process.argv[2] === "install" && fs.existsSync("gone/package.json")) fs.mkdirSync("gone/node_modules", { recursive: true });',
      'if (process.argv[2] === "check") process.exit(fs.existsSync("fail-check") ? 1 : 0);',
    ].join("\n"),
  );
  return {
    runs: () => (fs.existsSync(runsLog) ? fs.readFileSync(runsLog, "utf8").trim().split("\n") : []),
    options: {
      installCommand: `"${process.execPath}" "${script}" install`,
      checkCommand: `"${process.execPath}" "${script}" check`,
      stdio: "pipe",
    },
  };
}

const checkIn = (dir, commit, options, before = () => {}) =>
  withPrivateCheckout({ cwd: dir, commit, warmLimit: 1 }, (directory, context) => {
    before(directory);
    return runCheck(directory, null, commit, undefined, undefined, { ...context, ...options });
  });

test("a reused warm checkout skips an install whose manifests, lockfile and patches are unchanged", async () => {
  const { root, dir, second } = checkoutFixture();
  try {
    const { runs, options } = installFixture(root);
    const installs = [];
    const recordInstall = (outcome) => installs.push(outcome);
    assert.equal(await checkIn(dir, second, { ...options, recordInstall }), true);
    assert.equal(await checkIn(dir, second, { ...options, recordInstall }), true);
    assert.deepEqual(runs(), ["install", "check", "check"]);
    assert.deepEqual(installs, ["ran", "skipped"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a changed manifest, a changed install command, or a missing stamp forces the full install", async () => {
  const { root, dir, first, second } = checkoutFixture();
  try {
    const { runs, options } = installFixture(root);
    const installs = [];
    const recordInstall = (outcome) => installs.push(outcome);
    assert.equal(await checkIn(dir, first, { ...options, recordInstall }), true);
    // `second` drops gone/package.json.
    assert.equal(await checkIn(dir, second, { ...options, recordInstall }), true);
    assert.equal(
      await checkIn(dir, second, {
        ...options,
        installCommand: `${options.installCommand} --other`,
        recordInstall,
      }),
      true,
    );
    assert.equal(
      await checkIn(dir, second, { ...options, recordInstall }, (directory) =>
        fs.rmSync(path.join(directory, INSTALL_STAMP), { force: true }),
      ),
      true,
    );
    assert.deepEqual(installs, ["ran", "ran", "ran", "ran"]);
    assert.deepEqual(runs(), Array.from({ length: 4 }, () => ["install", "check"]).flat());
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a failed install leaves no stamp, so the next run installs again", async () => {
  const { root, dir, second } = checkoutFixture();
  try {
    const { runs, options } = installFixture(root);
    const installs = [];
    const recordInstall = (outcome) => installs.push(outcome);
    assert.equal(await checkIn(dir, second, { ...options, recordInstall }), true);
    const failing = `"${process.execPath}" -e "process.exit(1)"`;
    assert.equal(
      await withPrivateCheckout({ cwd: dir, commit: second, warmLimit: 1 }, (directory, context) =>
        runCheck(directory, null, second, undefined, undefined, {
          ...context,
          ...options,
          rebuild: undefined,
          // A changed command misses the stamp, then fails.
          installCommand: failing,
          recordInstall,
        }),
      ),
      false,
    );
    assert.equal(await checkIn(dir, second, { ...options, recordInstall }), true);
    assert.deepEqual(installs, ["ran", "ran", "ran"]);
    assert.deepEqual(runs(), ["install", "check", "install", "check"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a check that fails after a skipped install runs the full install and the check once more", async () => {
  const { root, dir, second } = checkoutFixture();
  try {
    const { runs, options } = installFixture(root);
    const installs = [];
    const recordInstall = (outcome) => installs.push(outcome);
    assert.equal(await checkIn(dir, second, { ...options, recordInstall }), true);
    const failing = await checkIn(dir, second, { ...options, recordInstall }, (directory) =>
      fs.writeFileSync(path.join(directory, "fail-check"), ""),
    );
    assert.equal(failing, false);
    assert.deepEqual(installs, ["ran", "skipped", "ran"]);
    assert.deepEqual(runs(), ["install", "check", "check", "install", "check"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a check:changed metrics file's test cache counts and publish time reach the landing", async () => {
  const { root, dir } = checkoutFixture();
  try {
    const helper = path.join(root, "emit.cjs");
    fs.writeFileSync(
      helper,
      [
        'const fs = require("node:fs");',
        "const file = process.env.CHECK_CHANGED_METRICS_FILE;",
        "fs.writeFileSync(file, Buffer.from(process.argv[2], 'base64').toString('utf8'));",
      ].join("\n"),
    );
    const run = async (metrics) => {
      const seen = [];
      const encoded = Buffer.from(JSON.stringify(metrics)).toString("base64");
      await runCheck(dir, null, "HEAD", undefined, undefined, {
        installCommand: `"${process.execPath}" -e "process.exit(0)"`,
        checkCommand: `"${process.execPath}" "${helper}" ${encoded}`,
        stdio: "pipe",
        recordTestCache: (counts) => seen.push(counts),
      });
      return seen;
    };
    assert.deepEqual(
      await run({
        schema: 1,
        slotWaitMs: 0,
        failedSteps: [],
        testCache: { hits: 7, misses: 2, publishMs: 340 },
      }),
      [{ hits: 7, misses: 2, publishMs: 340 }],
    );
    for (const testCache of [
      undefined,
      { hits: 7, misses: 2 },
      { hits: -1, misses: 2, publishMs: 0 },
      { hits: 1.5, misses: 0, publishMs: 0 },
      { hits: 1, misses: 0, publishMs: -5 },
      "7/2",
    ]) {
      assert.deepEqual(await run({ schema: 1, slotWaitMs: 0, failedSteps: [], testCache }), []);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an under-turn check takes the warm checkout its pre-wait check used when that one is free", async () => {
  const { root, dir } = checkoutFixture();
  try {
    const held = [];
    try {
      const slot = await acquireCheckoutSlot({
        cwd: dir,
        role: "underTurn",
        warmLimit: 3,
        preferredIndex: 2,
      });
      held.push(slot);
      assert.equal(slot.index, 2);
      // Taken: the next free warm one, then overflow.
      const next = await acquireCheckoutSlot({
        cwd: dir,
        role: "underTurn",
        warmLimit: 3,
        preferredIndex: 2,
      });
      held.push(next);
      assert.equal(next.index, 0);
      // An index outside the pool is ignored.
      const outside = await acquireCheckoutSlot({
        cwd: dir,
        role: "underTurn",
        warmLimit: 3,
        preferredIndex: 7,
      });
      held.push(outside);
      assert.equal(outside.index, 1);
    } finally {
      for (const slot of held) slot.release();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a commit that changes a directory dependency's files forces the full install", async () => {
  const { root, dir, git, second } = checkoutFixture();
  try {
    const { runs, options } = installFixture(root);
    fs.writeFileSync(
      path.join(dir, "pnpm-lock.yaml"),
      "packages:\n  '@x/mod@file:mods/mod':\n    resolution: {directory: mods/mod, type: directory}\n",
    );
    fs.mkdirSync(path.join(dir, "mods/mod/src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "mods/mod/src/index.ts"), "export const a = 1;\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "directory dependency");
    const before = git(dir, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(dir, "mods/mod/src/index.ts"), "export const a = 2;\n");
    git(dir, "commit", "-qam", "edit directory dependency");
    const after = git(dir, "rev-parse", "HEAD");
    assert.notEqual(before, second);
    assert.equal(await checkIn(dir, before, options), true);
    assert.equal(await checkIn(dir, after, options), true);
    assert.deepEqual(runs(), ["install", "check", "install", "check"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a reset that removes a package's node_modules invalidates the install stamp", async () => {
  const { root, dir, first, second } = checkoutFixture();
  try {
    const { runs, options } = installFixture(root);
    assert.equal(await checkIn(dir, first, options), true);
    // `second` drops gone/package.json, so its reset removes gone/node_modules without installing.
    await withPrivateCheckout({ cwd: dir, commit: second, warmLimit: 1 }, async () => true);
    assert.equal(await checkIn(dir, first, options), true);
    assert.deepEqual(runs(), ["install", "check", "install", "check"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a skipped-install check that fails records no failure when the full reinstall's check passes", async () => {
  const { root, dir, second } = checkoutFixture();
  try {
    const script = path.join(root, "flaky.js");
    const marker = path.join(root, "installed-twice");
    const count = path.join(root, "installs");
    fs.writeFileSync(
      script,
      [
        'const fs = require("node:fs");',
        `const count = ${JSON.stringify(count)};`,
        "if (process.argv[2] === 'install') {",
        '  fs.mkdirSync("node_modules", { recursive: true });',
        "  const n = (fs.existsSync(count) ? Number(fs.readFileSync(count, 'utf8')) : 0) + 1;",
        "  fs.writeFileSync(count, String(n));",
        `  if (n >= 2) fs.writeFileSync(${JSON.stringify(marker)}, "");`,
        "  process.exit(0);",
        "}",
        `if (fs.existsSync(${JSON.stringify(marker)})) process.exit(0);`,
        "if (!fs.existsSync(count) || process.env.FAIL_ONCE !== '1') process.exit(0);",
        "fs.writeFileSync(process.env.CHECK_CHANGED_METRICS_FILE, JSON.stringify({ schema: 1, slotWaitMs: 0, failedSteps: [{ name: 'typecheck', outcome: 'FAIL' }] }));",
        "process.exit(1);",
      ].join("\n"),
    );
    const options = {
      installCommand: `"${process.execPath}" "${script}" install`,
      checkCommand: `"${process.execPath}" "${script}" check`,
      stdio: "pipe",
    };
    assert.equal(await checkIn(dir, second, options), true);
    const failedSteps = [];
    const failures = [];
    const installs = [];
    const passed = await checkIn(dir, second, {
      ...options,
      env: { ...process.env, FAIL_ONCE: "1" },
      recordInstall: (outcome) => installs.push(outcome),
      recordFailedSteps: (steps) => failedSteps.push(steps),
      recordCheckFailure: (failure) => failures.push(failure),
    });
    assert.equal(passed, true);
    assert.deepEqual(installs, ["skipped", "ran"]);
    assert.deepEqual({ failedSteps, failures }, { failedSteps: [], failures: [] });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
