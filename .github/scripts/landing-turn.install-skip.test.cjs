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

test("a check:changed metrics file's test cache counts reach the landing", async () => {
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
      await run({ schema: 1, slotWaitMs: 0, failedSteps: [], testCache: { hits: 7, misses: 2 } }),
      [{ hits: 7, misses: 2 }],
    );
    for (const testCache of [undefined, { hits: -1, misses: 2 }, { hits: 1.5, misses: 0 }, "7/2"]) {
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
