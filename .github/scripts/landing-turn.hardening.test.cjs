const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const {
  CHECK_TIMEOUT_ENV,
  PRE_TURN_TEST_STEP_MAX_SECONDS,
  TEST_STEP_MAX_ENV,
  TURN_ENV,
  TURN_MAX_MS,
  resolveTestStepMaxSeconds,
  testing: { runCheck, runFinalize, withoutManagedCheckEnv },
} = require("./landing-turn.cjs");
const { ACTIVE_TOKEN_ENV } = require("./worktree-lock.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");

test("AB#7672: resolveTestStepMaxSeconds scales pre-turn budget to TURN_MAX_MS, honors caller overrides, and caps under-turn checks to lease budget", () => {
  assert.equal(PRE_TURN_TEST_STEP_MAX_SECONDS, Math.floor(TURN_MAX_MS / 1000));
  assert.equal(PRE_TURN_TEST_STEP_MAX_SECONDS, 10_800);

  // Pre-turn (budgetSeconds === undefined)
  assert.equal(resolveTestStepMaxSeconds(undefined, {}), 10_800);
  assert.equal(resolveTestStepMaxSeconds(undefined, { [TEST_STEP_MAX_ENV]: "4200" }), 4200);
  assert.equal(resolveTestStepMaxSeconds(undefined, { [CHECK_TIMEOUT_ENV]: "5400" }), 5400);
  assert.equal(
    resolveTestStepMaxSeconds(undefined, {
      [TEST_STEP_MAX_ENV]: "4200",
      [CHECK_TIMEOUT_ENV]: "5400",
    }),
    4200,
  );
  // Case-insensitive env lookup and invalid value fallback
  assert.equal(resolveTestStepMaxSeconds(undefined, { Check_Changed_Test_Step_Max: "6100" }), 6100);
  assert.equal(resolveTestStepMaxSeconds(undefined, { check_changed_timeout: "7200" }), 7200);
  assert.equal(
    resolveTestStepMaxSeconds(undefined, {
      [TEST_STEP_MAX_ENV]: "0",
      [CHECK_TIMEOUT_ENV]: "4800",
    }),
    4800,
  );
  assert.equal(
    resolveTestStepMaxSeconds(undefined, {
      [TEST_STEP_MAX_ENV]: "-10",
      [CHECK_TIMEOUT_ENV]: "not-a-number",
    }),
    10_800,
  );

  // Under-turn (budgetSeconds defined)
  assert.equal(resolveTestStepMaxSeconds(900.9, {}), 900);
  assert.equal(resolveTestStepMaxSeconds(900, { [TEST_STEP_MAX_ENV]: "300" }), 300);
  assert.equal(resolveTestStepMaxSeconds(900, { [TEST_STEP_MAX_ENV]: "5000" }), 900);
  assert.equal(resolveTestStepMaxSeconds(900, { [CHECK_TIMEOUT_ENV]: "5000" }), 900);
  assert.equal(resolveTestStepMaxSeconds(0, {}), 1);

  // Non-finite or non-numeric budgetSeconds fall back to pre-turn budget
  for (const invalidBudget of [NaN, Infinity, -Infinity, null]) {
    assert.equal(resolveTestStepMaxSeconds(invalidBudget, {}), 10_800);
    assert.equal(resolveTestStepMaxSeconds(invalidBudget, { [TEST_STEP_MAX_ENV]: "4200" }), 4200);
    assert.equal(resolveTestStepMaxSeconds(invalidBudget, { [CHECK_TIMEOUT_ENV]: "5400" }), 5400);
  }
});

