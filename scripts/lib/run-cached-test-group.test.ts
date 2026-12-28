import { assert, describe, it } from "@effect/vitest";
import { CHANGED_MODULE_CACHE_ENV } from "./cached-tests.ts";
import { SLOW_TEST_TIMEOUT_RATIO } from "./windows-stall.ts";

import {
  classifySlowPassingTest,
  unstartedWindowsFile,
  effectiveTestTimeoutMs,
  formatSlowTestMarker,
  formatTestFilesMarker,
  SLOW_TEST_MARKER,
  takeModuleCache,
  workerRetryEnv,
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

it("reports each requested file once: passed in any project, else skipped, else excluded", () => {
  assert.strictEqual(
    formatTestFilesMarker(
      ["a.test.ts", "both.test.ts", "host.test.ts", "excluded.test.ts"],
      [
        { file: "both.test.ts", passed: true },
        { file: "both.test.ts", passed: false },
        { file: "host.test.ts", passed: false },
        { file: "a.test.ts", passed: true },
      ],
    ),
    `__T3_TEST_FILES__=${JSON.stringify({
      "a.test.ts": "passed",
      "both.test.ts": "passed",
      "host.test.ts": "skipped",
      "excluded.test.ts": "excluded",
    })}`,
  );
});

it("gives a worker retry the module cache its group no longer has in the environment", () => {
  const env: NodeJS.ProcessEnv = { KEPT: "yes", [CHANGED_MODULE_CACHE_ENV]: "/run/modules" };
  const moduleCache = takeModuleCache(env);
  assert.deepStrictEqual(env, { KEPT: "yes" });
  assert.deepStrictEqual(workerRetryEnv(env, moduleCache), {
    KEPT: "yes",
    T3_TEST_WORKER_RETRY: "1",
    [CHANGED_MODULE_CACHE_ENV]: "/run/modules",
  });
  assert.deepStrictEqual(workerRetryEnv(env, takeModuleCache(env)), {
    KEPT: "yes",
    T3_TEST_WORKER_RETRY: "1",
  });
});

it("retries only the single uncollected spec whose Windows pool timed out starting", () => {
  const file = String.raw`C:\work\src\one.test.ts`;
  const spec = { taskId: "one", moduleId: "C:/work/src/one.test.ts" };
  const error = { message: "[vitest-pool]: Timeout starting forks runner." };
  assert.equal(unstartedWindowsFile([file], [spec], new Set(), [error], "passed"), file);
  assert.isUndefined(unstartedWindowsFile([file], [spec], new Set(["one"]), [error], "failed"));
  assert.isUndefined(unstartedWindowsFile([file], [spec, spec], new Set(), [error], "failed"));
  assert.isUndefined(unstartedWindowsFile([file], [spec], new Set(), [error, error], "failed"));
  assert.isUndefined(
    unstartedWindowsFile([file], [spec], new Set(), [{ message: "failed assertion" }], "failed"),
  );
});

it("retries a Windows worker handshake timeout only for the matching uncollected file", () => {
  const file = String.raw`D:\a\CodeShip\CodeShip\apps\server\src\orchestration-v2\GuestShare.test.ts`;
  const spec = {
    taskId: "guest",
    moduleId: "D:/a/CodeShip/CodeShip/apps/server/src/orchestration-v2/GuestShare.test.ts",
  };
  const timeout = new Error("[vitest-pool-runner]: Timeout waiting for worker to respond");
  const wrapped = (paths: string, cause: Error) =>
    new Error(`[vitest-pool]: Failed to start forks worker for test files ${paths}.`, { cause });
  const error = wrapped(spec.moduleId, timeout);

  assert.equal(unstartedWindowsFile([file], [spec], new Set(), [error], "passed"), file);
  assert.isUndefined(unstartedWindowsFile([file], [spec], new Set(), [error], "interrupted"));
  assert.isUndefined(unstartedWindowsFile([file], [spec], new Set(["guest"]), [error], "passed"));
  assert.isUndefined(
    unstartedWindowsFile(
      [file],
      [spec],
      new Set(),
      [wrapped("D:/a/other.test.ts", timeout)],
      "passed",
    ),
  );
  assert.isUndefined(
    unstartedWindowsFile(
      [file],
      [spec],
      new Set(),
      [wrapped(spec.moduleId + ", D:/a/other.test.ts", timeout)],
      "passed",
    ),
  );
  assert.isUndefined(
    unstartedWindowsFile(
      [file],
      [spec],
      new Set(),
      [wrapped(spec.moduleId, new Error("Cannot start worker"))],
      "passed",
    ),
  );
});
