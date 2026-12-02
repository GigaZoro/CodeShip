import { assert, describe, it } from "@effect/vitest";

import {
  classifySlowPassingTest,
  unstartedWindowsFile,
  effectiveTestTimeoutMs,
  formatSlowTestMarker,
  SLOW_TEST_MARKER,
  SLOW_TEST_TIMEOUT_RATIO,
} from "./run-cached-test-group.ts";

describe("run-cached-test-group slow passing test reporting", () => {
  it("resolves effective test timeout from per-test override or project default", () => {
    assert.strictEqual(effectiveTestTimeoutMs(4_000, 10_000), 4_000);
    assert.strictEqual(effectiveTestTimeoutMs(undefined, 10_000), 10_000);
    assert.strictEqual(effectiveTestTimeoutMs(0, 10_000), undefined);
    assert.strictEqual(effectiveTestTimeoutMs(undefined, 0), undefined);
    assert.strictEqual(effectiveTestTimeoutMs(-1, 10_000), undefined);
    assert.strictEqual(effectiveTestTimeoutMs(Number.POSITIVE_INFINITY, 10_000), undefined);
    assert.strictEqual(effectiveTestTimeoutMs(undefined, undefined), undefined);
  });

  it("reports only passing tests whose duration strictly exceeds 25% of their effective timeout", () => {
    assert.strictEqual(SLOW_TEST_TIMEOUT_RATIO, 0.25);

    // Strictly above 25% passes -> reported.
    assert.deepStrictEqual(
      classifySlowPassingTest({
        file: "apps/server/src/example.test.ts",
        name: "suite > slow case",
        state: "passed",
        durationMs: 2_501,
        timeoutMs: effectiveTestTimeoutMs(undefined, 10_000),
      }),
      {
        file: "apps/server/src/example.test.ts",
        name: "suite > slow case",
        durationMs: 2_501,
        timeoutMs: 10_000,
      },
    );

    // Per-test timeout overrides project timeout.
    assert.deepStrictEqual(
      classifySlowPassingTest({
        file: "apps/web/src/example.test.ts",
        name: "custom timeout",
        state: "passed",
        durationMs: 1_001,
        timeoutMs: effectiveTestTimeoutMs(4_000, 30_000),
      }),
      {
        file: "apps/web/src/example.test.ts",
        name: "custom timeout",
        durationMs: 1_001,
        timeoutMs: 4_000,
      },
    );

    // At or below 25% -> omitted.
    assert.isUndefined(
      classifySlowPassingTest({
        file: "apps/server/src/example.test.ts",
        name: "exact boundary",
        state: "passed",
        durationMs: 2_500,
        timeoutMs: effectiveTestTimeoutMs(undefined, 10_000),
      }),
    );
    assert.isUndefined(
      classifySlowPassingTest({
        file: "apps/server/src/example.test.ts",
        name: "fast case",
        state: "passed",
        durationMs: 100,
        timeoutMs: effectiveTestTimeoutMs(undefined, 10_000),
      }),
    );

    // Non-passing states -> omitted even when slow.
    for (const state of ["failed", "skipped", "pending"] as const) {
      assert.isUndefined(
        classifySlowPassingTest({
          file: "apps/server/src/example.test.ts",
          name: `${state} case`,
          state,
          durationMs: 9_000,
          timeoutMs: effectiveTestTimeoutMs(undefined, 10_000),
        }),
      );
    }

    // Missing duration or disabled timeout -> omitted.
    assert.isUndefined(
      classifySlowPassingTest({
        file: "apps/server/src/example.test.ts",
        name: "no duration",
        state: "passed",
        durationMs: undefined,
        timeoutMs: effectiveTestTimeoutMs(undefined, 10_000),
      }),
    );
    assert.isUndefined(
      classifySlowPassingTest({
        file: "apps/server/src/example.test.ts",
        name: "disabled timeout",
        state: "passed",
        durationMs: 50_000,
        timeoutMs: effectiveTestTimeoutMs(0, 10_000),
      }),
    );
  });

  it("formats markers using the check:changed wire prefix", () => {
    assert.strictEqual(SLOW_TEST_MARKER, "__T3_SLOW_TEST__=");
    const entry = {
      file: "scripts/example.test.ts",
      name: "handles heavy setup",
      durationMs: 4_200,
      timeoutMs: 10_000,
    };
    const markerLine = formatSlowTestMarker(entry);
    assert.strictEqual(markerLine, `__T3_SLOW_TEST__=${JSON.stringify(entry)}`);
  });
});

it("retries only the single uncollected spec whose Windows pool timed out starting", () => {
  const file = String.raw`C:\work\src\one.test.ts`;
  const spec = { taskId: "one", moduleId: "C:/work/src/one.test.ts" };
  const error = { message: "[vitest-pool]: Timeout starting forks runner." };
  assert.equal(unstartedWindowsFile([file], [spec], new Set(), [error]), file);
  assert.isUndefined(unstartedWindowsFile([file], [spec], new Set(["one"]), [error]));
  assert.isUndefined(unstartedWindowsFile([file], [spec, spec], new Set(), [error]));
  assert.isUndefined(unstartedWindowsFile([file], [spec], new Set(), [error, error]));
  assert.isUndefined(
    unstartedWindowsFile([file], [spec], new Set(), [{ message: "failed assertion" }]),
  );
});