test("AB#7672: runCheck and runFinalize pass dynamic CHECK_CHANGED_TEST_STEP_MAX to child processes", async () => {
  const { root, clone } = setup();
  try {
    const dir = clone("budget-env");
    const outFile = path.join(root, "captured-env.json");
    const captureCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
      `require("node:fs").writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ max: process.env.${TEST_STEP_MAX_ENV} ?? null, turn: process.env.${TURN_ENV} ?? null, token: process.env.${ACTIVE_TOKEN_ENV} ?? null }))`,
    )}`;
    const readCaptured = () => JSON.parse(fs.readFileSync(outFile, "utf8"));

    const cleanEnv = { ...process.env };
    for (const key of Object.keys(cleanEnv)) {
      if (
        key.toUpperCase() === TEST_STEP_MAX_ENV ||
        key.toUpperCase() === CHECK_TIMEOUT_ENV ||
        key.toUpperCase() === TURN_ENV ||
        key.toUpperCase() === ACTIVE_TOKEN_ENV
      ) {
        delete cleanEnv[key];
      }
    }

    // 1. Pre-turn default -> 10800, no T3_LANDING_TURN
    assert.equal(
      await runCheck(dir, null, "HEAD", undefined, undefined, {
        command: captureCmd,
        stdio: "ignore",
        env: cleanEnv,
      }),
      true,
    );
    assert.deepEqual(readCaptured(), {
      max: String(PRE_TURN_TEST_STEP_MAX_SECONDS),
      turn: null,
      token: null,
    });

    // 2. Pre-turn with caller CHECK_CHANGED_TIMEOUT
    assert.equal(
      await runCheck(dir, null, "HEAD", undefined, undefined, {
        command: captureCmd,
        stdio: "ignore",
        env: { ...cleanEnv, [CHECK_TIMEOUT_ENV]: "5100" },
      }),
      true,
    );
    assert.deepEqual(readCaptured(), { max: "5100", turn: null, token: null });

    // 3. Pre-turn with explicit caller CHECK_CHANGED_TEST_STEP_MAX overrides CHECK_CHANGED_TIMEOUT
    assert.equal(
      await runCheck(dir, null, "HEAD", undefined, undefined, {
        command: captureCmd,
        stdio: "ignore",
        env: { ...cleanEnv, [CHECK_TIMEOUT_ENV]: "5100", [TEST_STEP_MAX_ENV]: "4300" },
      }),
      true,
    );
    assert.deepEqual(readCaptured(), { max: "4300", turn: null, token: null });

    // 4. Under-turn caps larger caller override at lease budget and propagates turn
    assert.equal(
      await runCheck(dir, "turn-sha", "HEAD", 840, undefined, {
        command: captureCmd,
        stdio: "ignore",
        env: {
          ...cleanEnv,
          [TEST_STEP_MAX_ENV]: "5000",
          [ACTIVE_TOKEN_ENV]: "must-not-leak-check",
        },
      }),
      true,
    );
    assert.deepEqual(readCaptured(), { max: "840", turn: "turn-sha", token: null });

    // 5. Under-turn respects tighter caller override
    assert.equal(
      await runCheck(dir, "turn-sha", "HEAD", 840, undefined, {
        command: captureCmd,
        stdio: "ignore",
        env: { ...cleanEnv, [TEST_STEP_MAX_ENV]: "250" },
      }),
      true,
    );
    assert.deepEqual(readCaptured(), { max: "250", turn: "turn-sha", token: null });

    // 6. runFinalize passes lease-bounded CHECK_CHANGED_TEST_STEP_MAX (or tighter caller override)
    assert.equal(
      await runFinalize(
        dir,
        { turn: "turn-sha", commit: "abc", base: "def", rebased: true, budgetSeconds: 720 },
        {
          command: captureCmd,
          stdio: "ignore",
          env: {
            ...cleanEnv,
            [TEST_STEP_MAX_ENV]: "9999",
            t3_landing_active_token: "must-not-leak-finalize",
          },
        },
      ),
      true,
    );
    assert.deepEqual(readCaptured(), { max: "720", turn: "turn-sha", token: null });
    assert.deepEqual(
      withoutManagedCheckEnv({
        KEEP: "1",
        [ACTIVE_TOKEN_ENV]: "a",
        t3_landing_active_token: "b",
        Check_Changed_Promotion_File: "/tmp/t3-check-promotion-x/turn",
        // AB#9100: a landing run by a check or finalize command must not write the remote run's cleanup record.
        T3_LANDING_REMOTE_WORKER: "1",
        T3_LANDING_REMOTE_RUN_DIR: "/tmp/t3-remote-land-x",
      }),
      { KEEP: "1" },
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
