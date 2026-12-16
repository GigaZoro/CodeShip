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

test("job minutes are completed minutes since the runner started the job", () => {
  assert.equal(typeof jobMinute, "function", "Windows needs a job-relative clock");
  assert.equal(jobMinute(started, started - 1), 0);
  assert.equal(jobMinute(started, started + 8 * MINUTE - 1), 7);
  assert.equal(jobMinute(started, started + 8 * MINUTE), 8);
});

test("the sampler prints minutes three through ten when there are no outliers", () => {
  assert.equal(typeof selectStallSamples, "function", "Windows needs a bounded sample window");
  const samples = Array.from({ length: 13 }, (_, minute) => ({
    at: started + minute * MINUTE,
    wallGapMs: MINUTE,
  }));
  assert.deepEqual(selectStallSamples(samples, [], started), samples.slice(3, 11));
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
