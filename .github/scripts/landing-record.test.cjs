// @test-input ../../scripts/check-changed.ts
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  FAILED_STEPS,
  STATUS_STEPS,
  checkFailureOf,
  checkStepKind,
  startLandingRecord,
} = require("./landing-record.cjs");

const repoRoot = path.resolve(__dirname, "..", "..");

/** Writes one record with `status` after `prepare` ran on it, and returns the line it appended. */
async function written(status, prepare = () => {}) {
  const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), "landing-record-"));
  try {
    let elapsed = 0;
    const record = startLandingRecord({ now: () => 0, clock: () => elapsed });
    await prepare(record, (ms) => (elapsed += ms));
    record.write(() => gitDir, status);
    const text = fs.readFileSync(path.join(gitDir, "t3-landing", "landings.jsonl"), "utf8");
    return JSON.parse(text);
  } finally {
    fs.rmSync(gitDir, { recursive: true, force: true });
  }
}

test("every landing that did not land names the step it failed at, from a fixed set", async () => {
  assert.equal((await written("landed")).schema, 2);
  assert.equal((await written("landed")).failedStep, undefined);
  for (const [status, step] of Object.entries(STATUS_STEPS)) {
    assert.ok(FAILED_STEPS.includes(step), step);
    assert.equal((await written(status)).failedStep, step, status);
  }
  assert.equal((await written("some-new-status")).failedStep, "other");
  assert.equal((await written("toString")).failedStep, "other");
  // A landing host refusing for low disk ends a remote landing, which writes a record.
  assert.equal((await written("low-disk")).failedStep, "guard");
  assert.equal((await written("check-failed")).failedStep, "other");
  const lint = await written("check-failed", (record) =>
    record.note(checkFailureOf([{ name: "lint 2/3", outcome: "FAIL" }], "other")),
  );
  assert.equal(lint.failedStep, "lint");
  assert.match(lint.failedGroupHash, /^[0-9a-f]{12}$/);
  // A step outside the fixed set never reaches the line.
  const forged = await written("check-failed", (record) =>
    record.note({ failedStep: "/home/someone/apps/server", failedGroupHash: "not a hash" }),
  );
  assert.deepEqual([forged.failedStep, forged.failedGroupHash], ["other", undefined]);
  // A landing host's result line is untrusted: only a hash string reaches the line, and nothing else drops it.
  for (const failedGroupHash of [
    ["0123456789ab"],
    123456789012,
    { toString: null, valueOf: null },
  ]) {
    const remote = await written("check-failed", (record) =>
      record.note({ failedStep: "lint", failedGroupHash }),
    );
    assert.deepEqual([remote.failedStep, remote.failedGroupHash], ["lint", undefined]);
  }
  assert.equal(
    (await written("error", (record) => record.note({ errorPhase: ["push"] }))).failedStep,
    "other",
  );
});

/** Runs `run` on the record and ends the landing with the error it throws. */
const failedWith = (run) =>
  written("error", async (record) => {
    const error = await run(record).then(
      () => assert.fail("expected the landing to throw"),
      (thrown) => thrown,
    );
    record.failedWith(error);
  });

test("an error names the innermost timed phase it was thrown in", async () => {
  const failing = await failedWith((record) =>
    record.time("leaseHold", () =>
      record.time("push", () => {
        throw new Error("push broke");
      }),
    ),
  );
  assert.equal(failing.failedStep, "push");
  assert.equal((await written("error")).failedStep, "other");
  const windows = await failedWith((record) =>
    record.time("windowsCheck", () => {
      throw new Error("staging ref cleanup broke");
    }),
  );
  assert.equal(windows.failedStep, "windows-check");
});

test("an error caught earlier does not name the phase of the error that ends the landing", async () => {
  const caughtThenFatal = (fatalPhase) =>
    failedWith(async (record) => {
      await record
        .time("speculativeCheck", () => {
          throw new Error("candidate changed");
        })
        .catch(() => {});
      const fatal = () => {
        throw new Error("push broke");
      };
      return fatalPhase ? record.time(fatalPhase, fatal) : fatal();
    });
  assert.equal((await caughtThenFatal("push")).failedStep, "push");
  assert.equal((await caughtThenFatal(null)).failedStep, "other");
  // A best-effort phase stopped while the fatal error unwinds does not take its place.
  const stoppedWhileUnwinding = await failedWith(async (record) => {
    try {
      await record.time("rebase", () => {
        throw new Error("rebase broke");
      });
    } finally {
      await record
        .time("speculativeCheck", () => {
          throw new Error("speculative check stopped");
        })
        .catch(() => {});
    }
  });
  assert.equal(stoppedWhileUnwinding.failedStep, "rebase");
  // An untimed gate names itself only when no timed phase inside it threw first.
  const gated = (inner) =>
    failedWith(async (record) => {
      try {
        await inner(record);
      } catch (error) {
        record.attribute(error, "localSlotWait");
        throw error;
      }
    });
  const rebaseInSlot = await gated((record) =>
    record.time("rebase", () => {
      throw new Error("rebase broke");
    }),
  );
  assert.equal(rebaseInSlot.failedStep, "rebase");
  const slot = await gated(async () => {
    throw new Error("slot broke");
  });
  assert.equal(slot.failedStep, "slot");
});

