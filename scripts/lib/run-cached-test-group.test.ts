import { assert, describe, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off - builds the paths Vitest reports on this host.
import * as NodePath from "node:path";

import { shuffle } from "vite-plus/test/plugins/utils-helpers";
import { CHANGED_MODULE_CACHE_ENV } from "./cached-tests.ts";
import { SLOW_TEST_TIMEOUT_RATIO } from "./windows-stall.ts";

import {
  classifySlowPassingTest,
  effectiveTestTimeoutMs,
  formatSlowTestMarker,
  formatTestFilesMarker,
  repeatOrderCommand,
  SLOW_TEST_MARKER,
  takeModuleCache,
  testOrderSeed,
  unstartedTestFiles,
  workerRetryEnv,
} from "./run-cached-test-group.ts";

describe("random test order", () => {
  it("gives a file one order, which is never the order its tests are written in", () => {
    const seeds = Array.from({ length: 50 }, (_, index) => testOrderSeed(`test file ${index}`));
    for (const [index, seed] of seeds.entries()) {
      assert.strictEqual(testOrderSeed(`test file ${index}`), seed);
      for (let length = 2; length <= 40; length += 1) {
        const written = Array.from({ length }, (_, test) => test);
        assert.notDeepEqual(shuffle([...written], seed), written, `${length} tests, seed ${seed}`);
      }
    }
    assert.isAbove(new Set(seeds).size, 40);
  });

  it("names the command that repeats it", () => {
    const order = "--sequence.shuffle.tests --sequence.seed=7";
    assert.strictEqual(
      repeatOrderCommand("", "scripts/a.test.ts", 7, []),
      `node scripts/lib/run-cached-test-group.ts ./scripts/a.test.ts -- ${order}`,
    );
    assert.strictEqual(
      repeatOrderCommand("apps/web", "src/routes/$id.test.ts", 7, [
        "--project",
        "unit",
        "--passWithNoTests",
      ]),
      `cd apps/web && node ../../scripts/lib/run-cached-test-group.ts './src/routes/$id.test.ts' -- --project unit --passWithNoTests ${order}`,
    );
    assert.strictEqual(
      repeatOrderCommand("packages/my app", "-a.test.ts", 7, []),
      `cd 'packages/my app' && node ../../scripts/lib/run-cached-test-group.ts ./-a.test.ts -- ${order}`,
    );
  });
});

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

describe("unstartedTestFiles", () => {
  const spec = (name: string, pool = "forks", project = "unit") => ({
    taskId: `${project} ${name}`,
    // Vitest names a module with forward slashes on Windows too.
    moduleId: NodePath.resolve(`src/${name}`).replaceAll("\\", "/"),
    pool,
    project: { name: project },
  });
  // A path can hold the ", " that joins the paths of the pool's message.
  const comma = spec("four, five.test.ts");
  const files = [
    "./src/one.test.ts",
    "./src/two.test.ts",
    "./src/three.test.ts",
    "./src/four, five.test.ts",
  ];
  const one = spec("one.test.ts");
  const two = spec("two.test.ts");
  const page = (name: string) => spec(name, "browser", "web (chromium)");
  const slowWorker = new Error("[vitest-pool-runner]: Timeout waiting for worker to respond");
  const worker = (moduleIds: string, cause: Error = slowWorker) =>
    new Error(`[vitest-pool]: Failed to start forks worker for test files ${moduleIds}.`, {
      cause,
    });
  const runner = new Error("[vitest-pool]: Timeout starting forks runner.");
  const session = (project: string) =>
    new Error(`Failed to connect to the browser session "0b0c" [${project}] within the timeout.`);
  const none = new Set<string>();

  it("names every file whose start timed out, in a worker or a browser page", () => {
    expectFiles([one], [worker(one.moduleId)], ["./src/one.test.ts"]);
    expectFiles([one], [runner], ["./src/one.test.ts"]);
    expectFiles([two, one], [worker(one.moduleId), worker(two.moduleId)], files.slice(0, 2));
    expectFiles([one, two], [worker(`${one.moduleId}, ${two.moduleId}`)], files.slice(0, 2));
    expectFiles(
      [page("two.test.ts"), page("three.test.ts")],
      [session("web (chromium)")],
      files.slice(1, 3),
    );
    expectFiles([comma], [worker(comma.moduleId)], files.slice(3));
    expectFiles(
      [one, comma],
      [worker(`${comma.moduleId}, ${one.moduleId}`)],
      [files[0]!, files[3]!],
    );
    expectFiles(
      [one, page("two.test.ts")],
      [worker(one.moduleId), session("web (chromium)")],
      files.slice(0, 2),
    );
  });

  it("names no file when the run has any other problem", () => {
    const failed = { message: "expected 1 to be 2" };
    // Nothing went wrong, or something did and every file finished.
    expectFiles([], [], []);
    expectFiles([], [worker(one.moduleId)], []);
    expectFiles([one], [], []);
    expectFiles([one], [failed], []);
    expectFiles([one], [worker(one.moduleId), failed], []);
    expectFiles([one], [worker(one.moduleId, new Error("Cannot start worker"))], []);
    // An error about another file, or a file no error explains.
    expectFiles([one], [worker(two.moduleId)], []);
    expectFiles([one, two], [worker(one.moduleId)], []);
    expectFiles([one], [session("web (chromium)")], []);
    expectFiles([page("one.test.ts")], [session("renders (chromium)")], []);
    expectFiles([page("one.test.ts")], [runner], []);
    // A start failure says which pool it is from.
    expectFiles([spec("one.test.ts", "threads")], [runner], []);
    expectFiles([one, spec("two.test.ts", "threads")], [runner], []);
    expectFiles([spec("one.test.ts", "threads")], [worker(one.moduleId)], []);
    expectFiles([page("one.test.ts")], [worker(one.moduleId)], []);
    // A file whose tests were already collected did start.
    assert.deepStrictEqual(
      unstartedTestFiles(files, [one], new Set([one.taskId]), [worker(one.moduleId)], "failed"),
      [],
    );
    assert.deepStrictEqual(
      unstartedTestFiles(files, [one], none, [worker(one.moduleId)], "interrupted"),
      [],
    );
  });

  function expectFiles(
    missing: Parameters<typeof unstartedTestFiles>[1],
    errors: Parameters<typeof unstartedTestFiles>[3],
    expected: string[],
  ) {
    // Vitest can report "passed" when a worker never registers a module.
    for (const reason of ["passed", "failed"] as const)
      assert.deepStrictEqual(unstartedTestFiles(files, missing, none, errors, reason), expected);
  }
});
