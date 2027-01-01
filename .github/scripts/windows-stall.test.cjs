const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  jobMinute,
  selectStallSamples,
  testDurationOutlier,
} = require("../../scripts/lib/windows-stall.ts");

const MINUTE = 60_000;
const started = Date.UTC(2026, 11, 11, 17);

test("Windows flags cases strictly above a quarter of their timeout without a file weight", () => {
  const result = {
    file: "apps/server/src/vcs/GitVcsDriverCore.renamed.test.ts",
    name: "continues after a stall",
    startTime: started + 7 * MINUTE + 200,
    durationMs: 2_501,
    state: "failed",
  };
  assert.equal(typeof testDurationOutlier, "function", "Windows needs a duration outlier guard");
  assert.equal(testDurationOutlier({ ...result, durationMs: 2_500 }, 10_000, started), null);
  assert.equal(testDurationOutlier(result, undefined, started), null);
  assert.equal(testDurationOutlier({ ...result, state: "skipped" }, 10_000, started), null);
  assert.deepEqual(testDurationOutlier(result, 10_000, started), {
    file: result.file,
    name: result.name,
    failed: true,
    startTime: result.startTime,
    durationMs: result.durationMs,
    timeoutMs: 10_000,
    minute: 7,
  });
  assert.equal(testDurationOutlier({ ...result, state: "passed" }, 10_000, started).failed, false);
});

test("a case without a usable timeout has a one minute fallback across packages", () => {
  const testCase = {
    file: "packages/demo/case.test.ts",
    name: "no deadline",
    state: "passed",
    startTime: started,
    durationMs: MINUTE,
  };
  assert.equal(testDurationOutlier(testCase, undefined, started), null);
  const result = testDurationOutlier({ ...testCase, durationMs: MINUTE + 1 }, undefined, started);
  assert.equal(result?.durationMs, MINUTE + 1);
  assert.equal(result.timeoutMs, null);
  assert.equal(
    testDurationOutlier(
      { ...testCase, state: "skipped", durationMs: MINUTE + 1 },
      undefined,
      started,
    ),
    null,
  );
});

test("job minutes are completed minutes since the runner started the job", () => {
  assert.equal(typeof jobMinute, "function", "Windows needs a job-relative clock");
  assert.equal(jobMinute(started, started - 1), 0);
  assert.equal(jobMinute(started, started + 8 * MINUTE - 1), 7);
  assert.equal(jobMinute(started, started + 8 * MINUTE), 8);
});

test("the sampler retains intervals overlapping minutes three through ten, including a pause spanning the end", () => {
  assert.equal(typeof selectStallSamples, "function", "Windows needs a bounded sample window");
  const samples = Array.from({ length: 13 }, (_, minute) => ({
    at: started + minute * MINUTE,
    wallGapMs: MINUTE,
  }));
  assert.deepEqual(selectStallSamples(samples, [], started), samples.slice(3, 12));
  const across = { at: started + 12 * MINUTE, wallGapMs: 3 * MINUTE };
  assert.deepEqual(selectStallSamples([across], [], started), [across]);
});

test("the default window keeps recorded stalls even when the job starts well after boot", () => {
  // AB#11143, rounded to tenths of a minute. Full-suite jobs have no outlier windows.
  for (const [run, bootToJob, from, to] of [
    [49104071348, 3.7, 7.4, 8.0],
    [50225694987, 3.9, 7.0, 7.8],
    [50299748681, 1.5, 9.4, 9.9],
    [51185379808, 5, 7.5, 9.3],
    [51505722733, 2.4, 3.6, 4.1],
    [53136976528, 16.5, 0, 11],
  ]) {
    const boot = started - bootToJob * MINUTE;
    const stall = [];
    for (let at = started + from * MINUTE; at <= started + to * MINUTE; at += 5000) {
      stall.push({ at, wallGapMs: 5000 });
    }
    const after = { at: started + 11 * MINUTE + 5000, wallGapMs: 5000 };
    assert.deepEqual(selectStallSamples([...stall, after], [], boot, started), stall, String(run));
  }
});

test("overlapping slow tests share a window and keep the sample spanning a pause", () => {
  const at = started + 15 * MINUTE;
  const samples = [
    { at: at - 30_000, wallGapMs: 5_000 },
    { at: at - 5_000, wallGapMs: 5_000 },
    { at: at + 42_000, wallGapMs: 47_000 },
    { at: at + 47_000, wallGapMs: 5_000 },
    { at: at + 80_000, wallGapMs: 5_000 },
  ];
  const outliers = [
    { startTime: at, durationMs: 17_000 },
    { startTime: at + 5_000, durationMs: 17_000 },
  ];
  assert.deepEqual(selectStallSamples(samples, outliers, started), samples.slice(1, 3));
});