test("a gate wait that took no time is measured as zero, while add still ignores it", async () => {
  const record = await written("landed", (landing, advance) => {
    landing.measure("localSlotWait", 0);
    landing.measure("checkSlotWait", 0);
    landing.measure("checkSlotWait", 250);
    landing.measure("checkSlotWait", -1);
    landing.add("rebase", 0);
    advance(10);
  });
  assert.deepEqual(record.phases, { localSlotWait: 0, checkSlotWait: 250 });
});

test("phase reports accumulated phase time and carries it into a relaunched landing record", () => {
  let elapsed = 0;
  const first = startLandingRecord({ now: () => 0, clock: () => elapsed });
  assert.equal(first.phase("syncLeaseWait"), 0);
  first.add("syncLeaseWait", 1500);
  first.add("syncLeaseWait", 500);
  assert.equal(first.phase("syncLeaseWait"), 2000);

  const carried = first.carry();
  const second = startLandingRecord({ now: () => 0, clock: () => elapsed, carried });
  assert.equal(second.phase("syncLeaseWait"), 2000);
  second.add("syncLeaseWait", 750);
  assert.equal(second.phase("syncLeaseWait"), 2750);
});

test("a check run's failure is its first failed step's kind, else a timeout, else the fallback", () => {
  const fail = (name) => ({ name, outcome: "FAIL" });
  const timeout = (name) => ({ name, outcome: "TIMEOUT" });
  assert.equal(
    checkFailureOf([timeout("lint"), fail("suite apps/server")], "other").failedStep,
    "test",
  );
  assert.equal(checkFailureOf([timeout("typecheck @t3tools/web")], "other").failedStep, "timeout");
  assert.deepEqual(checkFailureOf([], "install"), { failedStep: "install" });
  // The hash groups the same failing steps across runs, whatever their order, and never names them.
  const one = checkFailureOf([fail("suite apps/server"), fail("lint")], "other");
  const two = checkFailureOf([fail("lint"), fail("suite apps/server")], "other");
  assert.equal(one.failedGroupHash, two.failedGroupHash);
  assert.notEqual(one.failedGroupHash, checkFailureOf([fail("lint")], "other").failedGroupHash);
  assert.doesNotMatch(JSON.stringify(one), /apps|server|lint/);
});

test("every step check:changed runs maps to a failed-step kind", () => {
  const source = fs.readFileSync(path.join(repoRoot, "scripts", "check-changed.ts"), "utf8");
  const names = [
    ...source.matchAll(/\b(?:isolatedCommand|command)\(\s*[`"]([^`"$]+)/g),
    ...source.matchAll(/\bname:\s*[`"]([^`"$]+)/g),
  ].map((match) => match[1]);
  // The pattern must keep finding the steps, or this test would pass on nothing.
  assert.ok(names.length >= 15, `found only ${names.length} step names`);
  for (const name of names) {
    assert.notEqual(
      checkStepKind(name),
      "other",
      `check:changed step "${name}" has no failedStep kind`,
    );
  }
});

test("every status a landing can end in has a failed step", () => {
  const source = fs.readFileSync(path.join(__dirname, "landing-turn.cjs"), "utf8");
  const statuses = new Set(
    [...source.matchAll(/(?:status: |landingStatus = )"([a-z-]+)"/g)].map((match) => match[1]),
  );
  // Ends that are not a failed landing: a success, a relaunch, and a Windows check's own result.
  const notFailures = new Set(["landed", "rebased", "none", "aborted", "unreadable"]);
  const attributed = new Set(["check-failed", ...Object.keys(STATUS_STEPS)]);
  for (const status of statuses) {
    if (notFailures.has(status)) continue;
    assert.ok(attributed.has(status), `landing status "${status}" has no failed step`);
  }
});

test("a landing counts its installs and the check cache's replayed and run test groups", async () => {
  const line = await written("landed", (record) => {
    record.tally("speculativeChecks", "no-slot");
    record.tally("speculativeChecks", "rebase-failed");
    record.tally("speculativeChecks", "no-slot");
    record.tally("installs", "ran");
    record.tally("installs", "skipped");
    record.tally("installs", "skipped");
    record.tally("testCache", "hits", 7);
    record.tally("testCache", "misses", 2);
    record.tally("testCache", "hits", 3);
    // Untrusted counts never reach the line.
    record.tally("testCache", "hits", -1);
    record.tally("testCache", "misses", 1.5);
    record.tally("installs", "toString");
  });
  assert.equal(line.speculativeChecks["no-slot"], 2);
  assert.equal(line.speculativeChecks["rebase-failed"], 1);
  assert.equal(line.speculativeChecks.ran, 0);
  assert.deepEqual(line.installs, { ran: 1, skipped: 2 });
  assert.deepEqual(line.testCache, { hits: 10, misses: 2 });
  const bare = await written("landed");
  assert.equal(bare.installs, undefined);
  assert.equal(bare.testCache, undefined);
});
