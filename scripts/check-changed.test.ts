// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import * as NodeWorkerThreads from "node:worker_threads";
import { beforeEach, expect, onTestFinished, vi } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Option from "effect/Option";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { probeProcess } from "@t3tools/shared/processProbe";
import { attachWindowsJob, type WindowsJob } from "@t3tools/shared/windowsJob";
import { markWindowsJobSpawner } from "@t3tools/shared/windowsJobSpawner";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import { isLinuxHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";

import { testing as landingTurn } from "../.github/scripts/landing-turn.cjs";

import {
  argumentBatches,
  adjacentTests,
  canaryRunOf,
  compilerCoverageArgs,
  changedPaths,
  changedWhileCheckingMessage,
  changesLintRules,
  checkoutState,
  comparisonBase,
  defaultConcurrency,
  dependencyChangeFiles,
  directTests,
  prepare,
  docReaderTests,
  extractCheckedTests,
  extractRetriedTests,
  extractSlowPassingTests,
  FAMILY_RELEASE_INPUTS,
  formatErasedTypeOnlyMessage,
  formatSlowPassingTestsSummary,
  GIT_TIMEOUT,
  gitLines,
  hasPackageTestScript,
  ignoredInputs,
  isMountExecutable,
  hostBudgetPath,
  hostSlotBudget,
  isTestInput,
  keepOnlyCache,
  makeScopedTempDir,
  movesRenderBudget,
  RUN_SCOPED_ENV,
  runSpawner,
  runSteps,
  noticingSleep,
  nodeTestSteps,
  runTestGroups,
  selectTestTempBase,
  shouldCheckTranslations,
  SLOW_TEST_MARKER,
  spawnVp,
  spawnVpIsolated,
  splitTests,
  suiteSteps,
  webScenarioSteps,
  tempDirEnv,
  testStepTimeoutSeconds,
  timeoutSummary,
  translationsStepArgs,
  type Step,
  invalidUncachedTests,
  parseTreeEntries,
  testsReaching,
  uncachedOutcome,
  uncachedTests,
} from "./check-changed.ts";
import { localVitePlusCommand } from "./check-changed-command.ts";
import {
  cachedTestTasks,
  changedTestRequestEnv,
  GROUP_TIME_MARKER,
  hostUncachedTests,
  RETRIED_TEST_MARKER,
  TEST_FILES_MARKER,
  testGroupTask,
} from "./lib/cached-tests.ts";
import {
  type UncachedResult,
  auditFile,
  type CacheAudit,
  FRESH_MS,
  readCacheAudit,
  SILENT_MS,
  writeCacheAudit,
} from "./lib/cache-audit.ts";
import { checkoutCache, recordedGroups } from "./lib/cache-records.ts";
import { CANARY_TEST } from "./lib/compare-cached-passes.ts";
import { PUBLISH_INTERVAL, stageTestCache, testCachePartition } from "./lib/staged-test-cache.ts";
import { ANY_ORDER_FLAG } from "./lib/test-groups.ts";
import { TEST_TIMEOUT_MS } from "./lib/test-workers.ts";
import { commandKey, createViteCacheDb, tracedTempDir } from "./lib/vite-task-cache.testkit.ts";
import { decide, hasManifestTestScript, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import {
  FAILURE_MARKER,
  formatTestFailureMarker,
} from "../.github/scripts/check-test-failures.cjs";
import { GIT_OUTPUT_MAX_BYTES } from "../.github/scripts/git-limits.cjs";
import {
  recordPass,
  standingPasses,
  workingTree,
} from "../.github/scripts/check-changed-receipt.cjs";
import { TURN_MAX_MS } from "../.github/scripts/worktree-lock.cjs";

vi.mock("node:fs/promises", { spy: true });

const GiB = 1024 ** 3;

const cacheDb = (cache: string) => NodePath.join(cache, "v18", "cache.db");
function storePass(cache: string, key: string, value = "pass") {
  const file = cacheDb(cache);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  using database = new NodeSqlite.DatabaseSync(file);
  database.exec("CREATE TABLE IF NOT EXISTS passes (key BLOB PRIMARY KEY, value BLOB)");
  database
    .prepare("INSERT OR REPLACE INTO passes VALUES (?, ?)")
    .run(Buffer.from(key), Buffer.from(value));
}

function storedPasses(cache: string) {
  using database = new NodeSqlite.DatabaseSync(cacheDb(cache), { readOnly: true });
  return database
    .prepare("SELECT CAST(key AS TEXT) AS key FROM passes ORDER BY key")
    .all()
    .map((row) => row.key);
}

function storedValues(cache: string) {
  using database = new NodeSqlite.DatabaseSync(cacheDb(cache), { readOnly: true });
  return database
    .prepare(
      "SELECT CAST(key AS TEXT) || '=' || CAST(value AS TEXT) AS pass FROM passes ORDER BY key",
    )
    .all()
    .map((row) => row.pass);
}

// Another run writing the shared cache: holds the write lock of the database at workerData until
// told how many milliseconds later to commit, in a thread of its own since SQLite's wait blocks the
// test's. Each try of a publish waiting for the lock reads for a moment, and a rollback journal's
// COMMIT fails at once on a reader unless it has a busy timeout.
const SHARED_WRITER = [
  'const { parentPort, workerData } = require("node:worker_threads");',
  'const database = new (require("node:sqlite").DatabaseSync)(workerData);',
  'database.exec("PRAGMA busy_timeout = 10000");',
  'database.exec("BEGIN IMMEDIATE");',
  'parentPort.postMessage({ step: "locked", busyTimeout: database.prepare("PRAGMA busy_timeout").get().timeout });',
  'parentPort.once("message", (delay) => setTimeout(() => { parentPort.postMessage({ step: "committing" }); database.exec("COMMIT"); database.close(); parentPort.postMessage({ step: "committed" }); parentPort.close(); }, delay));',
].join("\n");

interface SharedWriterStep {
  readonly step: "locked" | "committing" | "committed";
  readonly busyTimeout?: number;
}

const holdSharedWriteLock = (database: string) =>
  Effect.gen(function* () {
    const writer = yield* Effect.acquireRelease(
      Effect.sync(
        () => new NodeWorkerThreads.Worker(SHARED_WRITER, { eval: true, workerData: database }),
      ),
      (worker) => Effect.promise(() => worker.terminate()),
    );
    // Listening from the start: a worker that fails or exits before a step fails whoever awaits it,
    // and only its own message, never its exit, shows that it committed.
    const ended = new Promise<Error>((resolve) => {
      writer.once("error", (error) =>
        resolve(error instanceof Error ? error : new Error(`The writer threw ${String(error)}`)),
      );
      writer.once("exit", (code) => resolve(new Error(`The writer exited (${code}) unfinished`)));
    });
    const reached = (step: SharedWriterStep["step"]) => {
      const message = new Promise<SharedWriterStep>((resolve) => {
        writer.on("message", (value: SharedWriterStep) => value.step === step && resolve(value));
      });
      return Effect.promise(() => Promise.race([message, ended])).pipe(
        Effect.filterOrElse(
          (result): result is SharedWriterStep => !(result instanceof Error),
          (error) => Effect.die(error),
        ),
      );
    };
    const locked = reached("locked");
    const committing = reached("committing");
    const committed = reached("committed");
    const { busyTimeout } = yield* locked;
    // Without its wait the writer still passes whenever no read overlaps its COMMIT, as on most runs.
    assert.isAbove(busyTimeout ?? 0, 0, "the writer waits for readers before it commits");
    return {
      commitAfter: (delay: number) =>
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
        writer.postMessage(delay),
      committing: Effect.asVoid(committing),
      committed: Effect.asVoid(committed),
    };
  });

// A fixture's whole check:changed run starts node, git and Vite+ several times over and can take 30 s on a
// loaded machine. The limit that kills a run only catches a hang, so it stays far above that: a Mac that
// stalled for minutes took two runs past 60 s. Since a run blocks the worker, which checks a test's timeout
// only after it returns, the file's timeout covers the most runs a case makes.
const CHECK_RUN_MS = 180_000;
const MAX_CHECK_RUNS = 4;
// oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- Cases run whole check:changed processes to completion one after another, not a hidden wait.
vi.setConfig({ testTimeout: MAX_CHECK_RUNS * CHECK_RUN_MS });
let caseTimeoutMs = 0;
let caseRuns = 0;
beforeEach(({ task }) => {
  caseTimeoutMs = task.timeout ?? 0;
  caseRuns = 0;
});
const spawnCheckRun = (
  command: string,
  args: ReadonlyArray<string>,
  options: NodeChildProcess.SpawnSyncOptionsWithStringEncoding,
) => {
  const result = NodeChildProcess.spawnSync(command, args, { ...options, timeout: CHECK_RUN_MS });
  if (result.error && "code" in result.error && result.error.code === "ETIMEDOUT") {
    throw new Error(
      `A whole check run did not finish within ${CHECK_RUN_MS} ms:\n${result.stdout}${result.stderr}`,
      { cause: result.error },
    );
  }
  if (result.error) throw result.error;
  return result;
};
const countCheckRun = () => {
  caseRuns += 1;
  if (caseRuns * CHECK_RUN_MS > caseTimeoutMs) {
    throw new Error(
      `This case makes ${caseRuns} whole check runs, more than its timeout covers at ${CHECK_RUN_MS} ms each; split it or raise MAX_CHECK_RUNS.`,
    );
  }
};

it("countCheckRun_moreRunsThanTheTimeoutCovers_failsBeforeTheRun", () => {
  for (let run = 0; run < MAX_CHECK_RUNS; run++) countCheckRun();
  expect(countCheckRun).toThrow(`makes ${MAX_CHECK_RUNS + 1} whole check runs`);
});

// oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- Restores the project's limit for the cases here, which make no whole check run.
describe("check:changed", { timeout: TEST_TIMEOUT_MS }, () => {
  it.each([
    ["apps/web/src/components/chat/TimelineWorkGroupRows.tsx", true],
    ["apps/web/src/components/sidebar/SidebarThreadRow.tsx", true],
    ["apps/web/test/appScenarios.renders.tsx", true],
    ["apps/web/test/uiFixtureStates.tsx", true],
    ["apps/web/vite.config.ts", true],
    ["packages/client-runtime/src/state/threads.ts", true],
    ["scripts/render-metrics.ts", true],
    ["packages/contracts/src/orchestration.ts", true],
    ["pnpm-lock.yaml", true],
    ["apps/web/src/components/ChatMarkdown.browser.test.tsx", false],
    ["apps/web/src/uiFixtureStates.browser.test.tsx", false],
    ["scripts/render-metrics.test.ts", false],
    ["apps/server/src/ws.ts", false],
  ])("runs the render budget when %s changes: %s", (file, runs) => {
    expect(movesRenderBudget(file)).toBe(runs);
  });

  it.each([
    ["vite.config.ts", true],
    ["pnpm-lock.yaml", true],
    ["oxlint-plugin-t3code/utils.ts", true],
    ["oxlint-plugin-t3code/rules/require-force-kill-under-deadline.ts", true],
    ["oxlint-plugin-t3code/rules/require-force-kill-under-deadline.test.ts", false],
    ["oxlint-plugin-t3code/test/utils.ts", false],
    ["apps/web/vite.config.ts", false],
    ["evals/shared/codexSubscription.ts", false],
  ])("lints the whole repository when %s changes: %s", (file, whole) => {
    expect(changesLintRules(file)).toBe(whole);
  });

  it("bounds the default concurrency by the scarcer of cores and available memory", () => {
    assert.strictEqual(defaultConcurrency(32, 128 * GiB), 16);
    assert.strictEqual(defaultConcurrency(32, 20 * GiB), 3);
    assert.strictEqual(defaultConcurrency(4, 15 * GiB), 2);
    assert.strictEqual(defaultConcurrency(4, 2 * GiB), 1);
    assert.strictEqual(defaultConcurrency(1, 64 * GiB), 1);
  });

  it("sizes the shared host slot pool from machine policy or total host hardware", () => {
    assert.strictEqual(hostSlotBudget(18, 94 * GiB), 9);
    assert.strictEqual(hostSlotBudget(32, 20 * GiB), 3);
    assert.strictEqual(hostSlotBudget(18, 94 * GiB, 4), 4);
    assert.strictEqual(hostSlotBudget(4, 16 * GiB, 9), 9);
    assert.strictEqual(hostSlotBudget(1, 2 * GiB), 1);
  });

  it("budgets each full suite as a serial slowTest step, one worker for the server", () => {
    const steps = suiteSteps(["apps/web", "apps/server"], 6, () =>
      Effect.succeed({ ok: true, output: "" }),
    );
    assert.deepStrictEqual(
      steps.map(({ name, workers, serial, slowTest }) => [name, workers, serial, slowTest]),
      [
        ["suite apps/web", 6, true, true],
        ["suite apps/server", 1, true, true],
      ],
    );
  });

  it("runs the server tests for the one guide they read and leaves other docs inert", () => {
    const packages = readWorkspace();
    assert.isTrue(
      decide(["docs/user/t3-connect-troubleshooting.md"], packages, false).outputs.test_server,
    );
    assert.deepStrictEqual(docReaderTests(["docs/user/t3-connect-troubleshooting.md"]), [
      "apps/server/src/cloud/ConnectReachability.test.ts",
    ]);
    assert.deepStrictEqual(decide(["docs/user/install.md"], packages, false).affected, []);
    // Every landing adds a release note: affecting the web app would typecheck it each time.
    assert.deepStrictEqual(
      decide(
        ["docs/release-notes.md", "docs/release-notes.d/2026-11-30-change.md"],
        packages,
        false,
      ).affected,
      [],
    );
  });

  it("parses git ls-tree modes and rejects symlinks, gitlinks, missing paths, and non-regular files in uncached lists", () => {
    const { files, regularFiles } = parseTreeEntries([
      "100644 blob 1111111111111111111111111111111111111111\tapps/a.test.ts",
      "100755 blob 2222222222222222222222222222222222222222\tscripts/b.test.ts",
      "120000 blob 3333333333333333333333333333333333333333\tapps/link.test.ts",
      "160000 commit 4444444444444444444444444444444444444444\tapps/sub.test.ts",
      "100644 blob 5555555555555555555555555555555555555555\tapps/dir.test.ts/child.ts",
    ]);
    expect([...files]).toEqual([
      "apps/a.test.ts",
      "scripts/b.test.ts",
      "apps/link.test.ts",
      "apps/sub.test.ts",
      "apps/dir.test.ts/child.ts",
    ]);
    expect([...regularFiles]).toEqual([
      "apps/a.test.ts",
      "scripts/b.test.ts",
      "apps/dir.test.ts/child.ts",
    ]);
    expect(
      invalidUncachedTests(
        [
          "apps/a.test.ts",
          "scripts/b.test.ts",
          "apps/link.test.ts",
          "apps/sub.test.ts",
          "apps/dir.test.ts",
          "apps/missing.test.ts",
        ],
        regularFiles,
        (file) => file !== "scripts/b.test.ts",
      ),
    ).toEqual([
      "scripts/b.test.ts",
      "apps/link.test.ts",
      "apps/sub.test.ts",
      "apps/dir.test.ts",
      "apps/missing.test.ts",
    ]);
  });

  it("runs every test that starts a tracked run of its own without the cache", () => {
    // Vite+'s file tracker cannot start inside a cached group, which already runs under one.
    const listing = NodeChildProcess.execFileSync(
      "git",
      ["grep", "-lF", "tracedTempDir()", "--", "*.test.ts"],
      {
        cwd: NodePath.join(import.meta.dirname, ".."),
        encoding: "utf8",
        maxBuffer: GIT_OUTPUT_MAX_BYTES,
      },
    );
    const tracking = listing.split("\n").filter(Boolean);
    expect(tracking).toContain("scripts/check-changed.test.ts");
    expect(tracking.filter((file) => !uncachedTests.includes(file))).toEqual([]);
  });

  const slotDirectory = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.makeTempDirectoryScoped({ prefix: "check-changed-slots-" });
  }).pipe(Effect.provide(NodeServices.layer));

  it.effect(
    "takes the free slots a step can use, in order, and runs serial steps one at a time",
    () =>
      Effect.gen(function* () {
        const startedAt: Record<string, number> = {};
        const slotsGiven: Record<string, number> = {};
        let active = 0;
        let maxActive = 0;
        let serialActive = 0;
        let maxSerial = 0;
        const step = (
          name: string,
          seconds: number,
          options: { workers?: number; serial?: boolean } = {},
        ): Step<never> => ({
          name,
          ...options,
          run: (slots) =>
            Effect.gen(function* () {
              startedAt[name] = (yield* Clock.currentTimeMillis) / 1000;
              slotsGiven[name] = slots;
              active += slots;
              maxActive = Math.max(maxActive, active);
              if (options.serial) maxSerial = Math.max(maxSerial, ++serialActive);
              yield* Effect.sleep(`${seconds} seconds`);
              active -= slots;
              if (options.serial) serialActive--;
              return { ok: true, output: "" };
            }),
        });
        const fiber = yield* runSteps(
          [
            step("light 1", 1),
            // Wants more than the budget, so it waits for the steps ahead of it and takes every slot.
            step("heavy", 3, { workers: 5 }),
            step("pair", 1, { workers: 2 }),
            step("light 2", 1),
            step("test 1", 1, { serial: true }),
            step("test 2", 1, { serial: true }),
          ],
          { concurrency: 3, timeoutSeconds: 60, slotDirectory: yield* slotDirectory },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass", "pass", "pass", "pass", "pass", "pass"],
        );
        assert.strictEqual(maxActive, 3);
        assert.deepStrictEqual(slotsGiven, {
          "light 1": 1,
          heavy: 3,
          pair: 2,
          "light 2": 1,
          "test 1": 1,
          "test 2": 1,
        });
        // A step waiting for a slot is never overtaken by one later in the list.
        assert.deepStrictEqual(startedAt, {
          "light 1": 0,
          heavy: 1,
          pair: 4,
          "light 2": 4,
          "test 1": 5,
          "test 2": 6,
        });
        assert.strictEqual(maxSerial, 1);
      }),
  );

  type Task = { task_name: string; result: unknown };
  const failed = (task: string, code: number): Task => ({
    task_name: task,
    result: { Spawned: { outcome: { Failed: { exit_code: code } } } },
  });
  const hit = (task: string): Task => ({
    task_name: task,
    result: { CacheHit: { source: "Local" } },
  });
  const passed = (task: string): Task => ({
    task_name: task,
    result: { Spawned: { outcome: { Success: { infra_error: null } } } },
  });
  /** As Vite+ records a task whose command it could not start. */
  const unstarted = (task: string): Task => ({
    task_name: task,
    result: { Spawned: { outcome: { SpawnError: "Too many open files" } } },
  });
  const groupTime = (file: string, ms: number) =>
    `${GROUP_TIME_MARKER}${JSON.stringify({ files: [file], ms })}\n`;
  /** What the groups of one of these files write last, unless something stopped them. */
  const groupEnds = (tasks: ReadonlyArray<Task>, files: ReadonlyArray<string>) =>
    files
      .filter((file) => {
        const task = testGroupTask([file]);
        const ends = [failed(task, 1), hit(task), passed(task)].map((end) => JSON.stringify(end));
        return tasks.some((ran) => ends.includes(JSON.stringify(ran)));
      })
      .map((file) => groupTime(file, 1_000))
      .join("");
  type Keys = [string, string, string, string];
  const report = (attempt: { tasks: ReadonlyArray<Task> }) =>
    `${attempt.tasks.at(-1)!.task_name} failed\n`;
  // Unix reports a group Vite+ killed as 137; Windows can report it as an ordinary failure.
  it.effect.each([
    {
      platform: "linux" as const,
      cache: { hits: 1, misses: 3 },
      attempts: ([first, middle, last, independent]: Keys) => [
        {
          limit: 2,
          completed: [],
          tasks: [hit(first), failed(middle, 1), failed(independent, 137)],
        },
        { limit: 2, completed: [first, middle], tasks: [failed(last, 1)] },
        { limit: 2, completed: [first, middle, last], tasks: [failed(independent, 1)] },
      ],
    },
    {
      platform: "linux" as const,
      landing: true,
      cache: { hits: 1, misses: 2 },
      attempts: ([first, middle, , independent]: Keys) => [
        { limit: 2, completed: [], tasks: [hit(first), failed(middle, 1), failed(independent, 1)] },
      ],
    },
    {
      platform: "win32" as const,
      cache: { hits: 1, misses: 3 },
      attempts: ([first, middle, last, independent]: Keys) => [
        { limit: 2, completed: [], tasks: [hit(first), failed(middle, 1), failed(independent, 1)] },
        { limit: 1, completed: [first], tasks: [failed(middle, 1)] },
        { limit: 1, completed: [first, middle], tasks: [failed(last, 1)] },
        { limit: 1, completed: [first, middle, last], tasks: [failed(independent, 1)] },
      ],
    },
  ])(
    "resumes after a middle server failure and an interrupted independent group on $platform (landing: $landing)",
    ({ platform, landing = false, cache: counts, attempts: plan }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* slotDirectory;
        const cache = NodePath.join(directory, "cache");
        const version = NodePath.join(cache, "v18");
        const requestFile = NodePath.join(directory, "request.json");
        const summaryFile = NodePath.join(version, "last-summary.json");
        yield* fs.makeDirectory(version, { recursive: true });

        const request = {
          files: [
            "apps/server/a.test.ts",
            "apps/server/b.test.ts",
            "apps/server/c.test.ts",
            "packages/client-runtime/d.test.ts",
          ],
          groupSize: 1,
          uncached: [],
        };
        const attempts = plan(
          cachedTestTasks(JSON.stringify(request), undefined, "linux")["test-cache"]!
            .dependsOn! as Keys,
        );
        const printed: string[] = [];
        const reports = attempts.map((attempt) =>
          landing || (platform === "win32" && attempt.limit > 1)
            ? []
            : [
                `FAIL: ${request.files.find((file) => testGroupTask([file]) === attempt.tasks.find((task) => "Spawned" in (task.result as object))!.task_name)}\n`,
              ],
        );
        const expected =
          attempts
            .filter((attempt) => platform !== "win32" || attempt.limit === 1)
            .map(report)
            .join("") +
          (landing
            ? "\ncheck:changed: a test group failed under the landing turn; the remaining groups were not run.\n"
            : "");
        const result = yield* runTestGroups(
          cache,
          requestFile,
          request,
          2,
          platform,
          (limit) =>
            Effect.gen(function* () {
              assert.deepStrictEqual(
                printed,
                reports.slice(0, reports.length - attempts.length).flat(),
              );
              const attempt = attempts.shift()!;
              assert.strictEqual(limit, attempt.limit);
              const requested = JSON.parse(yield* fs.readFileString(requestFile));
              assert.deepStrictEqual(requested.completed, attempt.completed);
              yield* fs.writeFileString(summaryFile, JSON.stringify({ tasks: attempt.tasks }));
              return {
                ok: false,
                output: report(attempt) + groupEnds(attempt.tasks, request.files),
              };
            }).pipe(Effect.orDie),
          { landing },
        ).pipe(
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (line: string) => void printed.push(line + "\n"),
          } as Console.Console),
        );
        expect(printed.pop()).toContain("Slowest test groups run:");
        assert.deepStrictEqual(printed, reports.flat());
        assert.deepStrictEqual(attempts, []);
        const { results, ...reported } = result;
        assert.deepStrictEqual(reported, {
          ok: false,
          output: expected,
          cache: counts,
          // A landing leaves out the group that waited for the failed one.
          accounted: !landing,
          failures: [],
        });
        assert.sameDeepMembers(
          results,
          request.files.map((file, index) => ({
            checks: [file],
            // A landing stops at its first failure, before the group that waited for it.
            outcome: index === 0 ? "passed" : landing && index === 2 ? "unsettled" : "failed",
            failing: [],
            interrupted: [],
          })),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([true, false])(
    "retries a sleep-affected group once and uses the retry's result (%s)",
    (passes) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* slotDirectory;
        const cache = NodePath.join(directory, "cache");
        const version = NodePath.join(cache, "v18");
        const requestFile = NodePath.join(directory, "request.json");
        yield* fs.makeDirectory(version, { recursive: true });
        const cached = "packages/shared/b.test.ts";
        const uncached = "packages/shared/a.test.ts";
        const request = { files: [uncached, cached], groupSize: 1, uncached: [uncached] };
        const first = testGroupTask([cached]);
        const second = testGroupTask([uncached]);
        const log = vi.fn();
        let runs = 0;
        const result = yield* runTestGroups(cache, requestFile, request, 1, "darwin", () =>
          Effect.gen(function* () {
            expect(log).not.toHaveBeenCalled();
            const retry = runs++ > 0;
            const requested = JSON.parse(yield* fs.readFileString(requestFile));
            assert.deepStrictEqual(requested.completed, retry ? [first] : []);
            const ok = retry && passes;
            const tasks = retry
              ? [ok ? passed(second) : failed(second, 1)]
              : [hit(first), failed(second, 1)];
            yield* fs.writeFileString(
              NodePath.join(version, "last-summary.json"),
              JSON.stringify({ tasks }),
            );
            return {
              ok,
              output: retry
                ? "final"
                : `stale\n${TEST_FILES_MARKER}${JSON.stringify({ [cached]: "passed" })}\n`,
              slept: !ok,
            };
          }).pipe(Effect.orDie),
        ).pipe(
          Effect.provideService(Console.Console, { ...globalThis.console, log } as Console.Console),
        );
        assert.deepStrictEqual([runs, result.ok], [2, passes]);
        expect(result.output).not.toContain("stale");
        expect(extractCheckedTests(result.output, request.files).checkedTests.passed).toEqual([
          cached,
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  const runAttempts = (
    files: string[],
    platform: NodeJS.Platform,
    attempts: Array<{ tasks: Task[] | undefined; output: string; ok: boolean; slept?: boolean }>,
    failFast = false,
    beforeRetry: (results: ReadonlyArray<UncachedResult>) => void = () => {},
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* slotDirectory;
      const cache = NodePath.join(directory, "cache");
      const version = NodePath.join(cache, "v18");
      yield* fs.makeDirectory(version, { recursive: true });
      const printed: string[] = [];
      const result = yield* runTestGroups(
        cache,
        NodePath.join(directory, "request.json"),
        { files, groupSize: 1, uncached: [] },
        2,
        platform,
        () =>
          Effect.gen(function* () {
            const attempt = attempts.shift()!;
            yield* fs.writeFileString(
              NodePath.join(version, "last-summary.json"),
              attempt.tasks === undefined
                ? "{ truncated"
                : JSON.stringify({ tasks: attempt.tasks }),
            );
            return attempt;
          }).pipe(Effect.orDie),
        { failFast, beforeRetry },
      ).pipe(
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (line: string) => void printed.push(line),
        } as Console.Console),
      );
      expect(attempts).toEqual([]);
      return { ...result, printed };
    }).pipe(Effect.provide(NodeServices.layer));

  const slowMarker = (file: string, name: string) =>
    `${SLOW_TEST_MARKER}${JSON.stringify({ file, name, durationMs: 400, timeoutMs: 1000 })}\n`;

  it.effect("discards sleeping groups that fail-fast never reaches again", () =>
    Effect.gen(function* () {
      const a = "apps/server/a.test.ts";
      const b = "apps/server/b.test.ts";
      const result = yield* runAttempts(
        [a, b],
        "darwin",
        [
          {
            ok: false,
            slept: true,
            tasks: [failed(testGroupTask([a]), 1), failed(testGroupTask([b]), 1)],
            output:
              groupTime(a, 600_000) +
              groupTime(b, 600_000) +
              slowMarker(b, "during sleep") +
              formatTestFailureMarker({ file: b, name: "during sleep" }),
          },
          {
            ok: false,
            tasks: [failed(testGroupTask([a]), 1)],
            output: groupTime(a, 1000) + formatTestFailureMarker({ file: a, name: "awake" }),
          },
        ],
        true,
      );
      expect(result.output).toContain(formatTestFailureMarker({ file: a, name: "awake" }));
      expect(result.output).not.toContain("during sleep");
      expect(result.cache).toEqual({ hits: 0, misses: 1 });
      expect(result.printed).toEqual([`Slowest test groups run:\n  1.00s  ${a}`]);
      expect(extractSlowPassingTests(result.output).tests).toEqual([]);
    }),
  );

  it.effect.each(["darwin", "win32", "linux"] as const)(
    "keeps only settled group markers in the report and receipt on %s",
    (platform) =>
      Effect.gen(function* () {
        const a = "packages/shared/a.test.ts";
        const b = "packages/shared/b.test.ts";
        const c = "apps/server/c.test.ts";
        const killed = platform === "linux";
        const files = killed ? [a, b, c] : [a, b];
        const settledFailure = formatTestFailureMarker({ file: c, name: "broken" });
        const result = yield* runAttempts(files, platform, [
          {
            ok: false,
            slept: platform === "darwin",
            tasks: [
              hit(testGroupTask([a])),
              failed(testGroupTask([b]), killed ? 137 : 1),
              ...(killed ? [failed(testGroupTask([c]), 1)] : []),
            ],
            output:
              groupTime(b, 600_000) +
              slowMarker(a, "settled") +
              slowMarker(b, "discarded") +
              formatTestFailureMarker({ file: b, name: "discarded" }) +
              `${TEST_FILES_MARKER}${JSON.stringify({ [a]: "passed", [b]: "skipped" })}\n` +
              (killed
                ? settledFailure + groupTime(c, 2000) + slowMarker(c, "before failure")
                : `AssertionError: expected line ${TEST_FILES_MARKER}foo\n`),
          },
          {
            ok: true,
            tasks: [passed(testGroupTask([b]))],
            output: `${TEST_FILES_MARKER}${JSON.stringify({ [b]: "passed" })}\n`,
          },
        ]);
        const slow = extractSlowPassingTests(result.output);
        const receipt = extractCheckedTests(slow.cleanedOutput, files);
        expect(receipt.checkedTests).toEqual({ passed: [a, b], skipped: [] });
        expect(slow.tests.map((test) => test.name).sort()).toEqual(
          killed ? ["before failure", "settled"] : ["settled"],
        );
        expect(result.ok).toBe(platform === "darwin");
        // Windows stays red although the serial attempt passed, so its report has to say what failed.
        if (platform === "win32") {
          expect(receipt.cleanedOutput).toContain(
            formatTestFailureMarker({ file: b, name: "discarded" }),
          );
          expect(receipt.cleanedOutput).toContain("AssertionError: expected line");
          expect(receipt.cleanedOutput).toContain("not confirmed by a retry");
        } else expect(receipt.cleanedOutput).not.toMatch(/discarded|AssertionError|not confirmed/);
        expect(result.cache).toEqual({ hits: 1, misses: killed ? 2 : 1 });
        expect(result.printed).toEqual(
          killed ? [`FAIL: ${c} > broken`, `Slowest test groups run:\n  2.00s  ${c}`] : [],
        );
        if (killed) expect(receipt.cleanedOutput).toContain(settledFailure);
      }),
  );

  // Plays every order in which three attempts over two groups can pass, fail, be killed, crash or sleep.
  it.effect.each(
    (["linux", "win32"] as const).flatMap((platform) =>
      [false, true].map((failFast) => ({ platform, failFast })),
    ),
  )(
    "a red check names its confirmed failures, or else all it saw ($platform, fail-fast: $failFast)",
    ({ platform, failFast }) =>
      Effect.gen(function* () {
        const files = ["packages/shared/a.test.ts", "packages/shared/b.test.ts"];
        const early = ["passed", "named", "nameless", "absent", "killed"].slice(
          0,
          platform === "win32" ? 4 : 5,
        );
        const picks: Array<{ index: number; of: number }> = [];
        let orders = 0;
        do {
          let depth = 0;
          const pick = <T>(choices: readonly T[]) => {
            picks[depth] ??= { index: 0, of: choices.length };
            return choices[picks[depth++]!.index]!;
          };
          const stored = new Map<string, string>();
          const seen: Array<{ file: string; name: string; how: string; final: boolean }> = [];
          const order: string[] = [];
          let slept = false;
          const result = yield* runTestGroups(
            "cache",
            "request",
            { files, groupSize: 1, uncached: [] },
            2,
            platform,
            (limit) =>
              Effect.sync(() => {
                const last = order.length > 1;
                const { completed } = JSON.parse(stored.get("request")!);
                const groups = files
                  .filter((file) => !completed.includes(testGroupTask([file])))
                  .map((file) => ({ file, how: pick(last ? ["passed", "named"] : early) }));
                const ok =
                  groups.every(({ how }) => how === "passed") && (last || pick([true, false]));
                const asleep = !ok && !last && pick([false, true]);
                const discarded = asleep && !slept;
                slept ||= asleep;
                const failures = groups
                  .filter(({ how }) => how !== "passed" && how !== "absent")
                  .map(({ file, how }) => ({
                    file,
                    how,
                    name: `${how} ${order.length}`,
                    final:
                      !discarded &&
                      (failFast || limit === 1 || (platform !== "win32" && how !== "killed")),
                  }));
                seen.push(...failures);
                order.push(
                  `${groups.map(({ how }) => how).join(" + ")}${ok ? "" : asleep ? " (slept)" : " (red)"}`,
                );
                const tasks = groups
                  .filter(({ how }) => how !== "absent")
                  .map(({ file, how }) =>
                    how === "passed"
                      ? hit(testGroupTask([file]))
                      : failed(testGroupTask([file]), how === "killed" ? 137 : 1),
                  );
                stored.set("cache/v18/last-summary.json", JSON.stringify({ tasks }));
                const output = failures.map(
                  ({ file, name, how }) =>
                    `stack of ${file} ${name}\n${how === "nameless" ? "" : formatTestFailureMarker({ file, name })}\n`,
                );
                return { ok, output: output.join(""), slept: asleep };
              }),
            { failFast },
          ).pipe(
            Effect.provideService(Console.Console, {
              ...globalThis.console,
              log: () => {},
            } as Console.Console),
            Effect.provide(
              FileSystem.layerNoop({
                exists: (path) => Effect.succeed(path === "cache" || stored.has(path)),
                readDirectory: () => Effect.succeed(["v18"]),
                readFileString: (path) => Effect.sync(() => stored.get(path)!),
                writeFileString: (path, text) => Effect.sync(() => void stored.set(path, text)),
                remove: (path) => Effect.sync(() => void stored.delete(path)),
              }),
            ),
          );
          orders += 1;
          const story = order.join(", then ");
          const final = seen.filter((failure) => failure.final);
          const reported = result.ok ? [] : final.length ? final : seen;
          for (const { file, name } of reported)
            expect(result.output, story).toContain(`stack of ${file} ${name}`);
          const lines = result.output.split("\n").filter((line) => line.includes(FAILURE_MARKER));
          expect([...new Set(lines)].toSorted(), story).toEqual(
            reported
              .filter(({ how }) => how !== "nameless")
              .map(({ file, name }) => formatTestFailureMarker({ file, name }).trim())
              .toSorted(),
          );
          expect(result.output.match(/not confirmed by a retry: (.*)\.\n/)?.[1], story).toBe(
            result.ok || final.length || !seen.length
              ? undefined
              : [...new Set(seen.map(({ file }) => file))].join(", "),
          );
          // Counts up like an odometer: the last choice moves on, one that ran out resets.
          while (picks.length && picks.at(-1)!.index + 1 === picks.at(-1)!.of) picks.pop();
          if (picks.length) picks.at(-1)!.index += 1;
        } while (picks.length);
        expect(orders).toBeGreaterThan(300);
      }).pipe(Effect.provide(Path.layer)),
  );

  it.effect.each(["empty", "all passed", "other failure"])(
    "keeps unmatched final failure markers when the summary is %s",
    (summary) =>
      Effect.gen(function* () {
        const file = "apps/server/a.test.ts";
        const task = testGroupTask([file]);
        const marker = formatTestFailureMarker({ file: "apps/server/b.test.ts", name: "broken" });
        const result = yield* runAttempts([file], "darwin", [
          {
            ok: false,
            slept: summary === "all passed",
            tasks:
              summary === "empty" ? [] : [summary === "all passed" ? hit(task) : failed(task, 1)],
            output: marker + "stack trace\n",
          },
        ]);
        expect(result.ok).toBe(false);
        expect(result.output).toContain(marker);
        expect(result.output).toContain("stack trace");
      }),
  );

  it.effect("names settled failures once before continuing and keeps details for the end", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* slotDirectory;
      const cache = NodePath.join(directory, "cache");
      const version = NodePath.join(cache, "v18");
      yield* fs.makeDirectory(version, { recursive: true });
      const files = ["apps/server/a.test.ts", "apps/server/b.test.ts"];
      const request = { files, groupSize: 1, uncached: [] };
      const [a, b] = cachedTestTasks(JSON.stringify(request))["test-cache"]!.dependsOn! as Keys;
      const printed: string[] = [];
      const marker = (file: string) => formatTestFailureMarker({ file, name: "broken" });
      const output = marker(files[0]!) + marker(files[0]!) + marker(files[1]!) + "details\n";
      let first = true;
      const result = yield* runTestGroups(
        cache,
        NodePath.join(directory, "request.json"),
        request,
        2,
        "linux",
        () =>
          Effect.gen(function* () {
            if (!first) {
              assert.deepStrictEqual(printed, ["FAIL: apps/server/a.test.ts > broken"]);
              return { ok: true, output: "" };
            }
            first = false;
            yield* fs.writeFileString(
              NodePath.join(version, "last-summary.json"),
              JSON.stringify({ tasks: [failed(a, 1), failed(b, 137)] }),
            );
            return { ok: false, output };
          }).pipe(Effect.orDie),
      ).pipe(
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (line: string) => void printed.push(line),
        } as Console.Console),
      );
      expect(result.output).toContain("details");
      expect(result.output).not.toContain(marker(files[1]!));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fails a test group that failed while the machine stayed awake at once", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* slotDirectory;
      const cache = NodePath.join(directory, "cache");
      yield* fs.makeDirectory(NodePath.join(cache, "v18"), { recursive: true });
      let runs = 0;
      const result = yield* runTestGroups(
        cache,
        NodePath.join(directory, "request.json"),
        { files: ["packages/shared/a.test.ts"], groupSize: 1, uncached: [] },
        1,
        "linux",
        () => Effect.sync(() => (runs++, { ok: false, output: "hung\n", slept: false })),
      );
      assert.strictEqual(runs, 1);
      assert.isFalse(result.ok);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "tells what each group came to, by the files its failures name, or that it never ran to its end",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* slotDirectory;
        const cache = NodePath.join(directory, "cache");
        const version = NodePath.join(cache, "v18");
        yield* fs.makeDirectory(version, { recursive: true });
        const file = (name: string) => `packages/shared/${name}.test.ts`;
        const groups = [
          ["b", "a"],
          ["silent"],
          ["c", "d"],
          ["e"],
          ["stopped"],
          ["killed"],
          ["crashed"],
          ["left"],
        ].map((names) => names.map(file));
        const [passes, silent, ...others] = groups.map(testGroupTask) as [
          string,
          string,
          ...Array<string>,
        ];
        // A signal exits with its own code on Unix, and Windows ends what it kills as an ordinary failure.
        const exits = [1, 1, 143, 1, 134];
        const failures = ["c", "stopped", "killed"].map((name) => ({
          file: file(name),
          name: "suite > breaks",
        }));
        const unended = ["silent", "killed"].map(file);
        const reachedEnd = groups.filter(([first]) => !unended.includes(first!));
        const result = yield* runTestGroups(
          cache,
          NodePath.join(directory, "request.json"),
          { files: groups.flat(), groupSize: 5, uncached: [], groups },
          1,
          "linux",
          () =>
            fs
              .writeFileString(
                NodePath.join(version, "last-summary.json"),
                JSON.stringify({
                  tasks: [
                    hit(passes),
                    passed(silent),
                    ...exits.map((code, index) => failed(others[index]!, code)),
                  ],
                }),
              )
              .pipe(
                Effect.as({
                  ok: false,
                  output: [
                    ...failures.map(formatTestFailureMarker),
                    ...reachedEnd.map(
                      (files) => `${GROUP_TIME_MARKER}${JSON.stringify({ files, ms: 1_000 })}\n`,
                    ),
                  ].join(""),
                }),
                Effect.orDie,
              ),
        ).pipe(
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: () => {},
          } as Console.Console),
        );
        const none = { failing: [], interrupted: [] };
        assert.deepStrictEqual(result.results, [
          { ...none, checks: ["b", "a"].map(file), outcome: "passed" },
          { ...none, checks: [file("silent")], outcome: "unsettled" },
          { ...none, checks: ["c", "d"].map(file), outcome: "failed", failing: [file("c")] },
          { ...none, checks: [file("e")], outcome: "failed" },
          ...["stopped", "killed"].map((name) => ({
            ...none,
            checks: [file(name)],
            outcome: "unsettled" as const,
            interrupted: [file(name)],
          })),
          { ...none, checks: [file("crashed")], outcome: "unsettled" },
          { ...none, checks: [file("left")], outcome: "unsettled" },
        ]);
        assert.deepStrictEqual(result.failures, failures);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each<{
    title: string;
    platform?: NodeJS.Platform;
    slept?: boolean;
    stopped?: number;
    ended?: boolean;
    retried?: "failed";
    name?: string;
  }>([
    { title: "one that was stopped after a failure and then passed" },
    {
      title: "one that Windows ended after a failure and that then passed",
      platform: "win32",
      stopped: 1,
    },
    { title: "one that was stopped after a failure and then failed", retried: "failed" },
    {
      title: "one whose failures have a name too long to list",
      retried: "failed",
      name: "breaks ".repeat(100),
    },
    { title: "one whose failures have no name", retried: "failed", name: "" },
    {
      title: "one that failed as the machine slept and then passed",
      slept: true,
      stopped: 1,
      ended: true,
    },
  ])("tells what a group came to that ran again: $title", (group) =>
    Effect.gen(function* () {
      const { platform = "linux", slept = false, stopped = 137, ended = false } = group;
      const { name = "breaks" } = group;
      const files = ["packages/shared/a.test.ts", "packages/shared/b.test.ts"];
      const [passes, again] = files.map((file) => testGroupTask([file])) as [string, string];
      const file = files[1]!;
      const failure = formatTestFailureMarker({ file, name });
      const completed = { ok: false, output: failure + groupTime(file, 1_000) };
      const { results, printed } = yield* runAttempts(files, platform, [
        {
          ok: false,
          slept,
          tasks: [passed(passes), failed(again, stopped)],
          output: groupTime(files[0]!, 1_000) + failure + (ended ? groupTime(file, 1_000) : ""),
        },
        group.retried === "failed"
          ? { ...completed, tasks: [failed(again, 1)] }
          : { ok: true, tasks: [passed(again)], output: groupTime(file, 1_000) },
      ]);
      assert.deepStrictEqual(
        results.map(({ outcome }) => outcome),
        ["passed", group.retried ?? "passed"],
      );
      assert.deepStrictEqual(results[1], {
        checks: [file],
        outcome: group.retried ?? "passed",
        failing: group.retried === "failed" ? [file] : [],
        // What stopped it left out whatever else it would have found, whichever way it then ends.
        interrupted: ended ? [] : [file],
      });
      const listed = name === "breaks" ? `${file} > ${name}` : file;
      assert.deepStrictEqual(
        printed.filter((line) => line.startsWith("FAIL: ")),
        group.retried === "failed" ? [`FAIL: ${listed}`] : [],
      );
    }),
  );

  it.effect("tells the canary of an attempt that was stopped, whatever its retry came to", () =>
    Effect.gen(function* () {
      const task = testGroupTask([CANARY_TEST]);
      const failure = { file: CANARY_TEST, name: "reads its input" };
      const output = formatTestFailureMarker(failure) + "expected 'fail 0123'\n";
      const ran = yield* runAttempts(
        [CANARY_TEST],
        "linux",
        [
          { ok: false, slept: true, tasks: [failed(task, 137)], output },
          { ok: false, tasks: [failed(task, 1)], output: output + groupTime(CANARY_TEST, 1_000) },
        ],
        true,
      );
      const { output: shown, ...run } = canaryRunOf(ran);
      assert.deepStrictEqual(run, {
        outcome: "failed",
        interrupted: true,
        failed: [failure.name],
      });
      assert.include(shown, "expected 'fail 0123'");
    }),
  );

  it.effect(
    "tells before each retry what every group came to, should the next one not answer",
    () =>
      Effect.gen(function* () {
        const files = ["packages/shared/a.test.ts", "packages/shared/b.test.ts"];
        const [a, b] = files.map((file) => testGroupTask([file])) as [string, string];
        const failure = formatTestFailureMarker({ file: files[0]!, name: "breaks" });
        const told: Array<ReadonlyArray<UncachedResult>> = [];
        const error = yield* runAttempts(
          files,
          "linux",
          [
            {
              ok: false,
              tasks: [failed(a, 1), failed(b, 137)],
              output: failure + groupTime(files[0]!, 1_000),
            },
            // Vite+ was stopped as it wrote what the rest came to.
            { ok: false, tasks: undefined, output: "" },
          ],
          false,
          (results) => void told.push(results),
        ).pipe(Effect.flip);
        assert.include(String(error), "Expected a valid JSON string");
        const none = { failing: [], interrupted: [] };
        assert.deepStrictEqual(told, [
          [
            { ...none, checks: [files[0]!], outcome: "failed", failing: [files[0]!] },
            { ...none, checks: [files[1]!], outcome: "unsettled" },
          ],
        ]);
      }),
  );

  it.effect.each([true, false])(
    "holds no result against or for a test group that could not start (fail-fast: %s)",
    (failFast) =>
      Effect.gen(function* () {
        const files = ["packages/shared/a.test.ts", "packages/shared/b.test.ts"];
        const [ran, never] = files.map((file) => testGroupTask([file])) as [string, string];
        const { ok, results } = yield* runAttempts(
          files,
          "linux",
          [
            {
              ok: false,
              tasks: [passed(ran), unstarted(never)],
              output: groupTime(files[0]!, 1_000),
            },
            // It is tried again as before, then alone, which might start it.
            ...(failFast
              ? []
              : [
                  { ok: false, tasks: [unstarted(never)], output: "" },
                  { ok: false, tasks: [unstarted(never)], output: "" },
                ]),
          ],
          failFast,
        );
        assert.isFalse(ok);
        assert.deepStrictEqual(
          results.map(({ outcome }) => outcome),
          ["passed", "unsettled"],
        );
      }),
  );

  it.effect("names the failing test of a group in fail-fast mode", () =>
    Effect.gen(function* () {
      const file = "packages/shared/a.test.ts";
      const failure = { file, name: "breaks" };
      const { results, failures } = yield* runAttempts(
        [file],
        "linux",
        [
          {
            ok: false,
            tasks: [failed(testGroupTask([file]), 1)],
            output: formatTestFailureMarker(failure) + groupTime(file, 1_000),
          },
        ],
        true,
      );
      assert.deepStrictEqual(results, [
        { checks: [file], outcome: "failed", failing: [file], interrupted: [] },
      ]);
      assert.deepStrictEqual(failures, [failure]);
    }),
  );

  it("takes a task's result only from what Vite+ says it came to", () => {
    const check = "packages/example#typecheck";
    const ends = (task: Partial<Task> = {}) => ({
      tasks: [{ task_name: "typecheck", cwd: "packages/example", result: {}, ...task }],
    });
    const { result: success } = passed("");
    const { result: replayed } = hit("");
    const exit = (code: number) => ends(failed("typecheck", code));
    const cases = [
      ["passed", true, ends({ result: success })],
      ["failed", false, exit(1)],
      // Nothing says that it ran: vp found no such task, or no program for it.
      ["unsettled", true, undefined],
      ["unsettled", false, undefined],
      ["unsettled", true, { tasks: [] }],
      ["unsettled", false, ends(unstarted("typecheck"))],
      ["unsettled", true, ends({ result: replayed })],
      // The shell around it started no program, or a signal ended it.
      ["unsettled", false, exit(126)],
      ["unsettled", false, exit(127)],
      ["unsettled", false, exit(137)],
      ["unsettled", false, exit(3_221_225_477)],
      ["unsettled", false, exit(-1_073_741_819)],
      // The run ended otherwise than its task.
      ["unsettled", false, ends({ result: success })],
      ["unsettled", true, exit(1)],
      // Another package's, and a task of the root by the same name.
      ["unsettled", true, { tasks: [{ task_name: "typecheck", cwd: "", result: success }] }],
    ] as const;
    for (const [index, [outcome, ok, summary]] of cases.entries()) {
      assert.strictEqual(
        uncachedOutcome(check, ok, summary as Parameters<typeof uncachedOutcome>[2]),
        outcome,
        `case ${index}`,
      );
    }
    assert.strictEqual(
      uncachedOutcome("licenses:check", true, {
        tasks: [
          {
            task_name: "licenses:check",
            cwd: "",
            result: { Spawned: { outcome: { Success: {} } } },
          },
        ],
      }),
      "passed",
    );
  });

  it.effect.each([
    {
      name: "whose summary cannot be read",
      spoil: (cache: string) =>
        NodeFS.writeFileSync(NodePath.join(cache, "v18", "last-summary.json"), "{ truncated"),
    },
    {
      name: "whose cache cannot be listed",
      spoil: (cache: string) => {
        NodeFS.rmSync(cache, { recursive: true });
        NodeFS.writeFileSync(cache, "");
      },
    },
  ])("passes the test groups $name, counting none and vouching for none", ({ spoil }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* slotDirectory;
      const cache = NodePath.join(directory, "cache");
      yield* fs.makeDirectory(NodePath.join(cache, "v18"), { recursive: true });
      const result = yield* runTestGroups(
        cache,
        NodePath.join(directory, "request.json"),
        { files: ["packages/shared/a.test.ts"], groupSize: 1, uncached: [] },
        1,
        "linux",
        () => Effect.sync(() => (spoil(cache), { ok: true, output: "passed\n" })),
      );
      assert.deepStrictEqual(result, {
        ok: true,
        output: "passed\n",
        cache: { hits: 0, misses: 0 },
        accounted: false,
        results: [
          {
            checks: ["packages/shared/a.test.ts"],
            outcome: "unsettled",
            failing: [],
            interrupted: [],
          },
        ],
        failures: [],
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "stops remaining test groups at the first real failure when failFast is enabled without a landing turn",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* slotDirectory;
        const cache = NodePath.join(directory, "cache");
        const version = NodePath.join(cache, "v18");
        const requestFile = NodePath.join(directory, "request.json");
        const summaryFile = NodePath.join(version, "last-summary.json");
        yield* fs.makeDirectory(version, { recursive: true });

        const request = {
          files: [
            "apps/server/a.test.ts",
            "apps/server/b.test.ts",
            "apps/server/c.test.ts",
            "packages/client-runtime/d.test.ts",
          ],
          groupSize: 1,
          uncached: [],
        };
        const [first, middle, , independent] = cachedTestTasks(
          JSON.stringify(request),
          undefined,
          "linux",
        )["test-cache"]!.dependsOn! as Keys;
        let attempts = 0;
        const result = yield* runTestGroups(
          cache,
          requestFile,
          request,
          2,
          "linux",
          () =>
            Effect.gen(function* () {
              attempts += 1;
              const tasks = [hit(first), failed(middle, 1), failed(independent, 137)];
              yield* fs.writeFileString(summaryFile, JSON.stringify({ tasks }));
              return {
                ok: false,
                output: `${middle} failed\n${groupEnds(tasks, request.files)}`,
              };
            }).pipe(Effect.orDie),
          { failFast: true },
        );
        assert.strictEqual(attempts, 1);
        const { results, ...reported } = result;
        assert.sameDeepMembers(
          results,
          // The third never started, and a group killed with the run says nothing about its tests.
          (["passed", "failed", "unsettled", "unsettled"] as const).map((outcome, index) => ({
            checks: [request.files[index]!],
            outcome,
            failing: [],
            interrupted: [],
          })),
        );
        assert.deepStrictEqual(reported, {
          ok: false,
          output: `${middle} failed\n\ncheck:changed: a test group failed in fail-fast mode; the remaining groups were not run.\n`,
          cache: { hits: 1, misses: 2 },
          accounted: false,
          failures: [],
        });

        // A sleep-affected group still gets its one retry before failFast stops remaining groups.
        let sleepRuns = 0;
        const retried = yield* runTestGroups(
          cache,
          requestFile,
          {
            files: ["packages/shared/a.test.ts", "packages/shared/b.test.ts"],
            groupSize: 1,
            uncached: [],
          },
          1,
          "darwin",
          () =>
            Effect.sync(() => {
              sleepRuns += 1;
              return { ok: sleepRuns > 1, output: "", slept: sleepRuns === 1 };
            }),
          { failFast: true },
        );
        assert.deepStrictEqual([sleepRuns, retried.ok], [2, true]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { name: "a sleep", elapsedMs: 900_000, awakeElapsed: 1000, slept: true },
    { name: "an awake stall", elapsedMs: 900_000, awakeElapsed: 900_000, slept: false },
    // NTP or the Windows time service can step the wall clock by minutes while the tests run.
    {
      name: "a stepped wall clock",
      elapsedMs: 5000,
      awakeElapsed: 5000,
      wallStep: 600_000,
      slept: false,
    },
  ])("distinguishes $name at test exit", ({ elapsedMs, awakeElapsed, wallStep = 0, slept }) =>
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      let monotonicMs = 0;
      let wall = 0;
      let awake = 0;
      const result = yield* noticingSleep(
        Effect.sync(() => {
          monotonicMs += elapsedMs;
          wall += elapsedMs + wallStep;
          awake += awakeElapsed;
          return { ok: false };
        }),
        () => awake,
      ).pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          currentTimeMillis: Effect.sync(() => wall),
          monotonicTimeNanos: Effect.sync(() => BigInt(monotonicMs) * 1_000_000n),
        }),
      );
      assert.deepStrictEqual(result, { ok: false, slept });
    }),
  );

  it.effect("seeds committed rows and publishes passes after success or interruption", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const shared = NodePath.join(directory, "shared");
      const cache = NodePath.join(directory, "private");
      const interrupted = NodePath.join(directory, "interrupted");
      storePass(shared, "earlier");
      using writer = new NodeSqlite.DatabaseSync(cacheDb(shared));
      writer.exec("PRAGMA journal_mode = WAL");
      writer.exec("BEGIN IMMEDIATE");
      writer
        .prepare("INSERT INTO passes VALUES (?, ?)")
        .run(Buffer.from("uncommitted"), Buffer.from("pass"));
      for (const name of ["last-summary.json", "db_open.lock"]) {
        NodeFS.writeFileSync(NodePath.join(shared, "v18", name), "");
      }

      const stable = Effect.succeed([]);
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* stageTestCache(shared, cache, stable);
          assert.deepStrictEqual(storedPasses(cache), ["earlier"]);
          assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(cache, "v18")), ["cache.db"]);
          storePass(cache, "success");
          assert.deepStrictEqual(storedPasses(shared), ["earlier"]);
          writer.exec("ROLLBACK");
        }),
      );
      assert.deepStrictEqual(storedPasses(shared), ["earlier", "success"]);

      const started = yield* Deferred.make<void>();
      const fiber = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* stageTestCache(shared, interrupted, stable);
          assert.deepStrictEqual(storedPasses(interrupted), ["earlier", "success"]);
          storePass(interrupted, "interrupted");
          yield* Deferred.succeed(started, undefined);
          return yield* Effect.never;
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      assert.deepStrictEqual(storedPasses(shared), ["earlier", "success"]);
      yield* Fiber.interrupt(fiber);
      assert.deepStrictEqual(storedPasses(shared), ["earlier", "interrupted", "success"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { name: "seeded from the shared cache", earlier: ["earlier"] },
    { name: "Vite+ creates while the tests run", earlier: [] },
  ])(
    "publishes the groups that passed while the tests still run, in a version $name",
    ({ earlier }) =>
      Effect.gen(function* () {
        const directory = yield* slotDirectory;
        const shared = NodePath.join(directory, "shared");
        const cache = NodePath.join(directory, "private");
        for (const key of earlier) storePass(shared, key);
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* stageTestCache(shared, cache, Effect.succeed([]));
            storePass(cache, "group 1");
            storePass(cache, "group 2");
            yield* TestClock.adjust(PUBLISH_INTERVAL);
            storePass(cache, "group 3");
            yield* TestClock.adjust(PUBLISH_INTERVAL);
            // No finalizer has run, so a run killed now keeps every group.
            assert.deepStrictEqual(storedPasses(shared), [
              ...earlier,
              "group 1",
              "group 2",
              "group 3",
            ]);
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("publishes a row only after an input check that started after its last write", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const shared = NodePath.join(directory, "shared");
      const cache = NodePath.join(directory, "private");
      let checks = 0;
      // Vite+ keeps writing while the inputs are compared.
      const changes = Effect.sync(() => {
        if (checks++ === 0) {
          using database = new NodeSqlite.DatabaseSync(cacheDb(cache));
          database
            .prepare("UPDATE passes SET value = ? WHERE key = ?")
            .run(Buffer.from("rewritten"), Buffer.from("second"));
          storePass(cache, "third");
        }
        return [];
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* stageTestCache(shared, cache, changes);
          storePass(cache, "first");
          storePass(cache, "second");
          yield* TestClock.adjust(PUBLISH_INTERVAL);
          assert.deepStrictEqual(storedValues(shared), ["first=pass"]);
        }),
      );
      assert.deepStrictEqual(storedValues(shared), [
        "first=pass",
        "second=rewritten",
        "third=pass",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "holds back a mid-run publish on a transient input difference, resumes on later clean polls, and keeps the run when inputs match at finish",
    () =>
      Effect.gen(function* () {
        const directory = yield* slotDirectory;
        const shared = NodePath.join(directory, "shared");
        const cache = NodePath.join(directory, "private");
        storePass(shared, "earlier");
        const answers = [["the checkout's file modes or untracked names"], [], []];
        const outcome = yield* Effect.scoped(
          Effect.gen(function* () {
            const { finish } = yield* stageTestCache(
              shared,
              cache,
              Effect.sync(() => answers.shift() ?? []),
            );
            storePass(cache, "group 1");
            yield* TestClock.adjust(PUBLISH_INTERVAL);
            assert.deepStrictEqual(storedPasses(shared), ["earlier"]);
            storePass(cache, "group 2");
            yield* TestClock.adjust(PUBLISH_INTERVAL);
            assert.deepStrictEqual(storedPasses(shared), ["earlier", "group 1", "group 2"]);
            storePass(cache, "group 3");
            return yield* finish;
          }),
        );
        assert.deepStrictEqual(
          [outcome.changed, storedPasses(shared)],
          [[], ["earlier", "group 1", "group 2", "group 3"]],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "discards a run and keeps its passes out of the shared cache when an input difference remains at finish",
    () =>
      Effect.gen(function* () {
        const directory = yield* slotDirectory;
        const shared = NodePath.join(directory, "shared");
        const cache = NodePath.join(directory, "private");
        storePass(shared, "earlier");
        const outcome = yield* Effect.scoped(
          Effect.gen(function* () {
            const { finish } = yield* stageTestCache(
              shared,
              cache,
              Effect.succeed(["vite.config.ts"]),
            );
            storePass(cache, "group 1");
            yield* TestClock.adjust(PUBLISH_INTERVAL);
            assert.deepStrictEqual(storedPasses(shared), ["earlier"]);
            storePass(cache, "group 2");
            return yield* finish;
          }),
        );
        assert.deepStrictEqual(
          [outcome.changed, storedPasses(shared)],
          [["vite.config.ts"], ["earlier"]],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves previously published passes intact when the guard changes", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const shared = NodePath.join(directory, "shared");
      const cache = NodePath.join(directory, "private");
      storePass(shared, "earlier");
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* stageTestCache(shared, cache, Effect.succeed(["guard"]));
          storePass(cache, "unvalidated");
        }),
      );
      assert.deepStrictEqual(storedPasses(shared), ["earlier"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("merges passes from concurrent runs with private snapshots", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const shared = NodePath.join(directory, "shared");
      const firstReady = yield* Deferred.make<void>();
      const secondReady = yield* Deferred.make<void>();
      const run = (key: string, ready: typeof firstReady, otherReady: typeof firstReady) =>
        Effect.scoped(
          Effect.gen(function* () {
            const cache = NodePath.join(directory, key);
            yield* stageTestCache(shared, cache, Effect.succeed([]));
            assert.isFalse(NodeFS.existsSync(cacheDb(cache)));
            storePass(cache, key);
            yield* Deferred.succeed(ready, undefined);
            yield* Deferred.await(otherReady);
          }),
        );
      yield* Effect.all(
        [run("first", firstReady, secondReady), run("second", secondReady, firstReady)],
        { concurrency: 2 },
      );
      assert.deepStrictEqual(storedPasses(shared), ["first", "second"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("publishes only rows changed since seeding", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const shared = NodePath.join(directory, "shared");
      const cache = NodePath.join(directory, "private");
      storePass(shared, "untouched");
      storePass(shared, "updated");
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* stageTestCache(shared, cache, Effect.succeed([]));
          storePass(shared, "untouched", "newer");
          storePass(cache, "updated", "changed");
        }),
      );
      using db = new NodeSqlite.DatabaseSync(cacheDb(shared));
      assert.deepStrictEqual(
        db
          .prepare("SELECT CAST(value AS TEXT) AS value FROM passes ORDER BY key")
          .all()
          .map((row) => row.value),
        ["newer", "changed"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("starts with an empty private cache when the seed is busy", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const shared = NodePath.join(directory, "shared");
      const cache = NodePath.join(directory, "private");
      storePass(shared, "earlier");
      using writer = new NodeSqlite.DatabaseSync(cacheDb(shared));
      writer.exec("BEGIN EXCLUSIVE");
      let seedTimeout: number | undefined;
      const prepare = NodeSqlite.DatabaseSync.prototype.prepare;
      using _observe = vi
        .spyOn(NodeSqlite.DatabaseSync.prototype, "prepare")
        .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql) {
          if (sql.startsWith("VACUUM INTO")) {
            seedTimeout = Number(prepare.call(this, "PRAGMA busy_timeout").get()?.timeout);
            this.exec("PRAGMA busy_timeout = 0");
          }
          return prepare.call(this, sql);
        });
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* stageTestCache(shared, cache, Effect.succeed([]));
          assert.isFalse(NodeFS.existsSync(cacheDb(cache)));
          writer.exec("ROLLBACK");
          expect(seedTimeout).toBe(10_000);
          storePass(cache, "new");
        }),
      );
      assert.deepStrictEqual(storedPasses(shared), ["earlier", "new"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rolls back and reports a version when a published table has a different schema", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const shared = NodePath.join(directory, "shared");
      const cache = NodePath.join(directory, "private");
      storePass(shared, "earlier");
      const outcome = yield* Effect.scoped(
        Effect.gen(function* () {
          const { finish } = yield* stageTestCache(shared, cache, Effect.succeed([]));
          storePass(cache, "new");
          {
            using source = new NodeSqlite.DatabaseSync(cacheDb(cache));
            using destination = new NodeSqlite.DatabaseSync(cacheDb(shared));
            source.exec("CREATE TABLE other (key BLOB PRIMARY KEY, value BLOB)");
            destination.exec("CREATE TABLE other (key BLOB PRIMARY KEY, value TEXT)");
          }
          return yield* finish;
        }),
      );
      assert.deepStrictEqual(
        [outcome.publishFailures, storedPasses(shared)],
        [["v18: Schema differs for table other"], ["earlier"]],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "waits for another run to release the shared cache in the last publish, after one while the tests ran found it busy",
    () =>
      Effect.gen(function* () {
        const directory = yield* slotDirectory;
        const shared = NodePath.join(directory, "shared");
        const cache = NodePath.join(directory, "private");
        storePass(shared, "earlier");
        const writer = yield* holdSharedWriteLock(cacheDb(shared));
        const outcome = yield* Effect.scoped(
          Effect.gen(function* () {
            const { finish } = yield* stageTestCache(shared, cache, Effect.succeed([]));
            storePass(cache, "group 1");
            yield* TestClock.adjust(PUBLISH_INTERVAL);
            assert.deepStrictEqual(storedPasses(shared), ["earlier"]);
            // Well inside the last publish's wait, which starts at once.
            writer.commitAfter(500);
            return yield* finish;
          }),
        );
        yield* writer.committed;
        assert.deepStrictEqual(
          [outcome.publishFailures, storedPasses(shared)],
          [[], ["earlier", "group 1"]],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("commits the other run's write once a read that overlaps its commit ends", () =>
    Effect.gen(function* () {
      const shared = NodePath.join(yield* slotDirectory, "shared");
      storePass(shared, "earlier");
      const writer = yield* holdSharedWriteLock(cacheDb(shared));
      {
        using reader = new NodeSqlite.DatabaseSync(cacheDb(shared));
        reader.exec("BEGIN");
        reader.prepare("SELECT count(*) FROM passes").get();
        writer.commitAfter(0);
        yield* writer.committing;
        reader.exec("COMMIT");
      }
      yield* writer.committed;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { name: "warns about", read: false, warnings: 1 },
    { name: "leaves to the step", read: true, warnings: 0 },
  ])("$name the versions it could not publish when the step ends", ({ read, warnings }) =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const shared = NodePath.join(directory, "shared");
      const cache = NodePath.join(directory, "private");
      storePass(shared, "earlier");
      const warned: Array<string> = [];
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { finish } = yield* stageTestCache(shared, cache, Effect.succeed([]));
          storePass(cache, "new");
          {
            using source = new NodeSqlite.DatabaseSync(cacheDb(cache));
            using destination = new NodeSqlite.DatabaseSync(cacheDb(shared));
            source.exec("CREATE TABLE other (key BLOB PRIMARY KEY, value BLOB)");
            destination.exec("CREATE TABLE other (key BLOB PRIMARY KEY, value TEXT)");
          }
          if (read) yield* finish;
        }),
      ).pipe(
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          warn: (...args: ReadonlyArray<unknown>) => void warned.push(args.join(" ")),
        } as Console.Console),
      );
      assert.strictEqual(
        warned.filter((line) => line.includes("v18: Schema differs for table other")).length,
        warnings,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps only the cache of the current install or epoch", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const caches = NodePath.join(yield* slotDirectory, "check-changed");
      const current = NodePath.join(caches, "current");
      yield* keepOnlyCache(current);
      for (const install of ["earlier", "current"]) {
        yield* fs.makeDirectory(NodePath.join(caches, install, "modules"), { recursive: true });
      }
      yield* keepOnlyCache(current);
      assert.deepStrictEqual(yield* fs.readDirectory(caches), ["current"]);
      assert.deepStrictEqual(yield* fs.readDirectory(current), ["modules"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("marks the install's test cache used and removes those unused for three days", () =>
    Effect.gen(function* () {
      const partitions = NodePath.join(yield* slotDirectory, "tests");
      const day = 24 * 60 * 60 * 1000;
      const now = Date.UTC(2026, 0, 10);
      yield* TestClock.setTime(now);
      for (const [entry, age] of [
        ["install.0", 5 * day],
        ["recent", 2 * day],
        ["unused", 4 * day],
      ] as const) {
        NodeFS.mkdirSync(NodePath.join(partitions, entry, "v18"), { recursive: true });
        const used = (now - age) / 1000;
        NodeFS.utimesSync(NodePath.join(partitions, entry), used, used);
      }
      const current = yield* testCachePartition(partitions, "install");
      assert.strictEqual(current, NodePath.join(partitions, "install.0"));
      assert.deepStrictEqual(NodeFS.readdirSync(partitions).toSorted(), ["install.0", "recent"]);
      assert.strictEqual(NodeFS.statSync(current!).mtimeMs, now);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("removes a replaced test cache once no run can still use it", () =>
    Effect.gen(function* () {
      const partitions = NodePath.join(yield* slotDirectory, "tests");
      const hour = 60 * 60 * 1000;
      const now = Date.UTC(2026, 0, 10);
      yield* TestClock.setTime(now);
      for (const [entry, age] of [
        ["install.8", 14 * hour],
        ["install.9", 12 * hour],
        ["install.10", 14 * hour],
        ["other.1", 14 * hour],
        ["other.2", 48 * hour],
      ] as const) {
        const version = NodePath.join(partitions, entry, "v18");
        NodeFS.mkdirSync(version, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(version, "cache.db"), "x".repeat(16));
        const used = (now - age) / 1000;
        NodeFS.utimesSync(NodePath.join(partitions, entry), used, used);
      }
      yield* testCachePartition(partitions, "install", 32);
      const kept = NodeFS.readdirSync(partitions).toSorted();
      const used = (now - 14 * hour) / 1000;
      NodeFS.utimesSync(NodePath.join(partitions, "install.10"), used, used);
      yield* testCachePartition(partitions, "install", 16);
      const keptAfterRollover = NodeFS.readdirSync(partitions).toSorted();
      assert.deepStrictEqual(
        [kept, keptAfterRollover],
        [
          ["install.10", "install.9", "other.2"],
          ["install.11", "install.9", "other.2"],
        ],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("starts the install's next test cache once its newest reaches the size limit", () =>
    Effect.gen(function* () {
      const partitions = NodePath.join(yield* slotDirectory, "tests");
      for (const [entry, bytes] of [
        ["install.0", 64],
        ["install.1", 24],
        ["other.7", 0],
      ] as const) {
        NodeFS.mkdirSync(NodePath.join(partitions, entry, "v18"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(partitions, entry, "v18", "cache.db"),
          "x".repeat(bytes),
        );
      }
      const below = yield* testCachePartition(partitions, "install", 32);
      const full = yield* testCachePartition(partitions, "install", 24);
      assert.deepStrictEqual(
        [below, full],
        [NodePath.join(partitions, "install.1"), NodePath.join(partitions, "install.2")],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("marks its install's test cache used only after another run's removal of it ends", () =>
    Effect.gen(function* () {
      const partitions = NodePath.join(yield* slotDirectory, "tests");
      const partition = NodePath.join(partitions, "install.0");
      const now = Date.UTC(2026, 0, 10);
      yield* TestClock.setTime(now);
      NodeFS.mkdirSync(NodePath.join(partition, "v18"), { recursive: true });
      const unused = (now - 4 * 24 * 60 * 60 * 1000) / 1000;
      NodeFS.utimesSync(partition, unused, unused);
      // Another run's cleanup holds the lock and has found the partition unused.
      using cleanup = new NodeSqlite.DatabaseSync(`${partitions}.sqlite`);
      cleanup.exec("BEGIN EXCLUSIVE");
      const run = yield* testCachePartition(partitions, "install").pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      NodeFS.rmSync(partition, { recursive: true });
      cleanup.exec("ROLLBACK");
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* Fiber.join(run), partition);
      assert.isTrue(NodeFS.existsSync(partition));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a run's test cache private when a stalled run holds the lock", () =>
    Effect.gen(function* () {
      const partitions = NodePath.join(yield* slotDirectory, "tests");
      NodeFS.mkdirSync(partitions, { recursive: true });
      using stalled = new NodeSqlite.DatabaseSync(`${partitions}.sqlite`);
      stalled.exec("BEGIN EXCLUSIVE");
      const run = yield* testCachePartition(partitions, "install").pipe(Effect.forkChild);
      yield* TestClock.adjust("1 minute");
      assert.isUndefined(yield* Fiber.join(run));
      stalled.exec("ROLLBACK");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a run's test cache private when it cannot mark its partition used", () =>
    Effect.gen(function* () {
      const partitions = NodePath.join(yield* slotDirectory, "tests");
      NodeFS.mkdirSync(partitions, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(partitions, "install.0"), "");
      assert.isUndefined(yield* testCachePartition(partitions, "install"));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("shares one budget between runs that use the same slot directory", () =>
    Effect.gen(function* () {
      let active = 0;
      let maxActive = 0;
      const step = (name: string): Step<never> => ({
        name,
        run: () =>
          Effect.gen(function* () {
            maxActive = Math.max(maxActive, ++active);
            yield* Effect.sleep("1 second");
            active--;
            return { ok: true, output: "" };
          }),
      });
      const options = { concurrency: 2, timeoutSeconds: 60, slotDirectory: yield* slotDirectory };
      const first = yield* runSteps([step("a 1"), step("a 2")], options).pipe(Effect.forkChild);
      const second = yield* runSteps([step("b 1"), step("b 2")], options).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      const results = [...(yield* Fiber.join(first)), ...(yield* Fiber.join(second))];

      assert.deepStrictEqual(
        results.map((result) => result.outcome),
        ["pass", "pass", "pass", "pass"],
      );
      assert.strictEqual(maxActive, 2);
    }),
  );

  it("hostBudgetPath_twoClonesOneHost_sharesOneBudgetDirectory", () => {
    const tmp = NodePath.join(NodePath.sep, "tmp", "host");
    const first = hostBudgetPath({}, tmp, "dev");
    const second = hostBudgetPath({}, tmp, "dev");
    assert.strictEqual(first, second);
    assert.strictEqual(first.startsWith(tmp), true);
  });

  it("hostBudgetPath_overrideSet_usesOverride", () => {
    const override = NodePath.resolve("budget-override");
    assert.strictEqual(
      hostBudgetPath({ CHECK_CHANGED_BUDGET_DIR: override }, "/tmp", "dev"),
      override,
    );
  });

  it.effect("two runs in two clones on one host never exceed the host budget combined", () =>
    Effect.gen(function* () {
      const host = yield* slotDirectory;
      let active = 0;
      let maxActive = 0;
      const step = (name: string): Step<never> => ({
        name,
        run: () =>
          Effect.gen(function* () {
            maxActive = Math.max(maxActive, ++active);
            yield* Effect.sleep("1 second");
            active--;
            return { ok: true, output: "" };
          }),
      });
      const clone = (prefix: string) =>
        runSteps([step(`${prefix} 1`), step(`${prefix} 2`)], {
          concurrency: 2,
          timeoutSeconds: 60,
          slotDirectory: hostBudgetPath({ CHECK_CHANGED_BUDGET_DIR: host }, "/unused", "dev"),
        }).pipe(Effect.forkChild);
      const first = yield* clone("clone-a");
      const second = yield* clone("clone-b");
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.strictEqual(maxActive, 2);
    }),
  );

  it.effect(
    "runs with concurrency 2 and 6 on a host ceiling of 4 share one 4-slot set without exceeding their caps or stranding upper slots",
    () =>
      Effect.gen(function* () {
        const directory = yield* slotDirectory;
        let combinedActive = 0;
        let combinedPeak = 0;
        let smallActive = 0;
        let smallPeak = 0;
        let largeActive = 0;
        let largePeak = 0;
        const step = (
          name: string,
          workers: number,
          track: (delta: number) => void,
        ): Step<never> => ({
          name,
          workers,
          run: (slots) =>
            Effect.gen(function* () {
              combinedActive += slots;
              combinedPeak = Math.max(combinedPeak, combinedActive);
              track(slots);
              yield* Effect.sleep("1 second");
              combinedActive -= slots;
              track(-slots);
              return { ok: true, output: "" };
            }),
        });
        const trackSmall = (delta: number) => {
          smallActive += delta;
          smallPeak = Math.max(smallPeak, smallActive);
        };
        const trackLarge = (delta: number) => {
          largeActive += delta;
          largePeak = Math.max(largePeak, largeActive);
        };
        const small = yield* runSteps(
          [step("s1", 1, trackSmall), step("s2", 1, trackSmall), step("s3", 1, trackSmall)],
          { concurrency: 2, slotBudget: 4, timeoutSeconds: 60, slotDirectory: directory },
        ).pipe(Effect.forkChild);
        const large = yield* runSteps([step("l1", 6, trackLarge), step("l2", 4, trackLarge)], {
          concurrency: 6,
          slotBudget: 4,
          timeoutSeconds: 60,
          slotDirectory: directory,
        }).pipe(Effect.forkChild);
        for (let second = 0; second < 10; second++) yield* TestClock.adjust("1 second");
        const [smallResults, largeResults] = yield* Effect.all([
          Fiber.join(small),
          Fiber.join(large),
        ]);
        assert.deepStrictEqual(
          [...smallResults, ...largeResults].map((result) => result.outcome),
          ["pass", "pass", "pass", "pass", "pass"],
        );
        assert.isAtMost(smallPeak, 2);
        assert.isAtMost(largePeak, 4);
        assert.isAtMost(combinedPeak, 4);
        const slotFiles = NodeFS.readdirSync(directory)
          .filter((name) => /^slot-\d+\.sqlite$/.test(name))
          .toSorted();
        assert.deepStrictEqual(slotFiles, [
          "slot-0.sqlite",
          "slot-1.sqlite",
          "slot-2.sqlite",
          "slot-3.sqlite",
        ]);

        // A cgroup-capped run (concurrency 2) still claims upper free slots (slot-2..3) when another run holds slot-0..1.
        const heldLower = yield* Effect.acquireRelease(
          Effect.sync(() =>
            [0, 1].map((index) => {
              const db = new NodeSqlite.DatabaseSync(
                NodePath.join(directory, `slot-${index}.sqlite`),
              );
              db.exec("BEGIN EXCLUSIVE;");
              return db;
            }),
          ),
          (dbs) => Effect.sync(() => dbs.forEach((db) => db.close())),
        );
        assert.strictEqual(heldLower.length, 2);
        const upperAllocations: Array<number> = [];
        const capped = yield* runSteps(
          [
            {
              name: "capped-upper",
              workers: 2,
              run: (slots) =>
                Effect.sync(() => {
                  upperAllocations.push(slots);
                  return { ok: true, output: "" };
                }),
            },
          ],
          { concurrency: 2, slotBudget: 4, timeoutSeconds: 60, slotDirectory: directory },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        assert.deepStrictEqual(
          (yield* Fiber.join(capped)).map((result) => result.outcome),
          ["pass"],
        );
        assert.deepStrictEqual(upperAllocations, [2]);
      }),
  );

  it.effect(
    "orders priority slot waiters behind landing turns and ahead of normal waiters, without blocking free slots while running or enabling landing fail-fast",
    () =>
      Effect.gen(function* () {
        const started: Array<string> = [];
        const priorityWaitReported: Array<{ ms: number; underTurnMs: number | undefined }> = [];
        const step = (name: string, seconds: number): Step<never> => ({
          name,
          run: () =>
            Effect.gen(function* () {
              started.push(name);
              yield* Effect.sleep(`${seconds} seconds`);
              return { ok: true, output: "" };
            }),
        });
        const directory = yield* slotDirectory;
        const options = { concurrency: 1, timeoutSeconds: 60, slotDirectory: directory };
        const holder = yield* runSteps([step("holder", 3)], options).pipe(Effect.forkChild);
        yield* TestClock.adjust("100 millis");
        const earlier = yield* runSteps([step("earlier", 1)], options).pipe(Effect.forkChild);
        yield* TestClock.adjust("100 millis");
        const priority = yield* runSteps([step("priority", 1)], {
          ...options,
          prioritySlots: true,
          onSlotWaitMs: (ms, underTurnMs) => priorityWaitReported.push({ ms, underTurnMs }),
        }).pipe(Effect.forkChild);
        yield* TestClock.adjust("100 millis");
        const landing = yield* runSteps([step("landing", 1)], { ...options, landing: true }).pipe(
          Effect.forkChild,
        );
        for (let second = 0; second < 12; second++) yield* TestClock.adjust("1 second");
        yield* Effect.all([
          Fiber.join(holder),
          Fiber.join(earlier),
          Fiber.join(priority),
          Fiber.join(landing),
        ]);
        assert.deepStrictEqual(started, ["holder", "landing", "priority", "earlier"]);
        assert.strictEqual(priorityWaitReported[0]?.underTurnMs, undefined);

        // Once running, a priority check holds no priority-wait marker, so normal checks use free slots.
        const pool = yield* slotDirectory;
        const priorityStarted = yield* Deferred.make<void>();
        const finishPriority = yield* Deferred.make<void>();
        const normalStarted: Array<string> = [];
        const runningPriority = yield* runSteps(
          [
            {
              name: "running-priority",
              run: () =>
                Deferred.succeed(priorityStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(finishPriority)),
                  Effect.as({ ok: true, output: "" }),
                ),
            },
          ],
          {
            concurrency: 1,
            slotBudget: 2,
            timeoutSeconds: 60,
            slotDirectory: pool,
            prioritySlots: true,
          },
        ).pipe(Effect.forkChild);
        yield* Deferred.await(priorityStarted);
        const normal = yield* runSteps(
          [
            {
              name: "normal-parallel",
              run: () =>
                Effect.sync(() => normalStarted.push("normal-parallel")).pipe(
                  Effect.as({ ok: true, output: "" }),
                ),
            },
          ],
          { concurrency: 1, slotBudget: 2, timeoutSeconds: 60, slotDirectory: pool },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        assert.deepStrictEqual(normalStarted, ["normal-parallel"]);
        yield* Deferred.succeed(finishPriority, undefined);
        yield* Effect.all([Fiber.join(runningPriority), Fiber.join(normal)]);

        // prioritySlots does not enable landing fail-fast: sibling static steps still finish after a failure.
        const failing = yield* Deferred.make<void>();
        const nonFailFast = yield* runSteps(
          [
            {
              name: "slow-static",
              run: () =>
                Deferred.succeed(failing, undefined).pipe(
                  Effect.andThen(Effect.sleep("2 seconds")),
                  Effect.as({ ok: true, output: "" }),
                ),
            },
            {
              name: "failing-static",
              run: () =>
                Deferred.await(failing).pipe(Effect.as({ ok: false, output: "lint error" })),
            },
          ],
          {
            concurrency: 2,
            timeoutSeconds: 60,
            slotDirectory: yield* slotDirectory,
            prioritySlots: true,
          },
        ).pipe(Effect.forkChild);
        for (let second = 0; second < 5; second++) yield* TestClock.adjust("1 second");
        assert.deepStrictEqual(
          (yield* Fiber.join(nonFailFast)).map(({ name, outcome }) => [name, outcome]),
          [
            ["slow-static", "pass"],
            ["failing-static", "FAIL"],
          ],
        );
      }),
  );

  // A step keeps the slots it starts with, so one that starts while its own run's static checks hold the
  // rest runs a suite of an hour on one slot.
  it.effect.each([
    { machine: "without a check policy", policy: {}, heldByOthers: 0, slots: 4 },
    { machine: "with a check policy", policy: { maxWorkers: 9 }, heldByOthers: 0, slots: 4 },
    { machine: "without a check policy", policy: {}, heldByOthers: 3, slots: 1 },
    { machine: "with a check policy", policy: { maxWorkers: 9 }, heldByOthers: 3, slots: 1 },
  ])(
    "gives the test step $slots of 4 slots $machine when other runs hold $heldByOthers",
    ({ policy, heldByOthers, slots }) =>
      Effect.gen(function* () {
        const directory = yield* slotDirectory;
        const options = { concurrency: 4, timeoutSeconds: 600, slotDirectory: directory };
        const step = (name: string, seconds: number, onStart?: (slots: number) => void) => ({
          name,
          run: (held: number) =>
            Effect.sync(() => onStart?.(held)).pipe(
              Effect.andThen(Effect.sleep(`${seconds} seconds`)),
              Effect.as({ ok: true, output: "" }),
            ),
        });
        const others = yield* runSteps(
          Array.from({ length: heldByOthers }, (_, index) => step(`other ${index}`, 300)),
          options,
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("100 millis");
        const given: Array<number> = [];
        const run = yield* runSteps(
          [
            ...Array.from({ length: 10 }, (_, index) => step(`static ${index}`, index + 1)),
            { ...step("tests", 1, (held) => given.push(held)), workers: 49, serial: true },
          ],
          { ...options, ...policy },
        ).pipe(Effect.forkChild);
        for (let second = 0; second < 100; second++) yield* TestClock.adjust("1 second");
        const results = yield* Fiber.join(run);
        yield* TestClock.adjust("300 seconds");
        yield* Fiber.join(others);

        assert.deepStrictEqual(new Set(results.map((result) => result.outcome)), new Set(["pass"]));
        assert.deepStrictEqual(given, [slots]);
      }),
  );

  it.effect("caps workers per run while preserving the shared budget", () =>
    Effect.gen(function* () {
      let active = 0;
      let peak = 0;
      const allocations: number[] = [];
      const step = (name: string, workers: number): Step<never> => ({
        name,
        workers,
        run: (slots) =>
          Effect.gen(function* () {
            allocations.push(slots);
            active += slots;
            peak = Math.max(peak, active);
            yield* Effect.sleep("1 second");
            active -= slots;
            return { ok: true, output: "" };
          }),
      });
      const run = yield* runSteps([step("a", 3), step("b", 1)], {
        concurrency: 4,
        maxWorkers: 2,
        timeoutSeconds: 60,
        slotDirectory: yield* slotDirectory,
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      assert.deepStrictEqual(
        (yield* Fiber.join(run)).map((result) => result.outcome),
        ["pass", "pass"],
      );
      assert.deepStrictEqual(allocations, [2, 1]);
      assert.strictEqual(peak, 2);
    }),
  );

  it.effect(
    "waits for a multi-worker step's full share of this run's worker cap after smaller steps on a managed host",
    () =>
      Effect.gen(function* () {
        const allocations: Record<string, number> = {};
        const step = (name: string, workers: number, seconds = 1): Step<never> => ({
          name,
          workers,
          run: (slots) =>
            Effect.gen(function* () {
              allocations[name] = slots;
              yield* Effect.sleep(`${seconds} seconds`);
              return { ok: true, output: "" };
            }),
        });
        const reversed = yield* runSteps([step("b", 1), step("a", 3)], {
          concurrency: 4,
          maxWorkers: 2,
          timeoutSeconds: 60,
          slotDirectory: yield* slotDirectory,
        }).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        assert.deepStrictEqual(
          (yield* Fiber.join(reversed)).map((result) => result.outcome),
          ["pass", "pass"],
        );
        assert.deepStrictEqual(allocations, { b: 1, a: 2 });

        // Mirrors a managed host (concurrency 6, host pool 9, max_workers 9) running static steps before a multi-worker test step.
        const managedAllocations: Record<string, number> = {};
        const managedStep = (name: string, workers: number, seconds: number): Step<never> => ({
          name,
          workers,
          run: (slots) =>
            Effect.gen(function* () {
              managedAllocations[name] = slots;
              yield* Effect.sleep(`${seconds} seconds`);
              return { ok: true, output: "" };
            }),
        });
        const managed = yield* runSteps(
          [
            ...Array.from({ length: 10 }, (_, index) =>
              managedStep(`static-${index}`, 1, (index % 3) + 1),
            ),
            managedStep("test", 20, 1),
          ],
          {
            concurrency: 6,
            slotBudget: 9,
            maxWorkers: 9,
            timeoutSeconds: 60,
            slotDirectory: yield* slotDirectory,
          },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("20 seconds");
        assert.isTrue((yield* Fiber.join(managed)).every((result) => result.outcome === "pass"));
        assert.strictEqual(managedAllocations["test"], 6);
      }),
  );

  it.effect(
    "gives the next free slot to the run holding the landing turn ahead of an earlier waiter",
    () =>
      Effect.gen(function* () {
        const started: Array<string> = [];
        const step = (name: string, seconds: number): Step<never> => ({
          name,
          run: () =>
            Effect.gen(function* () {
              started.push(name);
              yield* Effect.sleep(`${seconds} seconds`);
              return { ok: true, output: "" };
            }),
        });
        const directory = yield* slotDirectory;
        // A marker's journal with no database before it in the listing: no run may open it.
        NodeFS.writeFileSync(
          NodePath.join(directory, "landing-wait-0.sqlite-journal"),
          Buffer.alloc(512, 0xff),
        );
        const options = { concurrency: 1, timeoutSeconds: 60, slotDirectory: directory };
        const holder = yield* runSteps([step("holder", 3)], options).pipe(Effect.forkChild);
        yield* TestClock.adjust("100 millis");
        const earlier = yield* runSteps([step("earlier", 1)], options).pipe(Effect.forkChild);
        yield* TestClock.adjust("100 millis");
        const landing = yield* runSteps([step("landing", 1)], { ...options, landing: true }).pipe(
          Effect.forkChild,
        );
        for (let second = 0; second < 10; second++) yield* TestClock.adjust("1 second");
        yield* Effect.all([Fiber.join(holder), Fiber.join(earlier), Fiber.join(landing)]);

        assert.deepStrictEqual(started, ["holder", "landing", "earlier"]);
      }),
  );

  // A landing's speculative check started before its turn: it waits its place in line until the turn comes.
  it.effect.each([
    {
      turn: "comes while it waits",
      promoteAfterSeconds: 1,
      order: ["holder", "speculative", "earlier"],
      waited: { ms: 3000, underTurnMs: 1000 },
    },
    {
      turn: "came before it started",
      promoteAfterSeconds: 0,
      order: ["holder", "speculative", "earlier"],
      waited: { ms: 3000, underTurnMs: 3000 },
    },
    {
      turn: "never comes",
      promoteAfterSeconds: undefined,
      order: ["holder", "earlier", "speculative"],
      waited: { ms: 4000, underTurnMs: undefined },
    },
  ])(
    "starts a speculative check's step in turn order when the landing turn $turn",
    ({ promoteAfterSeconds, order, waited }) =>
      Effect.gen(function* () {
        const started: Array<string> = [];
        const reported: Array<{ ms: number; underTurnMs: number | undefined }> = [];
        const step = (name: string, seconds: number): Step<never> => ({
          name,
          run: () =>
            Effect.gen(function* () {
              started.push(name);
              yield* Effect.sleep(`${seconds} seconds`);
              return { ok: true, output: "" };
            }),
        });
        const directory = yield* slotDirectory;
        const promotionFile = NodePath.join(yield* slotDirectory, "turn");
        const options = { concurrency: 1, timeoutSeconds: 60, slotDirectory: directory };
        const holder = yield* runSteps([step("holder", 3)], options).pipe(Effect.forkChild);
        yield* TestClock.adjust("100 millis");
        const earlier = yield* runSteps([step("earlier", 1)], options).pipe(Effect.forkChild);
        yield* TestClock.adjust("100 millis");
        if (promoteAfterSeconds === 0) NodeFS.writeFileSync(promotionFile, "");
        const speculative = yield* runSteps([step("speculative", 1)], {
          ...options,
          promotionFile,
          onSlotWaitMs: (ms, underTurnMs) => reported.push({ ms, underTurnMs }),
        }).pipe(Effect.forkChild);
        for (let second = 0; second < 10; second++) {
          yield* TestClock.adjust("1 second");
          if (second + 1 === promoteAfterSeconds) NodeFS.writeFileSync(promotionFile, "");
        }
        yield* Effect.all([Fiber.join(holder), Fiber.join(earlier), Fiber.join(speculative)]);

        assert.deepStrictEqual(started, order);
        assert.deepStrictEqual(reported, [waited]);
      }),
  );

  it.effect(
    "starts no other run's step once the landing turn reaches a check whose steps already run",
    () =>
      Effect.gen(function* () {
        const speculativeStarted = yield* Deferred.make<void>();
        const finishSpeculative = yield* Deferred.make<void>();
        const started: Array<string> = [];
        const directory = yield* slotDirectory;
        const promotionFile = NodePath.join(yield* slotDirectory, "turn");
        const options = { concurrency: 2, timeoutSeconds: 60, slotDirectory: directory };
        const speculative = yield* runSteps(
          [
            {
              name: "speculative",
              run: () =>
                Deferred.succeed(speculativeStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(finishSpeculative)),
                  Effect.as({ ok: true, output: "" }),
                ),
            },
          ],
          { ...options, promotionFile },
        ).pipe(Effect.forkChild);
        yield* Deferred.await(speculativeStarted);
        // Another run's stale-marker check holds the marker as the turn comes, so the check asks again.
        const checker = yield* Effect.acquireRelease(
          Effect.sync(
            () =>
              new NodeSqlite.DatabaseSync(
                NodePath.join(directory, `landing-wait-${process.pid}.sqlite`),
              ),
          ),
          (db) => Effect.sync(() => db.isOpen && db.close()),
        );
        checker.exec("BEGIN EXCLUSIVE;");
        NodeFS.writeFileSync(promotionFile, "");
        yield* TestClock.adjust("1 second");
        checker.close();
        yield* TestClock.adjust("1 second");

        const other = yield* runSteps(
          [
            {
              name: "other",
              run: () =>
                Effect.sync(() => started.push("other")).pipe(Effect.as({ ok: true, output: "" })),
            },
          ],
          options,
        ).pipe(Effect.forkChild);
        // A slot is free all along; the promoted check's marker alone keeps the other run waiting.
        for (let second = 0; second < 5; second++) yield* TestClock.adjust("1 second");
        assert.deepStrictEqual(started, []);

        yield* Deferred.succeed(finishSpeculative, undefined);
        yield* Fiber.join(speculative);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(other);
        assert.deepStrictEqual(started, ["other"]);
      }),
  );

  it.effect("leaves no marker behind when a check the landing turn reached is interrupted", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const promotionFile = NodePath.join(yield* slotDirectory, "turn");
      const markers = () =>
        NodeFS.readdirSync(directory)
          .filter((name) => /^(?:landing-wait|waiter)-.*\.sqlite$/.test(name))
          .map((name) => name.replace(/-.*/, ""));
      const holder = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(NodePath.join(directory, "slot-0.sqlite"))),
        (db) => Effect.sync(() => db.close()),
      );
      holder.exec("BEGIN EXCLUSIVE;");
      const speculative = yield* runSteps(
        [{ name: "speculative", run: () => Effect.succeed({ ok: true, output: "" }) }],
        { concurrency: 1, timeoutSeconds: 60, slotDirectory: directory, promotionFile },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("100 millis");
      NodeFS.writeFileSync(promotionFile, "");
      yield* TestClock.adjust("1 second");
      assert.include(markers(), "landing");

      yield* Fiber.interrupt(speculative);
      assert.deepStrictEqual(markers(), []);
    }),
  );

  it.effect("starts no other run's step until the run holding the landing turn ends", () =>
    Effect.gen(function* () {
      const landingStarted = yield* Deferred.make<void>();
      const finishLanding = yield* Deferred.make<void>();
      const started: Array<string> = [];
      const options = { concurrency: 2, timeoutSeconds: 60, slotDirectory: yield* slotDirectory };
      const landing = yield* runSteps(
        [
          {
            name: "landing",
            run: () =>
              Deferred.succeed(landingStarted, undefined).pipe(
                Effect.andThen(Deferred.await(finishLanding)),
                Effect.as({ ok: true, output: "" }),
              ),
          },
        ],
        { ...options, landing: true },
      ).pipe(Effect.forkChild);
      yield* Deferred.await(landingStarted);
      const other = yield* runSteps(
        [
          {
            name: "other",
            run: () =>
              Effect.sync(() => started.push("other")).pipe(Effect.as({ ok: true, output: "" })),
          },
        ],
        options,
      ).pipe(Effect.forkChild);
      // A slot is free all along; the landing's marker alone keeps the other run waiting.
      for (let second = 0; second < 5; second++) yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(started, []);

      yield* Deferred.succeed(finishLanding, undefined);
      yield* Fiber.join(landing);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(other);
      assert.deepStrictEqual(started, ["other"]);
    }),
  );

  it.effect("starts a landing's step only once it holds its marker", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const file = NodePath.join(directory, `landing-wait-${process.pid}.sqlite`);
      // Another run's stale-marker check, holding the marker as the landing first takes a slot.
      const checker = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(file)),
        (db) => Effect.sync(() => db.isOpen && db.close()),
      );
      checker.exec("BEGIN EXCLUSIVE;");
      const marked: Array<boolean> = [];
      const reported: Array<number> = [];
      const landing = yield* runSteps(
        [
          {
            name: "landing",
            run: () =>
              Effect.sync(() => {
                const probe = new NodeSqlite.DatabaseSync(file);
                try {
                  probe.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
                  marked.push(false);
                } catch (cause) {
                  marked.push(String(cause).includes("database is locked"));
                } finally {
                  probe.close();
                }
                return { ok: true, output: "" };
              }),
          },
        ],
        {
          concurrency: 1,
          timeoutSeconds: 60,
          slotDirectory: directory,
          landing: true,
          onSlotWaitMs: (ms) => reported.push(ms),
        },
      ).pipe(Effect.forkChild);
      // A slot is free all along; only the missing marker holds the step back.
      for (let second = 0; second < 3; second++) yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(marked, []);

      checker.close();
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(landing);
      assert.deepStrictEqual(marked, [true]);
      assert.deepStrictEqual(reported, [4000]);
    }),
  );

  it.effect(
    "finishes unmarking a landing run when another run still holds the marker file open",
    () =>
      Effect.gen(function* () {
        const dir = yield* slotDirectory;
        const step = (name: string, seconds: number): Step<never> => ({
          name,
          run: () =>
            Effect.gen(function* () {
              yield* Effect.sleep(`${seconds} seconds`);
              return { ok: true, output: "" };
            }),
        });
        const options = { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir };
        const holder = yield* runSteps([step("holder", 2)], options).pipe(Effect.forkChild);
        yield* TestClock.adjust("100 millis");
        const landing = yield* runSteps([step("landing", 1)], { ...options, landing: true }).pipe(
          Effect.forkChild,
        );
        yield* TestClock.adjust("100 millis");
        const markerPath = NodePath.join(dir, `landing-wait-${process.pid}.sqlite`);
        assert.isTrue(NodeFS.existsSync(markerPath));
        // Hold the marker file open while the landing run takes the freed slot and unmarks itself.
        const probe = new NodeSqlite.DatabaseSync(markerPath);
        try {
          for (let second = 0; second < 4; second++) yield* TestClock.adjust("1 second");
          const [holderResults, landingResults] = yield* Effect.all([
            Fiber.join(holder),
            Fiber.join(landing),
          ]);
          assert.strictEqual(holderResults[0]?.outcome, "pass");
          assert.strictEqual(landingResults[0]?.outcome, "pass");
        } finally {
          probe.close();
        }
        // Once the probe closes, a later non-landing run takes a slot and removes any leftover marker.
        const after = yield* runSteps([step("after", 0)], options).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        const afterResults = yield* Fiber.join(after);
        assert.strictEqual(afterResults[0]?.outcome, "pass");
        assert.isFalse(NodeFS.existsSync(markerPath));
      }),
  );

  // Windows refuses to remove a file another run has open. macOS gets the same refusal (EPERM) from
  // its immutable flag.
  it.effect.skipIf(!["darwin", "win32"].includes(HostProcess.Platform.defaultValue()))(
    "passes a landing that Windows keeps from removing its marker",
    () =>
      Effect.gen(function* () {
        const directory = yield* slotDirectory;
        const file = NodePath.join(directory, `landing-wait-${process.pid}.sqlite`);
        let refuseRemoval = () => {};
        let allowRemoval = () => {};
        if (HostProcess.Platform.defaultValue() === "win32") {
          let checker: NodeSqlite.DatabaseSync | undefined;
          refuseRemoval = () => (checker = new NodeSqlite.DatabaseSync(file));
          allowRemoval = () => checker?.close();
        } else {
          const flag = (value: string) => NodeChildProcess.execFileSync("chflags", [value, file]);
          refuseRemoval = () => flag("uchg");
          allowRemoval = () => NodeFS.existsSync(file) && flag("nouchg");
        }
        yield* Effect.addFinalizer(() => Effect.sync(() => void allowRemoval()));
        const results = yield* runSteps(
          [
            {
              name: "landing",
              run: () =>
                Effect.sync(() => {
                  refuseRemoval();
                  return { ok: true, output: "" };
                }),
            },
          ],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: directory, landing: true },
        ).pipe(Effect.provideService(HostProcess.Platform, "win32"));
        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass"],
        );
        assert.isTrue(NodeFS.existsSync(file), "the removal was refused");
      }),
  );

  it.effect("interrupts a step at its timeout and reports TIMEOUT, apart from FAIL", () =>
    Effect.gen(function* () {
      let interrupted = false;
      const fiber = yield* runSteps(
        [
          {
            name: "hangs",
            run: () =>
              Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => (interrupted = true)))),
          },
          { name: "fails", run: () => Effect.succeed({ ok: false, output: "error" }) },
          { name: "passes", run: () => Effect.succeed({ ok: true, output: "" }) },
          { name: "allowed longer", run: () => Effect.never, timeoutSeconds: 20 },
        ],
        { concurrency: 4, timeoutSeconds: 10, slotDirectory: yield* slotDirectory },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("9 seconds");
      assert.isFalse(interrupted);
      yield* TestClock.adjust("1 second");
      assert.isTrue(interrupted);
      yield* TestClock.adjust("10 seconds");
      const results = yield* Fiber.join(fiber);

      assert.deepStrictEqual(
        results.map(({ name, outcome, time }) => [name, outcome, time]),
        [
          ["hangs", "TIMEOUT", "killed after 10s"],
          ["fails", "FAIL", "0.0s"],
          ["passes", "pass", "0.0s"],
          ["allowed longer", "TIMEOUT", "killed after 20s"],
        ],
      );
    }),
  );

  it.effect.each([true, false])(
    "stops every other step at the first failure only under the landing turn (%s)",
    (landing) =>
      Effect.gen(function* () {
        const interrupted = yield* Deferred.make<void>();
        const failing = yield* Deferred.make<void>();
        const fiber = yield* runSteps(
          [
            {
              name: "long",
              run: () =>
                Deferred.succeed(failing, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                ),
            },
            {
              name: "fails",
              run: () =>
                Deferred.await(failing).pipe(Effect.as({ ok: false, output: "lint error" })),
            },
            { name: "waits for a slot", run: () => Effect.succeed({ ok: true, output: "" }) },
          ],
          { concurrency: 2, timeoutSeconds: 60, slotDirectory: yield* slotDirectory, landing },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 minute");
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map(({ name, outcome }) => [name, outcome]),
          landing
            ? [
                ["long", "STOPPED"],
                ["fails", "FAIL"],
                ["waits for a slot", "STOPPED"],
              ]
            : [
                ["long", "TIMEOUT"],
                ["fails", "FAIL"],
                ["waits for a slot", "pass"],
              ],
        );
        assert.isTrue(yield* Deferred.isDone(interrupted));
      }),
  );

  // Another program holds the only slot until the returned handle closes.
  const heldSlot = Effect.fnUntraced(function* (directory: string) {
    const db = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(NodePath.join(directory, "slot-0.sqlite"))),
      (held) => Effect.sync(() => held.isOpen && held.close()),
    );
    db.exec("BEGIN EXCLUSIVE;");
    return db;
  });
  const passSeconds = Effect.fnUntraced(function* (seconds: number) {
    for (let second = 0; second < seconds; second++) yield* TestClock.adjust("1 second");
  });
  interface StepOptions extends Pick<Step<never>, "early" | "slowTest"> {
    readonly ok?: boolean;
    readonly seconds?: number;
  }
  // Records when each step starts and on how many slots.
  const startLog = () => {
    const starts: Array<[name: string, second: number, slots: number]> = [];
    const step = (
      name: string,
      { ok = true, seconds = 2, ...options }: StepOptions = {},
    ): Step<never> => ({
      name,
      ...options,
      run: (slots) =>
        Effect.gen(function* () {
          starts.push([name, (yield* Clock.currentTimeMillis) / 1000, slots]);
          yield* Effect.sleep(`${seconds} seconds`);
          return { ok, output: "" };
        }),
    });
    return { starts, step };
  };

  it.effect.each([true, false])(
    "ends a run that still waits for its first slot when an early step fails (landing: %s)",
    (landing) =>
      Effect.gen(function* () {
        const directory = yield* slotDirectory;
        yield* heldSlot(directory);
        const { starts, step } = startLog();
        const run = yield* runSteps(
          [
            step("release notes"),
            step("typecheck a", { early: true, ok: false }),
            step("typecheck b", { early: true }),
            step("tests", { slowTest: true }),
          ],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: directory, landing },
        ).pipe(Effect.forkChild);
        yield* passSeconds(10);
        assert.deepStrictEqual(
          starts.map(([name, , slots]) => [name, slots]),
          [["typecheck a", 0]],
        );
        const results = yield* Fiber.join(run);
        assert.deepStrictEqual(
          results.map(({ name, outcome }) => [name, outcome]),
          [
            ["release notes", "STOPPED"],
            ["typecheck a", "FAIL"],
            ["typecheck b", "STOPPED"],
            ["tests", "STOPPED"],
          ],
        );
      }),
  );

  it.effect(
    "runs early steps one at a time during the first slot wait, and the others on a slot",
    () =>
      Effect.gen(function* () {
        const directory = yield* slotDirectory;
        const slot = yield* heldSlot(directory);
        const { starts, step } = startLog();
        const run = yield* runSteps(
          [
            step("release notes"),
            step("format", { early: true }),
            step("knip"),
            step("typecheck", { early: true }),
          ],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: directory },
        ).pipe(Effect.forkChild);
        yield* passSeconds(10);
        assert.deepStrictEqual(
          starts.map(([name, , slots]) => [name, slots]),
          [
            ["format", 0],
            ["typecheck", 0],
          ],
        );
        assert.isAtLeast(starts[1]![1] - starts[0]![1], 2);

        slot.close();
        yield* passSeconds(10);
        const results = yield* Fiber.join(run);
        assert.deepStrictEqual(
          results.map(({ outcome }) => outcome),
          ["pass", "pass", "pass", "pass"],
        );
        assert.deepStrictEqual(
          starts.slice(2).map(([name, , slots]) => [name, slots]),
          [
            ["release notes", 1],
            ["knip", 1],
          ],
        );
      }),
  );

  it.effect("gives an early step a slot like any other once the run has had one", () =>
    Effect.gen(function* () {
      const { starts, step } = startLog();
      const run = yield* runSteps(
        [
          step("release notes"),
          step("typecheck a", { early: true, ok: false }),
          step("typecheck b", { early: true }),
          step("knip"),
        ],
        { concurrency: 1, timeoutSeconds: 60, slotDirectory: yield* slotDirectory },
      ).pipe(Effect.forkChild);
      yield* passSeconds(10);
      const results = yield* Fiber.join(run);
      assert.deepStrictEqual(starts, [
        ["release notes", 0, 1],
        ["typecheck a", 2, 1],
        ["typecheck b", 4, 1],
        ["knip", 6, 1],
      ]);
      assert.deepStrictEqual(
        results.map(({ outcome }) => outcome),
        ["pass", "FAIL", "pass", "pass"],
      );
    }),
  );

  it.effect("finishes the static checks when an early step fails after the run got a slot", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const slot = yield* heldSlot(directory);
      const { starts, step } = startLog();
      const run = yield* runSteps(
        [
          step("release notes"),
          step("typecheck", { early: true, ok: false, seconds: 5 }),
          step("knip"),
          step("tests", { slowTest: true }),
        ],
        { concurrency: 1, timeoutSeconds: 60, slotDirectory: directory },
      ).pipe(Effect.forkChild);
      yield* passSeconds(3);
      assert.deepStrictEqual(
        starts.map(([name, , slots]) => [name, slots]),
        [["typecheck", 0]],
      );
      slot.close();
      yield* passSeconds(10);
      const results = yield* Fiber.join(run);
      assert.deepStrictEqual(
        results.map(({ name, outcome }) => [name, outcome]),
        [
          ["release notes", "pass"],
          ["typecheck", "FAIL"],
          ["knip", "pass"],
          ["tests", "STOPPED"],
        ],
      );
    }),
  );

  it.effect("runs one early step at a time on the machine, whichever run it belongs to", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const slot = yield* heldSlot(directory);
      const { starts, step } = startLog();
      const options = { concurrency: 1, timeoutSeconds: 60, slotDirectory: directory };
      const runs = yield* Effect.forEach(["first", "second"], (name) =>
        runSteps([step(`${name} notes`), step(`${name} early`, { early: true })], options).pipe(
          Effect.forkChild,
        ),
      );
      yield* passSeconds(10);
      const early = starts.map(([, second]) => second);
      assert.strictEqual(early.length, 2);
      assert.isAtLeast(early[1]! - early[0]!, 2);
      slot.close();
      yield* passSeconds(10);
      const results = yield* Effect.forEach(runs, Fiber.join);
      assert.isTrue(results.flat().every(({ outcome }) => outcome === "pass"));
    }),
  );

  it.effect("keeps a run's place in line, even when its first step is an early one", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const slot = yield* heldSlot(directory);
      const { starts, step } = startLog();
      const options = { concurrency: 1, timeoutSeconds: 60, slotDirectory: directory };
      const older = yield* runSteps(
        [step("older format", { early: true }), step("older knip")],
        options,
      ).pipe(Effect.forkChild);
      yield* passSeconds(1);
      const newer = yield* runSteps([step("newer notes")], options).pipe(Effect.forkChild);
      yield* passSeconds(5);
      slot.close();
      yield* passSeconds(15);
      yield* Fiber.join(older);
      yield* Fiber.join(newer);
      assert.strictEqual(starts[0]![0], "older format");
      assert.deepStrictEqual(
        starts.map(([, , slots]) => slots),
        [1, 1, 1],
      );
    }),
  );

  it.effect("starts no early step beside another run's landing", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const { starts, step } = startLog();
      const options = { concurrency: 1, timeoutSeconds: 60, slotDirectory: directory };
      const landing = yield* runSteps([step("landing 1"), step("landing 2")], {
        ...options,
        landing: true,
      }).pipe(Effect.forkChild);
      yield* passSeconds(1);
      const other = yield* runSteps(
        [step("notes"), step("typecheck", { early: true })],
        options,
      ).pipe(Effect.forkChild);
      yield* passSeconds(15);
      yield* Fiber.join(landing);
      yield* Fiber.join(other);
      assert.deepStrictEqual(
        starts.map(([name, , slots]) => [name, slots]),
        [
          ["landing 1", 1],
          ["landing 2", 1],
          ["notes", 1],
          ["typecheck", 1],
        ],
      );
    }),
  );

  it.effect(
    "stops in-flight and waiting slowTest steps when a static check fails or times out while sibling static checks finish",
    () =>
      Effect.gen(function* () {
        const testStarted = yield* Deferred.make<void>();
        const testInterrupted = yield* Deferred.make<void>();
        const finishSiblingStatic = yield* Deferred.make<void>();
        const waitingTestStarted = yield* Deferred.make<void>();
        const logs: string[] = [];
        const fiber = yield* runSteps(
          [
            {
              name: "lint",
              run: () =>
                Deferred.await(testStarted).pipe(Effect.as({ ok: false, output: "lint error" })),
            },
            {
              name: "typecheck @t3tools/shared",
              run: () =>
                Deferred.await(finishSiblingStatic).pipe(Effect.as({ ok: true, output: "" })),
            },
            {
              name: "test (12 files)",
              serial: true,
              slowTest: true,
              run: () =>
                Deferred.succeed(testStarted, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(testInterrupted, undefined)),
                ),
            },
            {
              name: "suite apps/server",
              serial: true,
              slowTest: true,
              run: () =>
                Deferred.succeed(waitingTestStarted, undefined).pipe(
                  Effect.as({ ok: true, output: "" }),
                ),
            },
          ],
          { concurrency: 3, timeoutSeconds: 120, slotDirectory: yield* slotDirectory },
        ).pipe(
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (line: string) => void logs.push(line),
          } as Console.Console),
          Effect.forkChild,
        );

        yield* Deferred.await(testInterrupted);
        yield* TestClock.adjust("1 minute");
        expect(logs.at(-1)).toContain("typecheck");
        expect(logs.at(-1)).not.toContain("queued");
        yield* Deferred.succeed(finishSiblingStatic, undefined);
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map(({ name, outcome, note }) => [name, outcome, note]),
          [
            ["lint", "FAIL", []],
            ["typecheck @t3tools/shared", "pass", []],
            ["test (12 files)", "STOPPED", ["stopped after lint ended FAIL"]],
            ["suite apps/server", "STOPPED", ["stopped after lint ended FAIL"]],
          ],
        );
        assert.isFalse(yield* Deferred.isDone(waitingTestStarted));

        // A static check TIMEOUT also stops slowTest steps while sibling static checks finish.
        const timeoutInterrupted = yield* Deferred.make<void>();
        const finishAfterTimeout = yield* Deferred.make<void>();
        const timeoutFiber = yield* runSteps(
          [
            { name: "knip 1/1", timeoutSeconds: 5, run: () => Effect.never },
            {
              name: "format",
              run: () =>
                Deferred.await(finishAfterTimeout).pipe(Effect.as({ ok: true, output: "" })),
            },
            {
              name: "test (3 files)",
              slowTest: true,
              run: () =>
                Effect.never.pipe(
                  Effect.onInterrupt(() => Deferred.succeed(timeoutInterrupted, undefined)),
                ),
            },
          ],
          { concurrency: 3, timeoutSeconds: 60, slotDirectory: yield* slotDirectory },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(timeoutInterrupted);
        yield* Deferred.succeed(finishAfterTimeout, undefined);
        const timeoutResults = yield* Fiber.join(timeoutFiber);
        assert.deepStrictEqual(
          timeoutResults.map(({ name, outcome, note }) => [name, outcome, note]),
          [
            ["knip 1/1", "TIMEOUT", []],
            ["format", "pass", []],
            ["test (3 files)", "STOPPED", ["stopped after knip 1/1 ended TIMEOUT"]],
          ],
        );
      }),
  );

  it.effect.each([false, true])(
    "slowTest failure leaves sibling static checks running outside landing but stops them under landing (%s)",
    (landing) =>
      Effect.gen(function* () {
        const staticStarted = yield* Deferred.make<void>();
        const staticInterrupted = yield* Deferred.make<void>();
        const releaseStatic = yield* Deferred.make<void>();
        const fiber = yield* runSteps(
          [
            {
              name: "test (2 files)",
              slowTest: true,
              run: () =>
                Deferred.await(staticStarted).pipe(Effect.as({ ok: false, output: "test failed" })),
            },
            {
              name: "typecheck @t3tools/web",
              run: () =>
                Deferred.succeed(staticStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseStatic)),
                  Effect.as({ ok: true, output: "" }),
                  Effect.onInterrupt(() => Deferred.succeed(staticInterrupted, undefined)),
                ),
            },
          ],
          { concurrency: 2, timeoutSeconds: 60, slotDirectory: yield* slotDirectory, landing },
        ).pipe(Effect.forkChild);

        if (landing) {
          yield* Deferred.await(staticInterrupted);
        } else {
          yield* Deferred.await(staticStarted);
          yield* Deferred.succeed(releaseStatic, undefined);
        }
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map(({ name, outcome, note }) => [name, outcome, note]),
          landing
            ? [
                ["test (2 files)", "FAIL", []],
                ["typecheck @t3tools/web", "STOPPED", []],
              ]
            : [
                ["test (2 files)", "FAIL", []],
                ["typecheck @t3tools/web", "pass", []],
              ],
        );
        assert.strictEqual(yield* Deferred.isDone(staticInterrupted), landing);
      }),
  );

  it.effect(
    "failFast without a landing turn stops remaining slowTest steps on slowTest failure while static checks finish and keeps normal slot priority",
    () =>
      Effect.gen(function* () {
        const otherSlowStarted = yield* Deferred.make<void>();
        const otherSlowInterrupted = yield* Deferred.make<void>();
        const queuedSlowStarted = yield* Deferred.make<void>();
        const staticStarted = yield* Deferred.make<void>();
        const staticInterrupted = yield* Deferred.make<void>();
        const releaseStatic = yield* Deferred.make<void>();
        const fiber = yield* runSteps(
          [
            {
              name: "typecheck @t3tools/web",
              run: () =>
                Deferred.succeed(staticStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseStatic)),
                  Effect.as({ ok: true, output: "" }),
                  Effect.onInterrupt(() => Deferred.succeed(staticInterrupted, undefined)),
                ),
            },
            {
              name: "node --test (2 files)",
              slowTest: true,
              run: () =>
                Deferred.await(otherSlowStarted).pipe(
                  Effect.andThen(Deferred.await(staticStarted)),
                  Effect.as({ ok: false, output: "node test failed" }),
                ),
            },
            {
              name: "test (8 files)",
              slowTest: true,
              run: () =>
                Deferred.succeed(otherSlowStarted, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(otherSlowInterrupted, undefined)),
                ),
            },
            {
              name: "render budget",
              serial: true,
              slowTest: true,
              run: () =>
                Deferred.succeed(queuedSlowStarted, undefined).pipe(
                  Effect.as({ ok: true, output: "" }),
                ),
            },
          ],
          {
            concurrency: 3,
            timeoutSeconds: 60,
            slotDirectory: yield* slotDirectory,
            landing: false,
            failFast: true,
          },
        ).pipe(Effect.forkChild);

        yield* Deferred.await(otherSlowInterrupted);
        yield* Deferred.succeed(releaseStatic, undefined);
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map(({ name, outcome, note }) => [name, outcome, note]),
          [
            ["typecheck @t3tools/web", "pass", []],
            ["node --test (2 files)", "FAIL", []],
            ["test (8 files)", "STOPPED", ["stopped after node --test (2 files) ended FAIL"]],
            ["render budget", "STOPPED", ["stopped after node --test (2 files) ended FAIL"]],
          ],
        );
        assert.isFalse(yield* Deferred.isDone(staticInterrupted));
        assert.isFalse(yield* Deferred.isDone(queuedSlowStarted));

        // Slot priority stays with landing: true; failFast without landing waits behind earlier runs.
        const priorityDir = yield* slotDirectory;
        const started: Array<string> = [];
        const step = (name: string, seconds: number): Step<never> => ({
          name,
          run: () =>
            Effect.gen(function* () {
              started.push(name);
              yield* Effect.sleep(`${seconds} seconds`);
              return { ok: true, output: "" };
            }),
        });
        const baseOptions = { concurrency: 1, timeoutSeconds: 60, slotDirectory: priorityDir };
        const holder = yield* runSteps([step("holder", 3)], baseOptions).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        const earlier = yield* runSteps([step("earlier", 1)], baseOptions).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        const failFastOnly = yield* runSteps([step("fail-fast", 1)], {
          ...baseOptions,
          failFast: true,
        }).pipe(Effect.forkChild);
        yield* TestClock.adjust("5 seconds");
        yield* Effect.all([Fiber.join(holder), Fiber.join(earlier), Fiber.join(failFastOnly)]);
        assert.deepStrictEqual(started, ["holder", "earlier", "fail-fast"]);
      }),
  );

  it("extracts slow passing test markers from ANSI-prefixed output and formats a summary", () => {
    assert.strictEqual(SLOW_TEST_MARKER, "__T3_SLOW_TEST__=");
    const ansi = `${String.fromCharCode(0x1b)}[36m@t3tools/server#test-cache:${String.fromCharCode(0x1b)}[0m `;
    const slower = {
      file: "apps/server/src/slow.test.ts",
      name: "handles heavy integration",
      durationMs: 7_500,
      timeoutMs: 10_000,
    };
    const moderate = {
      file: "apps/web/src/medium.test.ts",
      name: "renders table",
      durationMs: 400,
      timeoutMs: 1_000,
    };
    const output = [
      " ✓ apps/web/src/medium.test.ts (1 test) 400ms",
      `${ansi}${SLOW_TEST_MARKER}${JSON.stringify(moderate)}`,
      `${ansi}${SLOW_TEST_MARKER}${JSON.stringify({ ...moderate, durationMs: 450 })}`,
      `${SLOW_TEST_MARKER}${JSON.stringify(slower)}`,
      `${SLOW_TEST_MARKER}{not valid json`,
      "Test Files  2 passed (2)",
    ].join("\n");

    const extracted = extractSlowPassingTests(output);
    assert.deepStrictEqual(extracted.tests, [slower, { ...moderate, durationMs: 450 }]);
    assert.strictEqual(
      extracted.cleanedOutput,
      [
        " ✓ apps/web/src/medium.test.ts (1 test) 400ms",
        `${SLOW_TEST_MARKER}{not valid json`,
        "Test Files  2 passed (2)",
      ].join("\n"),
    );

    assert.deepStrictEqual(formatSlowPassingTestsSummary([]), []);
    assert.deepStrictEqual(formatSlowPassingTestsSummary(extracted.tests), [
      "  slow passing tests (>25% of timeout; test at a lower layer or make the case cheaper):",
      "    apps/server/src/slow.test.ts :: handles heavy integration (7.50s / 10.00s, 75%)",
      "    apps/web/src/medium.test.ts :: renders table (450ms / 1.00s, 45%)",
    ]);
  });

  it("names each file its group ran a second time", () => {
    const retried = (file: string) => `${RETRIED_TEST_MARKER}${JSON.stringify(file)}`;
    const extracted = extractRetriedTests(
      ["start", retried("b.test.ts"), retried("a.test.ts"), retried("b.test.ts"), "end"].join("\n"),
    );
    assert.deepStrictEqual(extracted, {
      note: [
        "ran a second time, as nothing started it in time at first: a.test.ts",
        "ran a second time, as nothing started it in time at first: b.test.ts",
      ],
      cleanedOutput: "start\nend",
    });
  });

  it("counts a selected file only by its least covered result, so printed text never adds coverage", () => {
    const marker = (results: Record<string, string>) =>
      `${TEST_FILES_MARKER}${JSON.stringify(results)}`;
    const output = [
      "group one",
      marker({ "a.test.ts": "passed", "host.test.ts": "skipped", "excluded.test.ts": "excluded" }),
      // What a test could print: results its own group contradicts, and a file outside the run.
      marker({ "excluded.test.ts": "passed", "host.test.ts": "passed", "other.test.ts": "passed" }),
      marker({ "a.test.ts": "unknown" }),
      " ✓ unreported.test.ts (1 test) 1ms",
      "end",
    ].join("\n");

    assert.deepStrictEqual(
      extractCheckedTests(output, [
        "unreported.test.ts",
        "host.test.ts",
        "excluded.test.ts",
        "a.test.ts",
      ]),
      {
        checkedTests: { passed: ["a.test.ts"], skipped: ["host.test.ts"] },
        cleanedOutput: [
          "group one",
          marker({ "a.test.ts": "unknown" }),
          " ✓ unreported.test.ts (1 test) 1ms",
          "end",
        ].join("\n"),
      },
    );
  });

  it.effect("does not count a Mac's sleep against a step's timeout", () =>
    Effect.gen(function* () {
      // A timer of a Mac that sleeps: it fires once, however long past its time the Mac woke.
      const timers = yield* Queue.unbounded<Deferred.Deferred<void>>();
      const clock = yield* Clock.Clock;
      let asleepMillis = 0;
      const fiber = yield* runSteps([{ name: "hangs", run: () => Effect.never }], {
        concurrency: 1,
        timeoutSeconds: 10,
        slotDirectory: yield* slotDirectory,
      }).pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          currentTimeMillis: Effect.sync(() => asleepMillis),
          monotonicTimeNanos: Effect.sync(() => BigInt(asleepMillis) * 1_000_000n),
          sleep: (delay) =>
            Effect.suspend(() => {
              if (Duration.toMillis(delay) !== 1_000) return clock.sleep(delay);
              const wake = Deferred.makeUnsafe<void>();
              return Queue.offer(timers, wake).pipe(Effect.andThen(Deferred.await(wake)));
            }),
        }),
        Effect.forkChild,
      );
      const nextTimer = Effect.raceFirst(
        Queue.take(timers),
        Fiber.join(fiber).pipe(Effect.andThen(Effect.die("the step was killed"))),
      );
      const first = yield* nextTimer;
      asleepMillis = 900_000;
      yield* Deferred.succeed(first, undefined);
      // Nine of its ten seconds awake are left.
      for (let second = 1; second < 10; second++) {
        yield* Deferred.succeed(yield* nextTimer, undefined);
      }
      const [result] = yield* Fiber.join(fiber);

      assert.deepStrictEqual([result?.outcome, result?.time], ["TIMEOUT", "killed after 10s"]);
    }),
  );

  it.effect("prints what a step wrote before its timeout killed it", () =>
    Effect.gen(function* () {
      const logs: Array<string> = [];
      const fiber = yield* runSteps(
        [
          {
            name: "hangs after writing",
            run: (_slots, collect) =>
              Effect.sync(() => collect("FAIL apps/server/x.test.ts\n")).pipe(
                Effect.andThen(Effect.never),
              ),
          },
        ],
        { concurrency: 1, timeoutSeconds: 10, slotDirectory: yield* slotDirectory },
      ).pipe(
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (...args: ReadonlyArray<unknown>) => void logs.push(args.join(" ")),
        } as Console.Console),
        Effect.forkChild,
      );
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(fiber);
      assert.isTrue(logs.some((line) => line.includes("FAIL apps/server/x.test.ts")));
    }),
  );

  it.effect("bounds preparation and names a stalled install", () =>
    Effect.gen(function* () {
      const fiber = yield* prepare("vp install", Effect.never, 3).pipe(
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust("3 seconds");
      expect(yield* Fiber.join(fiber)).toContain("TIMEOUT preparing vp install");
    }),
  );

  it.effect("reports running steps, limits, slots and waits once a minute", () =>
    Effect.gen(function* () {
      const logs: string[] = [];
      const fiber = yield* runSteps(
        [
          { name: "suite", workers: 2, run: () => Effect.never },
          { name: "queued", run: () => Effect.never },
        ],
        { concurrency: 2, timeoutSeconds: 240, slotDirectory: yield* slotDirectory },
      ).pipe(
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (line: string) => void logs.push(line),
        } as Console.Console),
        Effect.forkChild,
      );
      yield* TestClock.adjust("59 seconds");
      assert.deepStrictEqual(logs, []);
      yield* TestClock.adjust("121 seconds");
      assert.strictEqual(logs.length, 3);
      expect(logs[2]).toMatch(/suite 180s\/240s.*2 slots.*queued.*worker/);
      expect(logs[2]!.length).toBeLessThanOrEqual(1024);
      yield* Fiber.interrupt(fiber);
      expect(logs.at(-1)).toContain("interrupted");
    }),
  );

  it("explains a landing timeout without advising a flag", () => {
    const advice = timeoutSummary([
      { name: "suite", outcome: "TIMEOUT", limitSource: "CHECK_CHANGED_TEST_STEP_MAX" },
    ]).join("");
    expect(advice).toContain("CHECK_CHANGED_TEST_STEP_MAX");
    expect(advice).not.toContain("--timeout");
  });

  it.effect("names the tests that failed in a step its time limit killed", () =>
    Effect.gen(function* () {
      const hung = (name: string, output: string): Step<never> => ({
        name,
        run: (_slots, collect) =>
          Effect.sync(() => collect(output)).pipe(Effect.andThen(Effect.never)),
      });
      const failed = (file: string) => formatTestFailureMarker({ file, name: "breaks" });
      const summarize = Effect.fnUntraced(function* (steps: ReadonlyArray<Step<never>>) {
        const fiber = yield* runSteps(steps, {
          concurrency: 2,
          timeoutSeconds: 10,
          slotDirectory: yield* slotDirectory,
        }).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        return timeoutSummary(yield* Fiber.join(fiber));
      });
      const noFailure =
        "  TIMEOUT: node --test (2 files) exceeded its default limit. Check the last output for stalled work.";

      assert.deepStrictEqual(
        yield* summarize([
          hung("node --test (2 files)", failed(".github/scripts/a.test.cjs")),
          hung("test (3 files)", failed("apps/server/x.test.ts")),
        ]),
        [
          "  TIMEOUT: node --test (2 files) had failed tests when its time limit killed it. Fix them first:",
          "        .github/scripts/a.test.cjs > breaks",
          "  TIMEOUT: test (3 files) had failed tests when its time limit killed it. Fix them first:",
          "        apps/server/x.test.ts > breaks",
        ],
      );
      assert.deepStrictEqual(yield* summarize([hung("node --test (2 files)", "running\n")]), [
        noFailure,
      ]);
    }),
  );

  // The render budget and the family release proof have limits of their own, which
  // CHECK_CHANGED_TEST_STEP_MAX can equal without setting them.
  it.effect("names the setting behind each step's limit when two limits are equal", () =>
    Effect.gen(function* () {
      const hung = (name: string, limitSource?: string): Step<never> => ({
        name,
        timeoutSeconds: 1800,
        ...(limitSource === undefined ? {} : { limitSource }),
        run: () => Effect.never,
      });
      const fiber = yield* runSteps(
        [hung("test (3 files)", "CHECK_CHANGED_TEST_STEP_MAX"), hung("family release proof")],
        { concurrency: 2, timeoutSeconds: 10, slotDirectory: yield* slotDirectory },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("1800 seconds");

      assert.deepStrictEqual(timeoutSummary(yield* Fiber.join(fiber)), [
        "  TIMEOUT: test (3 files) exceeded its CHECK_CHANGED_TEST_STEP_MAX limit. Check the last output for stalled work.",
        "  TIMEOUT: family release proof exceeded its default limit. Check the last output for stalled work.",
      ]);
    }),
  );

  it.effect("names the files a step ran a second time however the step ends", () =>
    Effect.gen(function* () {
      const retried = "ran a second time, as nothing started it in time at first: late.test.ts";
      const retrying = (
        name: string,
        end: Effect.Effect<{ readonly ok: boolean; readonly output: string }>,
      ): Step<never> => ({
        name,
        slowTest: true,
        run: (_slots, collect) =>
          Effect.sync(() => collect(`${RETRIED_TEST_MARKER}"late.test.ts"\n`)).pipe(
            Effect.andThen(end),
          ),
      });
      const notes = (
        results: ReadonlyArray<{
          readonly name: string;
          readonly outcome: string;
          readonly note: ReadonlyArray<string>;
        }>,
      ) => results.map(({ name, outcome, note }) => [name, outcome, note]);

      for (const landing of [false, true]) {
        const written = yield* Deferred.make<void>();
        const stopped = yield* runSteps(
          [
            retrying(
              "test",
              Deferred.succeed(written, undefined).pipe(Effect.andThen(Effect.never)),
            ),
            {
              name: "lint",
              run: () =>
                Deferred.await(written).pipe(Effect.as({ ok: false, output: "lint error" })),
            },
          ],
          { concurrency: 2, timeoutSeconds: 60, slotDirectory: yield* slotDirectory, landing },
        );
        assert.deepStrictEqual(notes(stopped), [
          ["test", "STOPPED", landing ? [retried] : ["stopped after lint ended FAIL", retried]],
          ["lint", "FAIL", []],
        ]);
      }

      const fiber = yield* runSteps(
        [
          retrying("hangs", Effect.never),
          // A step that ends in an error returns only that error.
          retrying("errors", Effect.succeed({ ok: false, output: "git failed" })),
        ],
        { concurrency: 2, timeoutSeconds: 10, slotDirectory: yield* slotDirectory },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      assert.deepStrictEqual(notes(yield* Fiber.join(fiber)), [
        ["hangs", "TIMEOUT", [retried]],
        ["errors", "FAIL", [retried]],
      ]);
    }),
  );

  it.effect("records exact slotWaitMs when another run holds every budget slot", () =>
    Effect.gen(function* () {
      const dir = yield* slotDirectory;
      const holderStarted = yield* Deferred.make<void>();
      const releaseHolder = yield* Deferred.make<void>();
      const waitingEntered = yield* Deferred.make<void>();
      const reported: Array<number> = [];
      const holder = yield* runSteps(
        [
          {
            name: "holder",
            run: () =>
              Deferred.succeed(holderStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseHolder)),
                Effect.as({ ok: true, output: "" }),
              ),
          },
        ],
        { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
      ).pipe(Effect.forkChild);
      yield* Deferred.await(holderStarted);

      const waiter = yield* runSteps(
        [{ name: "waiter", run: () => Effect.succeed({ ok: true, output: "" }) }],
        {
          concurrency: 1,
          timeoutSeconds: 60,
          slotDirectory: dir,
          onSlotWaitMs: (ms) => reported.push(ms),
        },
      ).pipe(
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (...args: ReadonlyArray<unknown>) => {
            if (args.join(" ").includes("check:changed: waiting for ")) {
              Deferred.doneUnsafe(waitingEntered, Exit.void);
            }
          },
        } as Console.Console),
        Effect.forkChild,
      );
      yield* Deferred.await(waitingEntered);
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(releaseHolder, undefined);
      yield* Fiber.join(holder);
      yield* TestClock.adjust("1 second");
      const results = yield* Fiber.join(waiter);

      assert.deepStrictEqual(
        results.map((result) => result.outcome),
        ["pass"],
      );
      assert.deepStrictEqual(reported, [3000]);
    }),
  );

  it.effect("keeps slotWaitMs at 0 when this run's own steps occupy every slot", () =>
    Effect.gen(function* () {
      const dir = yield* slotDirectory;
      const firstStarted = yield* Deferred.make<void>();
      const reported: Array<number> = [];
      const run = yield* runSteps(
        [
          {
            name: "first",
            run: () =>
              Deferred.succeed(firstStarted, undefined).pipe(
                Effect.andThen(Effect.sleep("3 seconds")),
                Effect.as({ ok: true, output: "" }),
              ),
          },
          { name: "second", run: () => Effect.succeed({ ok: true, output: "" }) },
        ],
        {
          concurrency: 1,
          timeoutSeconds: 60,
          slotDirectory: dir,
          onSlotWaitMs: (ms) => reported.push(ms),
        },
      ).pipe(Effect.forkChild);
      yield* Deferred.await(firstStarted);
      for (let second = 0; second < 4; second++) yield* TestClock.adjust("1 second");
      const results = yield* Fiber.join(run);

      assert.deepStrictEqual(
        results.map((result) => result.outcome),
        ["pass", "pass"],
      );
      assert.deepStrictEqual(reported, [0]);
    }),
  );

  it.effect(
    "records elapsed slotWaitMs when a waiting run is interrupted before acquiring a slot",
    () =>
      Effect.gen(function* () {
        const dir = yield* slotDirectory;
        const holderStarted = yield* Deferred.make<void>();
        const releaseHolder = yield* Deferred.make<void>();
        const waitingEntered = yield* Deferred.make<void>();
        const reported: Array<number> = [];
        const holder = yield* runSteps(
          [
            {
              name: "holder",
              run: () =>
                Deferred.succeed(holderStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseHolder)),
                  Effect.as({ ok: true, output: "" }),
                ),
            },
          ],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
        ).pipe(Effect.forkChild);
        yield* Deferred.await(holderStarted);

        const waiter = yield* runSteps(
          [{ name: "waiter", run: () => Effect.succeed({ ok: true, output: "" }) }],
          {
            concurrency: 1,
            timeoutSeconds: 60,
            slotDirectory: dir,
            onSlotWaitMs: (ms) => reported.push(ms),
          },
        ).pipe(
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args: ReadonlyArray<unknown>) => {
              if (args.join(" ").includes("check:changed: waiting for ")) {
                Deferred.doneUnsafe(waitingEntered, Exit.void);
              }
            },
          } as Console.Console),
          Effect.forkChild,
        );
        yield* Deferred.await(waitingEntered);
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust("1 second");
        yield* Fiber.interrupt(waiter);
        yield* Deferred.succeed(releaseHolder, undefined);
        yield* Fiber.join(holder);

        assert.deepStrictEqual(reported, [2000]);
      }),
  );

  it.effect(
    "counts only the holding === 0 interval when holding drops from > 0 to 0 across take() iterations",
    () =>
      Effect.gen(function* () {
        const dir = yield* slotDirectory;
        // External run holds slot 0.
        const externalSlot = yield* Effect.acquireRelease(
          Effect.sync(() => new NodeSqlite.DatabaseSync(NodePath.join(dir, "slot-0.sqlite"))),
          (db) => Effect.sync(() => db.isOpen && db.close()),
        );
        externalSlot.exec("BEGIN EXCLUSIVE;");

        const step1Started = yield* Deferred.make<void>();
        const releaseStep1 = yield* Deferred.make<void>();
        const waitingEntered = yield* Deferred.make<void>();
        const reported: Array<number> = [];

        const run = yield* runSteps(
          [
            {
              name: "step1",
              workers: 1,
              run: () =>
                Deferred.succeed(step1Started, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseStep1)),
                  Effect.as({ ok: true, output: "" }),
                ),
            },
            {
              name: "step2",
              workers: 1,
              run: () => Effect.succeed({ ok: true, output: "" }),
            },
          ],
          {
            concurrency: 2,
            timeoutSeconds: 60,
            slotDirectory: dir,
            onSlotWaitMs: (ms) => reported.push(ms),
          },
        ).pipe(
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args: ReadonlyArray<unknown>) => {
              if (args.join(" ").includes("check:changed: waiting for ")) {
                Deferred.doneUnsafe(waitingEntered, Exit.void);
              }
            },
          } as Console.Console),
          Effect.forkChild,
        );

        // step1 holds slot 1 (holding === 1) while externalSlot holds slot 0; step2 waits internally.
        yield* Deferred.await(step1Started);
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust("1 second");

        // Block slot acquisition externally right before step1 finishes so holding drops 1 -> 0
        // and step2 transitions to waiting externally with holding === 0.
        const markerPath = NodePath.join(dir, "landing-wait-external.sqlite");
        const externalMarker = yield* Effect.acquireRelease(
          Effect.sync(() => new NodeSqlite.DatabaseSync(markerPath)),
          (db) =>
            Effect.sync(() => {
              if (db.isOpen) db.close();
              NodeFS.rmSync(markerPath, { force: true });
            }),
        );
        externalMarker.exec("BEGIN EXCLUSIVE;");

        yield* Deferred.succeed(releaseStep1, undefined);
        yield* Deferred.await(waitingEntered);

        // Advance 3 seconds while holding === 0: only this interval must be counted in slotWaitMs.
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust("1 second");
        externalMarker.close();
        NodeFS.rmSync(markerPath, { force: true });
        yield* TestClock.adjust("1 second");

        const results = yield* Fiber.join(run);
        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass", "pass"],
        );
        assert.deepStrictEqual(reported, [3000]);
      }),
  );

  it.effect(
    "treats SQLITE_NOTADB on budget slots, landing markers, and partition locks as contended, handles ensureSqliteHeader BUSY races, initializes headers, warns once with recovery hint, and fails on non-transient errors",
    () =>
      Effect.gen(function* () {
        const dir = yield* slotDirectory;
        const slot0 = NodePath.join(dir, "slot-0.sqlite");
        // Seed a 0-byte slot file (the exact macOS state when another holder has an unsynced journal).
        NodeFS.writeFileSync(slot0, "");
        const realSlot0 = NodeFS.realpathSync(slot0);
        const notADbError = () =>
          Object.assign(new Error("file is not a database"), { errcode: 26 });
        const busyError = () => Object.assign(new Error("database is locked"), { errcode: 5 });

        let remainingNotADb = 4;
        const warnings: Array<string> = [];
        const origExec = NodeSqlite.DatabaseSync.prototype.exec;
        const origClose = NodeSqlite.DatabaseSync.prototype.close;
        using execSpy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "exec")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql: string) {
            if (
              remainingNotADb > 0 &&
              sql.includes("BEGIN EXCLUSIVE") &&
              (this.location() === slot0 || this.location() === realSlot0)
            ) {
              remainingNotADb -= 1;
              throw notADbError();
            }
            return origExec.call(this, sql);
          });

        const waitingEntered = yield* Deferred.make<void>();
        const run = yield* runSteps(
          [{ name: "step", run: () => Effect.succeed({ ok: true, output: "" }) }],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
        ).pipe(
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args: ReadonlyArray<unknown>) => {
              if (args.join(" ").includes("check:changed: waiting for ")) {
                Deferred.doneUnsafe(waitingEntered, Exit.void);
              }
            },
            warn: (...args: ReadonlyArray<unknown>) => {
              warnings.push(args.join(" "));
            },
          } as Console.Console),
          Effect.onExit(() => Deferred.succeed(waitingEntered, undefined)),
          Effect.forkChild,
        );

        yield* Deferred.await(waitingEntered);
        for (let tick = 0; tick < 5; tick++) yield* TestClock.adjust("1 second");
        const results = yield* Fiber.join(run);
        execSpy.mockRestore();

        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass"],
        );
        // Never unlinked, and initialized with a real SQLite header page on first acquisition.
        assert.isTrue(NodeFS.existsSync(slot0));
        assert.isAtLeast(NodeFS.statSync(slot0).size, 4096);
        assert.strictEqual(
          NodeFS.readFileSync(slot0).subarray(0, 16).toString("utf8"),
          "SQLite format 3\0",
        );
        // Persistent NOTADB warns once with a recovery hint rather than spamming every poll.
        const notADbWarnings = warnings.filter(
          (line) => line.includes("slot-0.sqlite") && line.includes("SQLITE_NOTADB"),
        );
        assert.strictEqual(notADbWarnings.length, 1);
        assert.include(notADbWarnings[0]!, `remove ${slot0}`);

        // With 2 slots, a NOTADB slot-0 (including errcode-less message fallback) falls through
        // immediately to slot-1 without waiting.
        let slot0Fails = true;
        using fallthroughSpy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "exec")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql: string) {
            if (slot0Fails && sql.includes("BEGIN EXCLUSIVE")) {
              slot0Fails = false;
              throw new Error("file is encrypted or is not a database");
            }
            return origExec.call(this, sql);
          });
        const fallthrough = yield* runSteps(
          [{ name: "step", run: () => Effect.succeed({ ok: true, output: "" }) }],
          { concurrency: 2, timeoutSeconds: 60, slotDirectory: dir },
        );
        fallthroughSpy.mockRestore();
        assert.deepStrictEqual(
          fallthrough.map((result) => result.outcome),
          ["pass"],
        );

        // Losing the COMMIT -> BEGIN EXCLUSIVE race inside ensureSqliteHeader closes the handle
        // cleanly and retries (concurrency 1) or falls through (concurrency 2) without handle leaks.
        const raceDir = yield* slotDirectory;
        const raceSlot0 = NodePath.join(raceDir, "slot-0.sqlite");
        NodeFS.writeFileSync(raceSlot0, "");
        let retryRaceOnce = true;
        let failedRetryHandle: NodeSqlite.DatabaseSync | undefined;
        let closedFailedRetryHandle = false;
        using retryCloseSpy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "close")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync) {
            if (this === failedRetryHandle) closedFailedRetryHandle = true;
            return origClose.call(this);
          });
        using retryRaceSpy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "exec")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql: string) {
            if (retryRaceOnce && sql.includes("PRAGMA user_version = 1")) {
              retryRaceOnce = false;
              failedRetryHandle = this;
              origExec.call(this, "PRAGMA user_version = 1; COMMIT;");
              throw busyError();
            }
            return origExec.call(this, sql);
          });
        const raceWaitEntered = yield* Deferred.make<void>();
        const raceRun = yield* runSteps(
          [{ name: "after-header-race", run: () => Effect.succeed({ ok: true, output: "" }) }],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: raceDir },
        ).pipe(
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args: ReadonlyArray<unknown>) => {
              if (args.join(" ").includes("check:changed: waiting for ")) {
                Deferred.doneUnsafe(raceWaitEntered, Exit.void);
              }
            },
          } as Console.Console),
          Effect.onExit(() => Deferred.succeed(raceWaitEntered, undefined)),
          Effect.forkChild,
        );
        yield* Deferred.await(raceWaitEntered);
        assert.isTrue(closedFailedRetryHandle);
        yield* TestClock.adjust("1 second");
        const raceResults = yield* Fiber.join(raceRun);
        retryRaceSpy.mockRestore();
        retryCloseSpy.mockRestore();
        assert.deepStrictEqual(
          raceResults.map((result) => result.outcome),
          ["pass"],
        );
        assert.isAtLeast(NodeFS.statSync(raceSlot0).size, 4096);

        const fallthroughRaceDir = yield* slotDirectory;
        NodeFS.writeFileSync(NodePath.join(fallthroughRaceDir, "slot-0.sqlite"), "");
        let fallthroughRaceOnce = true;
        let failedFallthroughHandle: NodeSqlite.DatabaseSync | undefined;
        let closedFailedFallthroughHandle = false;
        using fallthroughCloseSpy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "close")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync) {
            if (this === failedFallthroughHandle) closedFailedFallthroughHandle = true;
            return origClose.call(this);
          });
        using fallthroughRaceSpy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "exec")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql: string) {
            if (fallthroughRaceOnce && sql.includes("PRAGMA user_version = 1")) {
              fallthroughRaceOnce = false;
              failedFallthroughHandle = this;
              origExec.call(this, "PRAGMA user_version = 1; COMMIT;");
              throw busyError();
            }
            return origExec.call(this, sql);
          });
        const fallthroughRaceResults = yield* runSteps(
          [
            {
              name: "fallthrough-header-race",
              run: () => Effect.succeed({ ok: true, output: "" }),
            },
          ],
          { concurrency: 2, timeoutSeconds: 60, slotDirectory: fallthroughRaceDir },
        );
        fallthroughRaceSpy.mockRestore();
        fallthroughCloseSpy.mockRestore();
        assert.isTrue(closedFailedFallthroughHandle);
        assert.deepStrictEqual(
          fallthroughRaceResults.map((result) => result.outcome),
          ["pass"],
        );

        // Partition locks (testCachePartition / tryLockPartitions) treat SQLITE_NOTADB (including
        // errstr-only errors) as contended and initialize `${partitions}.sqlite` via ensureSqliteHeader.
        const partitions = NodePath.join(dir, "tests");
        const partitionLockFile = `${partitions}.sqlite`;
        NodeFS.writeFileSync(partitionLockFile, "");
        let partitionNotADb = true;
        const partitionContended = yield* Deferred.make<void>();
        using partitionSpy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "exec")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql: string) {
            if (partitionNotADb && sql.includes("BEGIN EXCLUSIVE")) {
              partitionNotADb = false;
              Deferred.doneUnsafe(partitionContended, Exit.void);
              throw Object.assign(new Error("sqlite failure"), {
                errstr: "file is not a database",
              });
            }
            return origExec.call(this, sql);
          });
        const partitionRun = yield* testCachePartition(partitions, "install").pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(partitionContended);
        yield* TestClock.adjust("1 second");
        const partitionResult = yield* Fiber.join(partitionRun);
        partitionSpy.mockRestore();
        assert.isFalse(partitionNotADb);
        assert.strictEqual(partitionResult, NodePath.join(partitions, "install.0"));
        assert.isTrue(NodeFS.existsSync(partitionLockFile));
        assert.isAtLeast(NodeFS.statSync(partitionLockFile).size, 4096);
        assert.strictEqual(
          NodeFS.readFileSync(partitionLockFile).subarray(0, 16).toString("utf8"),
          "SQLite format 3\0",
        );

        // Landing markers returning SQLITE_NOTADB are treated as held (not unlinked or fatal).
        const markerPath = NodePath.join(dir, "landing-wait-999999.sqlite");
        NodeFS.writeFileSync(markerPath, "");
        let markerNotADb = true;
        using markerSpy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "exec")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql: string) {
            if (markerNotADb && sql.includes("BEGIN EXCLUSIVE")) {
              markerNotADb = false;
              throw notADbError();
            }
            return origExec.call(this, sql);
          });
        const markerWaitEntered = yield* Deferred.make<void>();
        const markerRun = yield* runSteps(
          [{ name: "after-marker", run: () => Effect.succeed({ ok: true, output: "" }) }],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
        ).pipe(
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args: ReadonlyArray<unknown>) => {
              if (args.join(" ").includes("check:changed: waiting for ")) {
                Deferred.doneUnsafe(markerWaitEntered, Exit.void);
              }
            },
          } as Console.Console),
          Effect.onExit(() => Deferred.succeed(markerWaitEntered, undefined)),
          Effect.forkChild,
        );
        yield* Deferred.await(markerWaitEntered);
        assert.isTrue(NodeFS.existsSync(markerPath));
        yield* TestClock.adjust("1 second");
        const markerResults = yield* Fiber.join(markerRun);
        markerSpy.mockRestore();
        assert.deepStrictEqual(
          markerResults.map((result) => result.outcome),
          ["pass"],
        );

        // Non-transient SQLite errors still fail immediately.
        using ioErrSpy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "exec")
          .mockImplementation(() => {
            throw Object.assign(new Error("disk I/O error"), { errcode: 10 });
          });
        const failure = yield* runSteps(
          [{ name: "fail", run: () => Effect.succeed({ ok: true, output: "" }) }],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
        ).pipe(Effect.flip);
        ioErrSpy.mockRestore();
        assert.include(String(failure), "cannot take a budget slot");
        assert.include(String(failure), "disk I/O error");
      }),
  );

  it.effect(
    "grants budget slots in FIFO order across waiting runs, preserves landing priority, and cleans up waiter markers",
    () =>
      Effect.gen(function* () {
        const dir = yield* slotDirectory;
        const staleWaiter = NodePath.join(dir, "waiter-0000000000000001-0000000001-000001.sqlite");
        NodeFS.writeFileSync(staleWaiter, "");
        const waiterFiles = () =>
          NodeFS.readdirSync(dir).filter(
            (name) => name.startsWith("waiter-") && name.endsWith(".sqlite"),
          );

        const order: Array<string> = [];
        const watchWait = (entered: Deferred.Deferred<void>) => ({
          ...globalThis.console,
          log: (...args: ReadonlyArray<unknown>) => {
            if (args.join(" ").includes("check:changed: waiting for ")) {
              Deferred.doneUnsafe(entered, Exit.void);
            }
          },
        });

        const holder1Started = yield* Deferred.make<void>();
        const releaseHolder1 = yield* Deferred.make<void>();
        const holder2Waiting = yield* Deferred.make<void>();
        const holder2Started = yield* Deferred.make<void>();
        const releaseHolder2 = yield* Deferred.make<void>();
        const holderRun = yield* runSteps(
          [
            {
              name: "holder-1",
              run: () =>
                Deferred.succeed(holder1Started, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseHolder1)),
                  Effect.as({ ok: true, output: "" }),
                ),
            },
            {
              name: "holder-2",
              run: () =>
                Effect.sync(() => {
                  order.push("holder-2");
                }).pipe(
                  Effect.andThen(Deferred.succeed(holder2Started, undefined)),
                  Effect.andThen(Deferred.await(releaseHolder2)),
                  Effect.as({ ok: true, output: "" }),
                ),
            },
          ],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
        ).pipe(
          Effect.provideService(Console.Console, watchWait(holder2Waiting) as Console.Console),
          Effect.forkChild,
        );
        yield* Deferred.await(holder1Started);

        const waiter1Waiting = yield* Deferred.make<void>();
        const waiter1Started = yield* Deferred.make<void>();
        const releaseWaiter1 = yield* Deferred.make<void>();
        const waiter1Run = yield* runSteps(
          [
            {
              name: "waiter-1",
              run: () =>
                Effect.sync(() => {
                  order.push("waiter-1");
                }).pipe(
                  Effect.andThen(Deferred.succeed(waiter1Started, undefined)),
                  Effect.andThen(Deferred.await(releaseWaiter1)),
                  Effect.as({ ok: true, output: "" }),
                ),
            },
          ],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
        ).pipe(
          Effect.provideService(Console.Console, watchWait(waiter1Waiting) as Console.Console),
          Effect.forkChild,
        );
        yield* Deferred.await(waiter1Waiting);

        // Stale waiter marker was cleaned up and the live waiter marker has a valid SQLite header.
        assert.isFalse(NodeFS.existsSync(staleWaiter));
        const activeWaiters = waiterFiles();
        assert.strictEqual(activeWaiters.length, 1);
        const waiter1File = NodePath.join(dir, activeWaiters[0]!);
        assert.isAtLeast(NodeFS.statSync(waiter1File).size, 4096);
        assert.strictEqual(
          NodeFS.readFileSync(waiter1File).subarray(0, 16).toString("utf8"),
          "SQLite format 3\0",
        );

        // Waiter 2 arrives strictly later while the slot is still held.
        yield* TestClock.adjust("100 millis");
        const waiter2Waiting = yield* Deferred.make<void>();
        const waiter2Started = yield* Deferred.make<void>();
        const releaseWaiter2 = yield* Deferred.make<void>();
        const waiter2Run = yield* runSteps(
          [
            {
              name: "waiter-2",
              run: () =>
                Effect.sync(() => {
                  order.push("waiter-2");
                }).pipe(
                  Effect.andThen(Deferred.succeed(waiter2Started, undefined)),
                  Effect.andThen(Deferred.await(releaseWaiter2)),
                  Effect.as({ ok: true, output: "" }),
                ),
            },
          ],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
        ).pipe(
          Effect.provideService(Console.Console, watchWait(waiter2Waiting) as Console.Console),
          Effect.forkChild,
        );
        yield* Deferred.await(waiter2Waiting);

        // Interrupting a waiting run cleans up its waiter marker cleanly.
        const cancelledWaiting = yield* Deferred.make<void>();
        const cancelledRun = yield* runSteps(
          [{ name: "cancelled", run: () => Effect.succeed({ ok: true, output: "" }) }],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
        ).pipe(
          Effect.provideService(Console.Console, watchWait(cancelledWaiting) as Console.Console),
          Effect.forkChild,
        );
        yield* Deferred.await(cancelledWaiting);
        assert.strictEqual(waiterFiles().length, 3);
        yield* Fiber.interrupt(cancelledRun);
        assert.strictEqual(waiterFiles().length, 2);

        // Releasing holder-1 must NOT let holder-2 jump ahead of waiter-1 and waiter-2.
        yield* Deferred.succeed(releaseHolder1, undefined);
        yield* Deferred.await(holder2Waiting);

        // A latecomer arriving while slot-0 is free still yields to older live waiters.
        const latecomerWaiting = yield* Deferred.make<void>();
        const latecomerRun = yield* runSteps(
          [
            {
              name: "latecomer",
              run: () =>
                Effect.sync(() => {
                  order.push("latecomer");
                  return { ok: true, output: "" };
                }),
            },
          ],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
        ).pipe(
          Effect.provideService(Console.Console, watchWait(latecomerWaiting) as Console.Console),
          Effect.forkChild,
        );
        yield* Deferred.await(latecomerWaiting);

        // Waiter 1 takes the free slot first and removes its waiter marker.
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(waiter1Started);
        assert.deepStrictEqual(order, ["waiter-1"]);
        assert.isFalse(NodeFS.existsSync(waiter1File));

        // A landing-turn run arriving now still outranks all waiting normal runs.
        const landingWaiting = yield* Deferred.make<void>();
        const landingRun = yield* runSteps(
          [
            {
              name: "landing",
              run: () =>
                Effect.sync(() => {
                  order.push("landing");
                  return { ok: true, output: "" };
                }),
            },
          ],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir, landing: true },
        ).pipe(
          Effect.provideService(Console.Console, watchWait(landingWaiting) as Console.Console),
          Effect.forkChild,
        );
        yield* Deferred.await(landingWaiting);

        yield* Deferred.succeed(releaseWaiter1, undefined);
        yield* Fiber.join(waiter1Run);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(landingRun);
        assert.deepStrictEqual(order, ["waiter-1", "landing"]);

        // Normal waiters resume in strict FIFO order: waiter-2 -> holder-2 -> latecomer.
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(waiter2Started);
        assert.deepStrictEqual(order, ["waiter-1", "landing", "waiter-2"]);
        yield* Deferred.succeed(releaseWaiter2, undefined);
        yield* Fiber.join(waiter2Run);

        yield* TestClock.adjust("1 second");
        yield* Deferred.await(holder2Started);
        assert.deepStrictEqual(order, ["waiter-1", "landing", "waiter-2", "holder-2"]);
        yield* Deferred.succeed(releaseHolder2, undefined);
        yield* Fiber.join(holderRun);

        yield* TestClock.adjust("1 second");
        yield* Fiber.join(latecomerRun);
        assert.deepStrictEqual(order, ["waiter-1", "landing", "waiter-2", "holder-2", "latecomer"]);
        assert.deepStrictEqual(waiterFiles(), []);
      }),
  );

  it("limits a test step by the timeout, else the caller's budget, else what a landing gives it", () => {
    const none = Option.none<number>();
    // landing-turn.hardening.test.cjs holds a landing to the same constant.
    assert.strictEqual(testStepTimeoutSeconds(none, none), TURN_MAX_MS / 1000);
    assert.strictEqual(testStepTimeoutSeconds(none, Option.some(1200)), 1200);
    assert.strictEqual(testStepTimeoutSeconds(Option.some(600), Option.some(1200)), 600);
    assert.strictEqual(testStepTimeoutSeconds(Option.some(600), none), 600);
  });

  // @test-input ../AGENTS.md
  // @test-input ../.agents/skills/{ship,upstream-sync}/SKILL.md
  // @test-input ../automations/upstream-sync.md
  // @test-input ../docs/operations/development.md
  it("tells whoever starts a check the caller limit for sequential test steps", () => {
    const guides = [
      new URL("../AGENTS.md", import.meta.url),
      new URL("../.agents/skills/ship/SKILL.md", import.meta.url),
      new URL("../docs/operations/development.md", import.meta.url),
      new URL("../automations/upstream-sync.md", import.meta.url),
      new URL("../.agents/skills/upstream-sync/SKILL.md", import.meta.url),
    ];
    const none = Option.none<number>();
    const source = NodeFS.readFileSync(new URL("./check-changed.ts", import.meta.url), "utf8");
    const steps = source
      .slice(source.indexOf("const scenarios = webScenarioSteps("))
      .match(/\btestStepLimit,/g);
    // Node, scenarios, Vitest and React compiler, before any extra batches.
    expect(steps).toHaveLength(4);
    const needed = (steps!.length * testStepTimeoutSeconds(none, none)) / 60 + 60;
    for (const guide of guides) {
      const text = NodeFS.readFileSync(guide, "utf8").replace(/\s+/g, " ");
      const sync = guide.pathname.includes("upstream-sync");
      const told = [
        ...text.matchAll(
          sync
            ? /`node scripts\/upstream-sync\.ts (?:check|suites [^`]+)`(.{0,80})/g
            : /Run `vp run check:changed`(.{0,80})/g,
        ),
      ];
      expect(told.length, guide.pathname).toBeGreaterThanOrEqual(sync ? 2 : 1);
      for (const [instruction, rest] of told) {
        const minutes = Number(/`timeoutMinutes: (\d+)`/.exec(rest!)?.[1]);
        expect(minutes, `${guide.pathname}: ${instruction}`).toBe(Math.min(720, needed));
      }
    }
  });

  it("gives each node --test batch the test step's time limit", () => {
    const files = Array.from(
      { length: 36 },
      (_, index) => `.github/scripts/case-${index}.test.cjs`,
    );
    const limit = { timeoutSeconds: 10_800, limitSource: "CHECK_CHANGED_TEST_STEP_MAX" };
    const steps = nodeTestSteps(files, limit, () => () => Effect.never);
    assert.deepStrictEqual(
      steps.map(({ name, workers, serial, timeoutSeconds, limitSource }) => ({
        name,
        workers,
        serial,
        timeoutSeconds,
        limitSource,
      })),
      [{ name: "node --test (36 files)", workers: 36, serial: true, ...limit }],
    );
  });

  it.effect("runs web scenarios one step at a time, stops them early, and says which it left", () =>
    Effect.gen(function* () {
      const file = (index: number) => `scripts/scenarios/case-${index}.e2e.ts`;
      const selected = {
        run: [{ file: file(0), reason: "changed" }],
        left: Array.from({ length: 12 }, (_, index) => file(index + 1)),
      };
      const calls: Array<ReadonlyArray<string>> = [];
      const plan = (platform: string, scenarios = selected) =>
        webScenarioSteps(scenarios, platform, { timeoutSeconds: 4300 }, (args) => {
          calls.push(args);
          return Effect.succeed({ ok: true, output: "" });
        });

      const { steps, skipped } = plan("linux");
      assert.deepStrictEqual(skipped, []);
      assert.deepStrictEqual(
        steps.map(({ name, serial, slowTest, timeoutSeconds }) => ({
          name,
          serial,
          slowTest,
          timeoutSeconds,
        })),
        [{ name: "web scenarios (1 files)", serial: true, slowTest: true, timeoutSeconds: 4300 }],
      );
      const listed = selected.left.slice(0, 10).join(", ");
      const result = yield* steps[0]!.run(1, () => {});
      assert.deepStrictEqual(result.note, [
        `${file(0)}: changed`,
        `left to the daily run, past the limit: ${listed} and 2 more`,
      ]);
      assert.deepStrictEqual(
        calls.map((args) => args.at(-1)),
        ["scenarios/case-0.e2e.ts"],
      );

      assert.deepStrictEqual(plan("win32", { ...selected, left: [file(1)] }), {
        steps: [],
        skipped: [`web scenarios skipped on Windows: ${file(0)}, ${file(1)}`],
      });
      assert.deepStrictEqual(plan("win32", { run: [], left: [] }), { steps: [], skipped: [] });
    }),
  );

  it.effect("passes scenarios this system skips, and no other run without a test", () =>
    Effect.gen(function* () {
      const file = "scripts/scenarios/linux-only.e2e.ts";
      const noTests = (reason: string) =>
        ` ERROR  configuration error NO_TESTS (collection)\n${reason}; pass --pass-with-no-tests to allow this\n`;
      const collected = (reasons: string) =>
        noTests(`154 tests were collected but none is runnable: ${reasons}`);
      const skipped = collected(
        "153 file not selected by a positional argument, 1 skipped with test.skip",
      );
      const result = (platform: string, output: string) =>
        webScenarioSteps(
          { run: [{ file, reason: "changed" }], left: [] },
          platform,
          { timeoutSeconds: 4300 },
          () => Effect.succeed({ ok: false, output }),
        ).steps[0]!.run(1, () => {});

      const passed = yield* result("darwin", skipped);
      assert.isTrue(passed.ok);
      assert.deepStrictEqual(passed.note, [
        `${file}: changed`,
        "nothing ran: every selected scenario is skipped on darwin",
      ]);
      // In a terminal the step asks for colors, and e2e puts them between the words it is matched by.
      const colored = skipped
        .replace(
          "NO_TESTS (collection)\n",
          "NO_TESTS\x1b[22m\x1b[2m (collection)\x1b[22m\n\x1b[31m",
        )
        .replace(" to allow this\n", " to allow this\x1b[39m\n");
      assert.notEqual(colored, skipped);
      assert.isTrue((yield* result("darwin", colored)).ok);
      const skippedFirst = collected(
        "1 skipped with test.skip, 153 file not selected by a positional argument",
      );
      assert.isTrue((yield* result("darwin", skippedFirst)).ok);

      // Linux runs every scenario, so one skipped there is a mistake.
      assert.isFalse((yield* result("linux", skipped)).ok);
      for (const output of [
        noTests("no test file matched scenarios/linux-only.e2e.ts"),
        collected("154 file not selected by a positional argument"),
        collected(
          "153 file not selected by a positional argument, 1 declare platforms other than web",
        ),
        skipped.replaceAll("NO_TESTS", "OTHER"),
        "1 failed",
      ]) {
        assert.isFalse((yield* result("darwin", output)).ok, output);
      }
    }),
  );

  it("splits a path list into steps whose arguments fit a Windows command line", () => {
    assert.deepStrictEqual(argumentBatches([], 10), []);
    assert.deepStrictEqual(argumentBatches(["aaaa", "bbbb", "cc", "dddddddddddd", "e"], 10), [
      ["aaaa", "bbbb"],
      ["cc"],
      ["dddddddddddd"],
      ["e"],
    ]);
  });

  it("passes the React Compiler test-name pattern before the coverage test files", () => {
    const tests = [
      "apps/web/src/reactCompilerCoverage.test.ts",
      "apps/mobile/src/reactCompilerCoverage.test.ts",
    ];
    const pattern = Array.from(
      { length: 72 },
      (_, index) => `compiles apps/web/src/components/Changed${index}\\.tsx$`,
    ).join("|");
    assert.deepStrictEqual(compilerCoverageArgs(tests, pattern), [
      "test",
      "run",
      "--maxWorkers",
      "1",
      "-t",
      pattern,
      ...tests,
    ]);
  });

  it("names each changed file once, by the tree or, where the tree hides it, by its bytes", () => {
    const before = new Map([
      ["crlf.ts", "lf digest"],
      ["new.ts", ""],
    ]);
    const after = new Map([
      ["crlf.ts", "crlf digest"],
      ["new.ts", "new digest"],
    ]);
    const paths = changedPaths([{ status: "A", path: "new.ts" }], before, after);
    assert.deepStrictEqual(paths, [
      "A\tnew.ts",
      "M\tcrlf.ts (bytes on disk only, such as line endings)",
    ]);
    const many = Array.from({ length: 22 }, (_, index) => `A\tfile-${index}.ts`);
    const message = changedWhileCheckingMessage(many);
    assert.include(message, "A\tfile-19.ts");
    assert.notInclude(message, "A\tfile-20.ts");
    assert.include(message, "and 2 more");
  });

  it("runs the .github/scripts node:test files with node --test, not vitest", () => {
    assert.deepStrictEqual(
      splitTests([
        "apps/server/src/ws.test.ts",
        ".github/scripts/ci-changes.test.cjs",
        ".github\\scripts\\thread-transfer-report.test.cjs",
        "scripts/check-changed.test.ts",
      ]),
      {
        vitestTests: ["apps/server/src/ws.test.ts", "scripts/check-changed.test.ts"],
        nodeTests: [
          ".github/scripts/ci-changes.test.cjs",
          ".github\\scripts\\thread-transfer-report.test.cjs",
        ],
      },
    );
  });

  type GitReply = {
    readonly exitCode: Effect.Effect<ChildProcessSpawner.ExitCode>;
    readonly stdout?: string;
    readonly stderr?: string;
  };
  const fakeGit = (reply: (args: ReadonlyArray<string>) => GitReply) =>
    ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const args = ChildProcess.isStandardCommand(command) ? command.args : [];
        const literalArgs = args.map((arg) => {
          if (typeof arg !== "string")
            throw new Error("The Git test double expects literal arguments");
          return arg;
        });
        const { exitCode, stdout = "", stderr = "" } = reply(literalArgs);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode,
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.encodeText(Stream.make(stdout)),
          stderr: Stream.encodeText(Stream.make(stderr)),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
  const exited = (code: number) => Effect.succeed(ChildProcessSpawner.ExitCode(code));

  it.effect("fails instead of returning an empty file list when git exits nonzero", () =>
    Effect.gen(function* () {
      const listed = yield* gitLines("/repo", ["ls-files"]).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          fakeGit(() => ({ exitCode: exited(0), stdout: "a.ts\nb.ts\n" })),
        ),
      );
      assert.deepStrictEqual(listed, ["a.ts", "b.ts"]);
      const error = yield* gitLines("/repo", ["ls-files"]).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          fakeGit(() => ({ exitCode: exited(128), stderr: "fatal: index file corrupt" })),
        ),
        Effect.flip,
      );
      assert.strictEqual(
        error,
        "check:changed: git ls-files exited with 128: fatal: index file corrupt",
      );
    }),
  );

  it.effect("fails a git call that runs past its time limit", () =>
    Effect.gen(function* () {
      const listing = yield* gitLines("/repo", ["ls-files", "--others"]).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          fakeGit(() => ({ exitCode: Effect.never })),
        ),
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust(GIT_TIMEOUT);
      assert.strictEqual(
        yield* Fiber.join(listing),
        `check:changed: git ls-files --others did not finish within ${GIT_TIMEOUT}`,
      );
    }),
  );

  // Each walk of a Windows process tree spawns the Windows job host, which adds overhead on a loaded machine, and
  // a run makes many git calls, one after another.
  it.effect("walks the tree of each step on Windows, and of no git call that exited", () =>
    Effect.gen(function* () {
      const spawned: Array<string> = [];
      const fake = fakeGit(() => ({ exitCode: exited(0), stdout: "a.ts\n" }));
      const job: WindowsJob = {
        host: "job-host.exe",
        name: "Global\\CodeShip.Job.fake",
        child: { pid: 1, created: "134395200001234567" },
      };
      const spawner = runSpawner(
        markWindowsJobSpawner(
          ChildProcessSpawner.make((command) => {
            const name = ChildProcess.isStandardCommand(command) ? command.command : undefined;
            if (name !== undefined) spawned.push(name);
            return fake.spawn(command).pipe(
              Effect.tap((handle) =>
                Effect.sync(() => {
                  if (name !== job.host) attachWindowsJob(handle, job);
                }),
              ),
            );
          }),
        ),
        "win32",
      );
      const listed = yield* gitLines("/repo", ["ls-files"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.deepStrictEqual(listed, ["a.ts"]);
      assert.deepStrictEqual(spawned, ["git"]);
      yield* spawnVp(spawner, "win32", ["lint"], "/repo", {}, () => {});
      assert.deepStrictEqual(spawned, ["git", process.execPath, job.host]);
    }),
  );

  it("sets TMPDIR, TEMP, TMP and overwrites existing case variants", () => {
    assert.deepStrictEqual(
      tempDirEnv("/isolated/tmp", { PATH: "/bin", Temp: "C:\\Temp", tmp: "/old" }),
      {
        TMPDIR: "/isolated/tmp",
        TEMP: "/isolated/tmp",
        TMP: "/isolated/tmp",
        Temp: "/isolated/tmp",
        tmp: "/isolated/tmp",
      },
    );
  });

  it.effect(
    "silences expected teardown codes and warns on unexpected ones when releasing a scoped temp dir",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cases: ReadonlyArray<{
          readonly code: string;
          readonly platform: NodeJS.Platform;
          readonly expectWarning: boolean;
        }> = [
          { code: "EBUSY", platform: "linux", expectWarning: false },
          { code: "ENOTEMPTY", platform: "linux", expectWarning: false },
          { code: "EPERM", platform: "win32", expectWarning: false },
          { code: "EPERM", platform: "linux", expectWarning: true },
          { code: "EACCES", platform: "linux", expectWarning: true },
        ];
        for (const { code, platform, expectWarning } of cases) {
          let created = "";
          const warnings: Array<string> = [];
          const realRm = NodeFSP.rm;
          try {
            using rmSpy = vi.spyOn(NodeFSP, "rm").mockImplementation(async (target, options) => {
              if (target === created) {
                throw Object.assign(new Error(`simulated ${code}`), { code });
              }
              return realRm(target, options);
            });
            const value = yield* Effect.scoped(
              Effect.gen(function* () {
                created = yield* makeScopedTempDir(fs, "t3-ccs-", platform);
                return "ok";
              }),
            ).pipe(
              Effect.provideService(Console.Console, {
                ...globalThis.console,
                warn: (...args: ReadonlyArray<unknown>) => void warnings.push(args.join(" ")),
              } as Console.Console),
            );
            assert.strictEqual(value, "ok");
            assert.isTrue(rmSpy.mock.calls.some(([target]) => target === created));
            assert.strictEqual(
              warnings.some((line) => line.includes(`simulated ${code}`)),
              expectWarning,
            );
          } finally {
            if (created) NodeFS.rmSync(created, { recursive: true, force: true });
          }
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(isWindowsHost)("lets a file in a temp dir under /tmp keep a setgid bit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const platform = isLinuxHost ? "linux" : "darwin";
      const file = NodePath.join(
        yield* makeScopedTempDir(fs, "t3-ccs-", platform, "/tmp"),
        "group-file",
      );
      NodeFS.writeFileSync(file, "");

      NodeFS.chmodSync(file, 0o2644);

      const { gid, mode } = NodeFS.statSync(file);
      assert.strictEqual(mode & 0o7777, 0o2644);
      // An account that is in /tmp's group keeps the bit even in a folder of that group. Linux has no
      // folder to correct: a file there takes the group the session runs in.
      if (!isLinuxHost) assert.strictEqual(gid, NodeOS.userInfo().gid);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([0, 1])(
    "isolates TMPDIR/TEMP/TMP for a step and removes leaked files after exit code %s",
    (exitCode) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let seenEnv: NonNullable<ChildProcess.StandardCommand["options"]["env"]> = {};
        let seenTmpDir = "";
        let existedDuringChild = false;
        const fakeSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (!ChildProcess.isStandardCommand(command)) {
              assert.fail("expected standard command");
            }
            seenEnv = command.options.env ?? {};
            const dir = seenEnv.TMPDIR;
            if (typeof dir !== "string") {
              assert.fail("expected TMPDIR string");
            }
            seenTmpDir = dir;
            existedDuringChild = NodeFS.existsSync(dir);
            NodeFS.mkdirSync(NodePath.join(dir, "leaked-subdir"), { recursive: true });
            NodeFS.writeFileSync(NodePath.join(dir, "leaked-subdir", "artifact.tmp"), "leaked");
            return yield* fakeGit(() => ({ exitCode: exited(exitCode), stdout: "done\n" })).spawn(
              command,
            );
          }),
        );
        const result = yield* spawnVpIsolated(
          fs,
          fakeSpawner,
          "linux",
          ["exec", "node", "--test"],
          "/repo",
          {},
          () => {},
        );
        assert.strictEqual(result.ok, exitCode === 0);
        assert.isTrue(existedDuringChild);
        assert.strictEqual(seenEnv.TMPDIR, seenEnv.TEMP);
        assert.strictEqual(seenEnv.TMPDIR, seenEnv.TMP);
        assert.include(NodePath.basename(seenTmpDir), "t3-ccs-");
        assert.isFalse(NodeFS.existsSync(seenTmpDir));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "asks the tools for plain output, dropping an inherited FORCE_COLOR, when output is piped",
    () =>
      Effect.gen(function* () {
        const envs: Array<ChildProcess.CommandOptions["env"]> = [];
        const fake = fakeGit(() => ({ exitCode: exited(0) }));
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) envs.push(command.options.env);
          return fake.spawn(command);
        });
        // A terminal's stdout takes isTTY from its prototype; a pipe has none.
        const own = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (own) Object.defineProperty(process.stdout, "isTTY", own);
            else Reflect.deleteProperty(process.stdout, "isTTY");
          }),
        );
        for (const isTTY of [true, false]) {
          Object.defineProperty(process.stdout, "isTTY", { value: isTTY, configurable: true });
          yield* spawnVp(spawner, "linux", ["lint"], "/repo", { STEP: "lint" }, () => {});
        }
        const withoutControlEnv = envs.map((env) =>
          Object.fromEntries(
            Object.entries(env ?? {}).filter(
              ([key]) => !RUN_SCOPED_ENV.includes(key.toUpperCase()),
            ),
          ),
        );
        assert.deepStrictEqual(withoutControlEnv, [
          { FORCE_COLOR: "1", STEP: "lint" },
          { NO_COLOR: "1", FORCE_COLOR: undefined, STEP: "lint" },
        ]);
      }),
  );

  // A git that exits while a process it started holds its output never reaches the end of that
  // output, so the call fails at its time limit. Its pipes then stop holding the event loop, or they
  // would keep check:changed from exiting until that process ends (the patch of
  // @effect/platform-node-shared).
  it.effect("lets the run exit while a process git started still holds its output", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-held-git-"));
    const fakeGitScript = writeHolderStarter(dir, "setInterval(() => {}, 1 << 30)");
    return Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const gitExited = yield* Deferred.make<void>();
      const pipesBefore = openPipes();
      const listing = yield* gitLines(dir, ["ls-files"]).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            spawner
              .spawn(
                ChildProcess.make(process.execPath, [fakeGitScript], {
                  ...(ChildProcess.isStandardCommand(command) ? command.options : {}),
                  stdin: "ignore",
                }),
              )
              .pipe(
                Effect.tap((handle) =>
                  Effect.forkScoped(
                    handle.exitCode.pipe(Effect.andThen(Deferred.succeed(gitExited, undefined))),
                  ),
                ),
              ),
          ),
        ),
        Effect.flip,
        Effect.forkChild,
      );
      // The fake git has started the holder once it has exited.
      yield* Deferred.await(gitExited);
      yield* TestClock.adjust(GIT_TIMEOUT);
      assert.strictEqual(
        yield* Fiber.join(listing),
        `check:changed: git ls-files did not finish within ${GIT_TIMEOUT}`,
      );
      // Still open, since the holder keeps their other ends, but no longer holding the event loop.
      assert.strictEqual(openPipes(), pipesBefore);
    }).pipe(Effect.provide(NodeServices.layer), Effect.ensuring(Effect.sync(() => removeDir(dir))));
  });

  // A process a caller unrefs may outlive its scope, and its pipes then stop holding the event loop
  // as well, or they would keep this process from exiting until that one ends.
  it.effect("lets the run exit while a process it unrefs outlives its scope", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-unrefed-"));
    const hold = NodePath.join(dir, "hold");
    NodeFS.writeFileSync(hold, "");
    return Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const pipesBefore = openPipes();
      const pid = yield* Effect.scoped(
        spawner
          .spawn(
            ChildProcess.make(
              process.execPath,
              ["-e", whileHeld(hold, "setInterval(() => {}, 1 << 30)")],
              { stdin: "ignore" },
            ),
          )
          .pipe(
            Effect.tap((handle) => handle.unref),
            Effect.map((handle) => handle.pid),
          ),
      );
      // The scope closed while the process still runs, and left it running.
      assert.deepStrictEqual(probeProcess(pid), { state: "alive" });
      assert.strictEqual(openPipes(), pipesBefore);
    }).pipe(Effect.provide(NodeServices.layer), Effect.ensuring(Effect.sync(() => removeDir(dir))));
  });

  // An ACP terminal reads its process's output after the scope that owns the process has closed,
  // until the output ends, so the patch must not cut off what a process it started writes later.
  // The reader runs in a process of its own: in this one the test runner keeps the event loop
  // running, which would hide a pipe that lets the reader's process exit before the output ends.
  it("keeps a process's output for its reader after the process's scope closes", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-late-output-"));
    const go = NodePath.join(dir, "go");
    // The holder writes once the reader's process creates go, and then ends, which ends the output.
    const starter = writeHolderStarter(
      dir,
      `const fs = require("node:fs"); const poll = setInterval(() => { if (fs.existsSync(${JSON.stringify(go)})) { clearInterval(poll); process.stdout.write("late"); } }, 20);`,
      "early ",
    );
    const reader = [
      'import * as NodeFS from "node:fs";',
      'import * as NodeServices from "@effect/platform-node/NodeServices";',
      'import * as Effect from "effect/Effect";',
      'import * as Exit from "effect/Exit";',
      'import * as Fiber from "effect/Fiber";',
      'import * as Scope from "effect/Scope";',
      'import * as Stream from "effect/Stream";',
      'import { ChildProcess, ChildProcessSpawner } from "effect/process";',
      "const output = await Effect.gen(function* () {",
      "  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;",
      "  const scope = yield* Scope.make();",
      `  const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [${JSON.stringify(starter)}])).pipe(Effect.provideService(Scope.Scope, scope));`,
      "  const reading = yield* handle.stdout.pipe(Stream.decodeText(), Stream.mkString, Effect.forkDetach);",
      "  yield* handle.exitCode;",
      "  yield* Scope.close(scope, Exit.void);",
      `  NodeFS.writeFileSync(${JSON.stringify(go)}, "");`,
      "  return yield* Fiber.join(reading);",
      "}).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);",
      "process.stdout.write(output);",
    ].join("\n");
    try {
      // From this folder, whose node_modules the reader's imports resolve in. A pipe that let the
      // reader's process exit first ends it with its await unsettled, exit code 13, which rejects.
      const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
        process.execPath,
        ["--input-type=module", "-e", reader],
        { cwd: import.meta.dirname, windowsHide: true },
      );
      assert.strictEqual(stdout, "early late");
    } finally {
      removeDir(dir);
    }
  });

  // The git subcommand a fake git was asked for, and the revision it names last.
  const gitCall = (args: ReadonlyArray<string>) =>
    `${args.find((arg) => /^[a-z][a-z-]*$/.test(arg))} ${args.at(-1)}`;
  const ORIGIN = "refs/remotes/origin/main";
  const UPSTREAM = "refs/remotes/upstream/main";
  // comparisonBase resolves HEAD once, and compares every candidate with that commit.
  const HEAD_COMMIT = "decade";
  const withHead = (reply: (args: ReadonlyArray<string>) => GitReply) =>
    fakeGit((args) =>
      args.at(-1) === "HEAD^{commit}"
        ? { exitCode: exited(0), stdout: `${HEAD_COMMIT}\n` }
        : reply(args),
    );

  // A ref that does not exist (rev-parse exits 1) or shares no history with HEAD (merge-base exits
  // 1) rules a candidate out, and the comparison goes no further with it.
  it.effect.each([
    {
      call: "rev-parse",
      upstream: 0,
      outcome: "compares against upstream/main",
      calls: [`rev-parse ${ORIGIN}`, `rev-parse ${UPSTREAM}`, `merge-base ${UPSTREAM}`],
    },
    {
      call: "merge-base",
      upstream: 0,
      outcome: "compares against upstream/main",
      calls: [
        `rev-parse ${ORIGIN}`,
        `merge-base ${ORIGIN}`,
        `rev-parse ${UPSTREAM}`,
        `merge-base ${UPSTREAM}`,
      ],
    },
    {
      call: "merge-base",
      upstream: 1,
      outcome: "fails once no candidate is left",
      calls: [
        `rev-parse ${ORIGIN}`,
        `merge-base ${ORIGIN}`,
        `rev-parse ${UPSTREAM}`,
        `merge-base ${UPSTREAM}`,
      ],
    },
  ])("$call exit 1 rules origin/main out and $outcome", ({ call, upstream, calls }) =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const comparing = comparisonBase("/repo", Option.none()).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          withHead((args) => {
            if (args.includes("remote")) {
              return { exitCode: exited(0), stdout: "origin\nupstream\n" };
            }
            asked.push(gitCall(args));
            if (args.includes("rev-list")) return { exitCode: exited(0), stdout: "2\n" };
            // Only the call under test fails: for origin/main, and for upstream/main as `upstream` says.
            const code = !args.includes(call) ? 0 : args.at(-1) === ORIGIN ? 1 : upstream;
            return { exitCode: exited(code), stdout: code === 0 ? "c0ffee\n" : "" };
          }),
        ),
      );
      if (upstream === 0) {
        assert.deepStrictEqual(yield* comparing, {
          ref: "upstream/main",
          base: "c0ffee",
          ahead: 2,
        });
        assert.deepStrictEqual(asked, [...calls, `rev-list c0ffee..${HEAD_COMMIT}`]);
      } else {
        assert.strictEqual(
          yield* Effect.flip(comparing),
          "check:changed: no merge base with origin/main, upstream/main. Run git fetch or pass a ref.",
        );
        assert.deepStrictEqual(asked, calls);
      }
    }),
  );

  // A ref to a commit this clone lacks exists for rev-parse, but merge-base cannot read it, which
  // `git fetch` repairs; skipping it would compare against another main without a word.
  it.effect("fails with git's message when merge-base cannot read a ref that exists", () =>
    Effect.gen(function* () {
      const error = yield* comparisonBase("/repo", Option.none()).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          withHead((args) => {
            if (args.includes("remote")) {
              return { exitCode: exited(0), stdout: "origin\nupstream\n" };
            }
            if (args.includes("merge-base") && args.at(-1) === ORIGIN) {
              return {
                exitCode: exited(128),
                stderr: `fatal: Not a valid commit name ${ORIGIN}\n`,
              };
            }
            return { exitCode: exited(0), stdout: args.includes("rev-list") ? "1\n" : "c0ffee\n" };
          }),
        ),
        Effect.flip,
      );
      assert.strictEqual(
        error,
        `check:changed: git merge-base ${HEAD_COMMIT} ${ORIGIN} exited with 128: fatal: Not a valid commit name ${ORIGIN}`,
      );
    }),
  );

  // With no ref, upstream/main merges fine, so a comparison that read the stuck call as a
  // missing ref would pass instead of failing.
  it.effect.each([
    // An explicit ref is compared as the commit it names.
    { against: "an explicit ref", ref: Option.some("origin/main"), rev: "c0ffee" },
    { against: "the closest remote main", ref: Option.none(), rev: "refs/remotes/origin/main" },
  ])("fails when merge-base against $against runs past its time limit", ({ ref, rev }) =>
    Effect.gen(function* () {
      const stuck = yield* Deferred.make<void>();
      const comparing = yield* comparisonBase("/repo", ref).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          withHead((args) => {
            if (args.includes("remote")) {
              return { exitCode: exited(0), stdout: "origin\nupstream\n" };
            }
            if (args.includes("merge-base") && args.at(-1) === rev) {
              return {
                exitCode: Deferred.succeed(stuck, undefined).pipe(Effect.andThen(Effect.never)),
              };
            }
            return { exitCode: exited(0), stdout: args.includes("rev-list") ? "1\n" : "c0ffee\n" };
          }),
        ),
        Effect.flip,
        Effect.forkChild,
      );
      // The clock moves only once the stuck call runs, so its time limit has started.
      yield* Deferred.await(stuck);
      yield* TestClock.adjust(GIT_TIMEOUT);
      assert.strictEqual(
        yield* Fiber.join(comparing),
        `check:changed: git merge-base ${HEAD_COMMIT} ${rev} did not finish within ${GIT_TIMEOUT}`,
      );
    }),
  );

  // On Windows the spawner ends the process through Node's handle, which a process cannot ignore.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "kills a git that ignores SIGTERM once its time limit has passed",
    () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-stuck-git-"));
      // The fake git writes to the FIFO once it ignores SIGTERM, so the clock moves only after that.
      const fifo = NodePath.join(dir, "started");
      NodeChildProcess.execFileSync("mkfifo", [fifo]);
      // It runs until the test removes dir, if the spawner never kills it.
      const gitScript = NodePath.join(dir, "git");
      NodeFS.writeFileSync(
        gitScript,
        `#!/bin/sh\ntrap '' TERM\nexec 3>'${fifo}'\necho >&3\nwhile [ -e '${gitScript}' ]; do sleep 1; done\n`,
        { mode: 0o755 },
      );
      // Read and write, so the open needs no writer and does not block, and the socket's destroy ends
      // the read whether or not the fake git ever opens the FIFO.
      const started = new NodeNet.Socket({
        fd: NodeFS.openSync(fifo, NodeFS.constants.O_RDWR | NodeFS.constants.O_NONBLOCK),
        readable: true,
        writable: false,
      });
      const ignoresTerm = new Promise<void>((resolve) => started.once("data", () => resolve()));
      let leader = 0;
      return Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const listing = yield* gitLines(dir, ["ls-files"]).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) =>
              spawner
                .spawn(
                  ChildProcess.setEnv(command, {
                    ...env,
                    PATH: `${dir}${NodePath.delimiter}${process.env.PATH}`,
                  }),
                )
                .pipe(Effect.tap((handle) => Effect.sync(() => (leader = handle.pid)))),
            ),
          ),
          Effect.flip,
          Effect.forkChild,
        );
        // A fake git that fails before it opens the FIFO, such as one a noexec temp folder keeps from
        // running, ends the listing instead.
        yield* Effect.raceFirst(
          Effect.promise(() => ignoresTerm),
          Fiber.join(listing).pipe(
            Effect.flatMap((error) =>
              Effect.die(`the fake git ended before it ignored SIGTERM: ${String(error)}`),
            ),
          ),
        );
        yield* TestClock.adjust(GIT_TIMEOUT);
        assert.strictEqual(
          yield* Fiber.join(listing),
          `check:changed: git ls-files did not finish within ${GIT_TIMEOUT}`,
        );
        assert.deepStrictEqual(probeProcess(leader), { state: "gone", code: "ESRCH" });
      }).pipe(
        Effect.provide(NodeServices.layer),
        Effect.ensuring(
          Effect.sync(() => {
            started.destroy();
            removeDir(dir);
          }),
        ),
      );
    },
  );

  // A provider's replay suite reaches its adapter through the adapter's testkit
  // and the fixture index, which is how 40b1b72673 broke one unseen. A service's
  // own tests reach it through the service.
  const reachSources: Record<string, string> = {
    "server/Adapter.ts": "export const run = 1;\n",
    "server/Adapter.testkit.ts": 'import { run } from "./Adapter.ts";\n',
    "server/testkit/fixtures/index.ts": [
      'import "../../Adapter.testkit.ts";',
      'export const transcript = new URL("./case/transcript.ndjson", import.meta.url);',
    ].join("\n"),
    "server/testkit/fixtures/case/transcript.ndjson": "{}\n",
    "server/testkit/Replay.integration.test.ts":
      'import { transcript } from "./fixtures/index.ts";\n',
    "server/Service.ts": 'import { run } from "./Adapter.ts";\n',
    "server/Service.test.ts": 'import { service } from "./Service.ts";\n',
    "core/src/failure.ts": "export const code = 1;\n",
    "core/src/index.ts":
      '// Public API.\nexport * from "./failure.ts";\nexport { type A } from "./a.ts";\n',
    "server/Failure.test.ts": 'import { code } from "@t3/core/failure";\n',
    "server/Barrel.test.ts": 'import { code } from "@t3/core";\n',
    "server/Token.ts": "export const token = 1;\n",
    "server/caf\u00e9.ts": 'import { token } from "./Token.ts";\n',
    "server/cafe\u0301.test.ts": "",
    "server/R\u00e9sum\u00e9.ts": "export const resume = 1;\n",
    "server/Reader.test.ts": 'import { resume } from "./Re\u0301sume\u0301.ts";\n',
    "server/FOO.js": "export const foo = 1;\n",
    "server/foo.ts": "export const foo = 2;\n",
    "server/Loader.test.ts": 'import { foo } from "./foo.js";\n',
    "server/caf\u00e9-\u0131.ts": "export const dotless = 1;\n",
    "server/caf\u00e9-i.ts": "export const dotted = 1;\n",
    "server/Menu.test.ts": 'import { dotted } from "./cafe\u0301-i.ts";\n',
    "server/Clock.ts": "export const clock = 1;\n",
    "server/Lib/timer.ts": 'import { clock } from "../Clock.ts";\n',
    "server/lib/timer.test.ts": "",
    "server/testkit/child.ts": "process.exit(0);\n",
    "server/testkit/start.ts": 'spawn(NodePath.join(import.meta.dirname, "child.ts"));\n',
    "server/testkit/legacy.cjs": 'fork(path.join(__dirname, "child.ts"));\n',
    "server/Start.test.ts": 'import { start } from "./testkit/start.ts";\n',
    "server/Legacy.test.ts": 'import { start } from "./testkit/legacy.cjs";\n',
    "server/plugins/index.ts": "export const plugins = [];\n",
    "server/Plugins.test.ts": 'readdirSync(join(import.meta.dirname, "plugins"));\n',
  };
  it.each([
    ["server/Adapter.ts", ["server/Service.test.ts", "server/testkit/Replay.integration.test.ts"]],
    [
      "server/testkit/fixtures/case/transcript.ndjson",
      ["server/testkit/Replay.integration.test.ts"],
    ],
    ["core/src/failure.ts", ["server/Failure.test.ts"]],
    ["core/src/index.ts", []],
    // Git and the disk can spell an importer and its sibling test in different Unicode forms.
    ["server/Token.ts", ["server/cafe\u0301.test.ts"]],
    // A disk that ignores Unicode form resolves an import Git spells in another.
    ["server/R\u00e9sum\u00e9.ts", ["server/Reader.test.ts"]],
    // A disk that ignores case opens FOO.js for ./foo.js before Vite tries foo.ts.
    ["server/FOO.js", ["server/Loader.test.ts"]],
    ["server/foo.ts", ["server/Loader.test.ts"]],
    // Every file the import's key holds, not the first.
    ["server/caf\u00e9-i.ts", ["server/Menu.test.ts"]],
    ["server/Clock.ts", ["server/lib/timer.test.ts"]],
    // A process starts the file by its path, so nothing imports it.
    ["server/testkit/child.ts", ["server/Legacy.test.ts", "server/Start.test.ts"]],
    // The name of a folder is no reference to its index file.
    ["server/plugins/index.ts", []],
  ])("selects the tests that reach %s", (changed, expected) => {
    assert.deepStrictEqual(
      testsReaching({
        changed: [changed],
        files: new Set(Object.keys(reachSources)),
        packages: [
          {
            name: "@t3/core",
            dir: "core",
            exports: { ".": "./src/index.ts", "./failure": { import: "./src/failure.ts" } },
          },
        ],
        read: (file) => reachSources[file] ?? "",
      }),
      expected,
    );
  });

  it("selects every server test that checks a query plan when a migration changes", () => {
    const persistence = "apps/server/src/persistence";
    const sources: Record<string, string> = {
      [`${persistence}/CodeShipMigrations/114_Index.ts`]: "CREATE INDEX a ON b(c);\n",
      [`${persistence}/Migrations/099_Index.ts`]: "CREATE INDEX d ON b(c);\n",
      [`${persistence}/Migrations/Store/Indexes.ts`]: "CREATE INDEX e ON b(c);\n",
      [`${persistence}/Migrations/099_Index.test.ts`]: "sql`SELECT c FROM b`;\n",
      [`${persistence}/Sqlite.ts`]: "export const open = 1;\n",
      "apps/server/src/store/Store.test.ts": "sql.unsafe(`EXPLAIN QUERY PLAN ${read}`);\n",
      "apps/server/src/store/Rows.test.ts": "sql`SELECT c FROM b`;\n",
    };
    const reaching = (changed: string) =>
      testsReaching({
        changed: [`${persistence}/${changed}`],
        files: new Set(Object.keys(sources)),
        packages: [],
        read: (file) => sources[file] ?? "",
      });
    const planTests = ["apps/server/src/store/Store.test.ts"];
    assert.deepStrictEqual(reaching("CodeShipMigrations/114_Index.ts"), planTests);
    assert.deepStrictEqual(reaching("Migrations/099_Index.ts"), planTests);
    assert.deepStrictEqual(reaching("Migrations/Store/Indexes.ts"), planTests);
    assert.notInclude(reaching("Migrations/099_Index.test.ts"), planTests[0]);
    assert.deepStrictEqual(reaching("Sqlite.ts"), []);
  });

  it("opens the built desktop app only for startup, settlement, and sidebar changes", () => {
    const packages = readWorkspace();
    const launches = (file: string) => decide([file], packages, false).outputs.desktop_launch;
    for (const file of [
      "apps/server/src/orchestration-v2/ThreadSettlementService.ts",
      "apps/server/src/persistence/Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts",
      "apps/web/src/components/sidebar/SidebarThreadRow.tsx",
      "apps/desktop/src/backend/DesktopBackendManager.ts",
      "apps/desktop/src/electron/ElectronProtocol.ts",
      "packages/contracts/src/settings.ts",
      "scripts/fixtures/desktop-launch/statev2.sqlite",
    ]) {
      assert.isTrue(launches(file), file);
    }
    for (const file of [
      "apps/server/src/orchestration-v2/ThreadSettlementService.test.ts",
      "apps/web/src/components/chat/ChatView.tsx",
      "apps/desktop/src/updates/DesktopRemoteUpdates.ts",
      "packages/contracts/src/orchestration.ts",
    ]) {
      assert.isFalse(launches(file), file);
    }
    // A script-only change still builds the app it opens.
    assert.isTrue(decide(["scripts/smoke-desktop-app.ts"], packages, false).outputs.build);
  });

  it("skips runtime importer fan-out for provably erased edits while retaining source readers, type tests, and runtime changes", () => {
    const sources: Record<string, string> = {
      "server/Types.ts":
        "export interface Msg { demandId?: string | null }\nexport const tag = 1;\n",
      "server/Runtime.ts": "export const run = () => 1;\n",
      "server/Consumer.ts": 'import { tag } from "./Types.ts";\nexport const c = tag;\n',
      "server/Consumer.test.ts": 'import { c } from "./Consumer.ts";\n',
      "server/RuntimeConsumer.ts": 'import { run } from "./Runtime.ts";\nexport const r = run();\n',
      "server/RuntimeConsumer.test.ts": 'import { r } from "./RuntimeConsumer.ts";\n',
      "server/DirectImport.test.ts": 'import { tag } from "./Types.ts";\n',
      "server/testkit/typesHelper.ts":
        'import { tag } from "../Types.ts";\nexport const h = tag;\n',
      "server/ViaHelper.test.ts": 'import { h } from "./testkit/typesHelper.ts";\n',
      // Non-import relative path reference (reads source text directly).
      "server/SourceReader.test.ts":
        'const raw = readFileSync(new URL("./Types.ts", import.meta.url), "utf8");\n',
      // Source-reading helper via require.resolve.
      "server/testkit/sourceHelper.ts": 'export const path = require.resolve("../Types.ts");\n',
      "server/ViaSourceHelper.test.ts": 'import { path } from "./testkit/sourceHelper.ts";\n',
      // Production file reading source text directly -> keeps its sibling test.
      "server/Codegen.ts":
        'export const src = readFileSync(new URL("./Types.ts", import.meta.url), "utf8");\n',
      "server/Codegen.test.ts": 'import { src } from "./Codegen.ts";\n',
      // Explicit @test-input glob.
      "scripts/CheckTypes.test.ts": "// @test-input ../server/*.ts\nexport const ok = true;\n",
      // Repo-relative quoted path reference.
      "scripts/QuotedPath.test.ts":
        'const src = readFileSync(join(root, "server/Types.ts"), "utf8");\n',
      // Type-assertion tests (*.test-d.ts and expectTypeOf / assertType).
      "server/TypesContract.test-d.ts": 'import type { Msg } from "./Types.ts";\n',
      "server/AssertTypes.test.ts":
        'import type { Msg } from "./Types.ts";\nexpectTypeOf<Msg>().toBeObject();\n',
      "server/ViaHelperTypes.test.ts":
        'import { h } from "./testkit/typesHelper.ts";\nassertType<number>(h);\n',
    };
    const files = new Set(Object.keys(sources));
    const read = (file: string) => sources[file] ?? "";

    assert.deepStrictEqual(
      testsReaching({
        changed: ["server/Types.ts"],
        files,
        packages: [],
        read,
        erased: new Set(["server/Types.ts"]),
      }),
      [
        "scripts/CheckTypes.test.ts",
        "scripts/QuotedPath.test.ts",
        "server/AssertTypes.test.ts",
        "server/Codegen.test.ts",
        "server/SourceReader.test.ts",
        "server/TypesContract.test-d.ts",
        "server/ViaHelperTypes.test.ts",
        "server/ViaSourceHelper.test.ts",
      ],
    );

    // Runtime-changing sibling file in the same change still gets full runtime importer fan-out.
    assert.deepStrictEqual(
      testsReaching({
        changed: ["server/Types.ts", "server/Runtime.ts"],
        files,
        packages: [],
        read,
        erased: new Set(["server/Types.ts"]),
      }),
      [
        "scripts/CheckTypes.test.ts",
        "scripts/QuotedPath.test.ts",
        "server/AssertTypes.test.ts",
        "server/Codegen.test.ts",
        "server/RuntimeConsumer.test.ts",
        "server/SourceReader.test.ts",
        "server/TypesContract.test-d.ts",
        "server/ViaHelperTypes.test.ts",
        "server/ViaSourceHelper.test.ts",
      ],
    );

    // Without erased proof, full runtime importer fan-out applies.
    assert.includeMembers(
      testsReaching({
        changed: ["server/Types.ts"],
        files,
        packages: [],
        read,
      }),
      ["server/Consumer.test.ts", "server/DirectImport.test.ts", "server/ViaHelper.test.ts"],
    );
  });

  it("formats a concise diagnostic line for provably erased type-only edits", () => {
    assert.isUndefined(formatErasedTypeOnlyMessage([]));
    assert.strictEqual(
      formatErasedTypeOnlyMessage(["b.ts", "a.ts"]),
      "check:changed: skipping runtime importer fan-out for 2 provably erased type-only edits (typecheck, colocated, and source-reading tests kept): a.ts, b.ts",
    );
    assert.strictEqual(
      formatErasedTypeOnlyMessage(["only.ts"]),
      "check:changed: skipping runtime importer fan-out for 1 provably erased type-only edit (typecheck, colocated, and source-reading tests kept): only.ts",
    );
  });

  describe("dependencyChangeFiles", () => {
    const workspace = (patch: string) => `patchedDependencies:\n  dep-a@1.0.0: patches/${patch}\n`;
    const lock = (version: string) =>
      [
        "snapshots:",
        "",
        `  dep-a@${version}:`,
        "    dependencies:",
        "      leaf: 1.0.0",
        "",
        "  dep-b@1.0.0:",
        "    dependencies:",
        "      dep-a: " + version,
        "",
      ].join("\n");
    const sources: Record<string, string> = {
      "app/use.ts": 'import { b } from "dep-b/sub";\n',
      "app/use.test.ts": 'import { x } from "./use.ts";\n',
      "app/other.ts": 'import { y } from "unrelated";\n',
      ".REPOS/vendor/use.ts": 'import { b } from "dep-b/sub";\n',
    };
    const run = (
      changed: Array<string>,
      before: Record<string, string>,
      after: Record<string, string>,
    ) =>
      dependencyChangeFiles({
        changed,
        before: (file) => before[file] ?? "",
        after: (file) => after[file] ?? "",
        files: new Set(Object.keys(sources)),
        read: (file) => sources[file] ?? "",
      });

    it("selects files that import a patched package's dependents when only the patch changes", () => {
      const same = {
        "pnpm-workspace.yaml": workspace("dep-a@1.0.0.patch"),
        "pnpm-lock.yaml": lock("1.0.0"),
      };
      assert.deepStrictEqual(run(["patches/dep-a@1.0.0.patch"], same, same), ["app/use.ts"]);
    });

    it("selects them when a lockfile version changes, and nothing for an unrelated lockfile change", () => {
      const before = { "pnpm-lock.yaml": lock("1.0.0") };
      assert.deepStrictEqual(run(["pnpm-lock.yaml"], before, { "pnpm-lock.yaml": lock("1.0.1") }), [
        "app/use.ts",
      ]);
      assert.deepStrictEqual(run(["pnpm-lock.yaml"], before, before), []);
    });
  });

  it("directTests selects edited tests, adjacent tests, non-module relative path readers, and @test-input guards without module-import fan-out", () => {
    const sources: Record<string, string> = {
      "AGENTS.md": "# guide\n",
      "apps/server/src/auth/SessionStore.ts": "export const store = 1;\n",
      "apps/server/src/auth/SessionStore.test.ts": 'import { store } from "./SessionStore.ts";\n',
      "apps/server/src/auth/OtherEdited.test.ts": "export const edited = 1;\n",
      "apps/server/src/environment/ServerEnvironment.ts": "export const env = 1;\n",
      "apps/server/src/environment/ServerEnvironment.test.ts":
        'import { env } from "./ServerEnvironment.ts";\n',
      "apps/server/src/provider/agentContextBudget.json": '{"agentsMdBytes": 1}\n',
      "apps/server/src/provider/AgentContextBudget.test.ts": [
        'import { ServerEnvironment } from "../environment/ServerEnvironment.ts";',
        'import budget from "./agentContextBudget.json" with { type: "json" };',
        'const p = new URL("../../../../AGENTS.md", import.meta.url);',
      ].join("\n"),
      "apps/server/src/mcp/McpHttpServer.test.ts":
        'import { ServerEnvironment } from "../environment/ServerEnvironment.ts";\n',
      "apps/server/src/docs/GlobGuard.test.ts":
        "// @test-input ../../../../docs/*.md\nexport const guard = 1;\n",
      "docs/guide.md": "# guide\n",
    };
    const files = new Set(Object.keys(sources));
    const read = (file: string) => sources[file] ?? "";

    assert.deepStrictEqual(
      directTests({
        changed: [
          "AGENTS.md",
          "apps/server/src/auth/SessionStore.ts",
          "apps/server/src/auth/OtherEdited.test.ts",
          "apps/server/src/environment/ServerEnvironment.ts",
          "docs/guide.md",
        ],
        files,
        packages: [],
        read,
      }),
      [
        "apps/server/src/auth/OtherEdited.test.ts",
        "apps/server/src/auth/SessionStore.test.ts",
        "apps/server/src/docs/GlobGuard.test.ts",
        "apps/server/src/environment/ServerEnvironment.test.ts",
        "apps/server/src/provider/AgentContextBudget.test.ts",
      ],
    );

    // Editing a non-code JSON fixture imported relatively prioritizes its test, while editing only
    // ServerEnvironment.ts does not mark unrelated module importers (including AgentContextBudget).
    assert.deepStrictEqual(
      directTests({
        changed: ["apps/server/src/provider/agentContextBudget.json"],
        files,
        packages: [],
        read,
      }),
      ["apps/server/src/provider/AgentContextBudget.test.ts"],
    );
    assert.deepStrictEqual(
      directTests({
        changed: ["apps/server/src/environment/ServerEnvironment.ts"],
        files,
        packages: [],
        read,
      }),
      ["apps/server/src/environment/ServerEnvironment.test.ts"],
    );
  });

  it.each([
    "infra/task-cache/scripts/install.ts",
    "infra/tool/scripts/added.mts",
    ".github/scripts/added.cjs",
    "tools/added.ts",
    "removed.ts",
    "package.json",
    "apps/server/package.json",
    "apps/mobile/package.json",
    "infra/task-cache/package.json",
    "packages/source-control-github/package.json",
  ])("selects the repository command guard when %s changes", (changed) => {
    const test = "scripts/command-arguments.test.ts";
    const sources = new Map([
      [test, NodeFS.readFileSync(new URL("./command-arguments.test.ts", import.meta.url), "utf8")],
      ...(changed === "removed.ts" ? [] : [[changed, "export const command = 1;"] as const]),
    ]);
    assert.deepStrictEqual(
      testsReaching({
        changed: [changed],
        files: new Set(sources.keys()),
        packages: [],
        read: (file) => sources.get(file) ?? "",
      }),
      [test],
    );
  });

  it.each([
    ["scripts/worktree-release-suites.test.ts", "apps/server/src/added.test.ts"],
    ["scripts/worktree-release-suites.test.ts", "apps/web/src/added.spec.tsx"],
    ["scripts/worktree-release-suites.test.ts", ".github/scripts/added.test.mjs"],
    ["scripts/worktree-release-suites.test.ts", "scripts/.test.ts"],
    ["scripts/worktree-release-suites.test.ts", "scripts/..hidden/added.test.ts"],
    ["scripts/worktree-release-suites.test.ts", "scripts/**/added.test.ts"],
    ["scripts/testkit-names.test.ts", "scripts/added.testkit.ts"],
    ["scripts/testkit-names.test.ts", ".github/scripts/added.TESTKIT.cjs"],
    ["scripts/testkit-names.test.ts", "scripts/.testkit.ts"],
    ["scripts/testkit-names.test.ts", "scripts/..hidden/addedTestKit.ts"],
    ["scripts/machine-bash-tests.test.ts", "packages/shared/src/added.ts"],
    ["scripts/machine-bash-tests.test.ts", "apps/desktop/scripts/added.test.mjs"],
    ["scripts/machine-bash-tests.test.ts", ".github/scripts/added.cjs"],
    ["scripts/machine-bash-tests.test.ts", "packages/shared/package.json"],
  ])("selects %s when a file it lists, %s, is added or deleted", (reader, changed) => {
    const select = (files: ReadonlyArray<string>) =>
      testsReaching({
        changed: [changed],
        files: new Set(files),
        packages: [],
        read: () => "",
      }).filter((test) => test !== changed);
    assert.deepStrictEqual([select([reader, changed]), select([reader])], [[reader], [reader]]);
  });

  it.each([
    ["scripts/worktree-release-suites.test.ts", "apps/server/src/added.ts"],
    ["scripts/worktree-release-suites.test.ts", ".repos/vendor/added.test.ts"],
    ["scripts/testkit-names.test.ts", "scripts/added.testkit.md"],
    ["scripts/testkit-names.test.ts", "scripts/added.testkit.test.ts"],
    ["scripts/testkit-names.test.ts", ".repos/vendor/added.testkit.ts"],
    ["scripts/machine-bash-tests.test.ts", "docs/added.md"],
    ["scripts/machine-bash-tests.test.ts", ".repos/vendor/added.ts"],
  ])("does not select %s for %s, which it does not list", (reader, changed) => {
    assert.notInclude(
      testsReaching({
        changed: [changed],
        files: new Set([reader, changed]),
        packages: [],
        read: () => "",
      }),
      reader,
    );
  });

  it.each([
    ["./**/*.ts", "server/src/vcs/trace.ts", true],
    ["./**/*.ts", "server/src/vcs/.trace.ts", true],
    ["./**/*.ts", "server/src/.vcs/.git/trace.ts", true],
    ["./**/*.ts", "server/src/..vcs/trace.ts", true],
    ["./**/*.ts", "server/src/vcs/.ts", true],
    ["../../.github/**", ".github/scripts/.added.cjs", true],
    ["../../{.github,docs}/**", ".github/scripts/.added.cjs", true],
    ["../.env", "server/.env", true],
    ["./vcs/trace{.ts,.tsx}", "server/src/vcs/trace.ts", true],
    ["./vcs/{trace,.trace}{.ts,.tsx}", "server/src/vcs/.trace.tsx", true],
    ["./{**/.trace,index}.ts", "server/src/vcs/git/.trace.ts", true],
    ["../[.]env", "server/.env", true],
    ["../?env", "server/.env", true],
    ["../../#fixtures/*.ts", "#fixtures/.trace.ts", true],
    ["../../!(docs)/**/*.md", ".github/readme.md", true],
    ["./vcs\\*.ts", "server/src/vcs/.trace.ts", true],
    ["./!(!(generated)@([._-]debug|[._-]dev).ts)", "server/src/trace.dev.ts", true],
    ["./.vcs/!(!(generated)@([._-]debug|[._-]dev).ts)", "server/src/.vcs/trace.dev.ts", true],
    ["./!(generated)@([._-]debug|[._-]dev).ts", "server/src/trace.dev.ts", true],
    ["./!(generated)@([._-]debug|[._-]dev).ts", "server/src/.trace.dev.ts", true],
    ["./**/*.ts", "server/src/vcs/.trace.md", false],
    ["./**/*.ts", "server/.trace.ts", false],
    ["../.env", "server/env", false],
    ["../.env", "server/_.env", false],
    ["./vcs/trace{.ts,.tsx}", "server/src/vcs/trace.tsx.md", false],
    ["../../!(docs)/**/*.md", "server/src/vcs/trace.ts", false],
    ["../../!(docs)/**/*.md", "docs/readme.md", false],
  ])("a test that declares %s is selected when %s is added or deleted: %s", (glob, changed, is) => {
    const guard = "server/src/guard.test.ts";
    for (const files of [[guard, changed], [guard]]) {
      const input = {
        changed: [changed],
        files: new Set(files),
        packages: [],
        read: (file: string) => (file === guard ? `// @test-input ${glob}\n` : ""),
      };
      assert.deepStrictEqual(testsReaching(input), is ? [guard] : []);
      assert.deepStrictEqual(directTests(input), is ? [guard] : []);
    }
  });

  it("a declared pattern reads a period as any letter, and keeps what path.matchesGlob matches", () => {
    const pieces = String.raw`a ba / * ** ? ! # \ .. [ab] {a,#} !(a) +(ba|#)`.split(" ");
    const then = (heads: ReadonlyArray<string>) =>
      heads.flatMap((head) => pieces.map((piece) => `${head}${piece}`));
    const upToThree = [pieces, then(pieces), then(then(pieces))].flat();
    const nested = ["!(!(a)@([b#]a|#)a)", "!(a)@([b#]a|#)a"];
    // Each pattern is declared by a test of its own, so one selection asks them all.
    const declared = new Map(
      [...upToThree, "a\\b\\a", "a\\..\\**", ...nested].map((glob, index) => [
        `${index}.test.ts`,
        NodePath.posix.normalize(`./${glob}`),
      ]),
    );
    // Node's matcher holds back only the period. Asked with `b` in the place of each period, it says
    // which names a test that lists the folder reads.
    const period = (text: string) => text.replaceAll("b", ".");
    const names = String.raw`a A # ! aa #a !a a\a a/a #/a !/a a/#/a a/a.ts ba a/ba ba/a aba #baa`;
    for (const name of names.split(" ")) {
      const changed = period(name);
      const input = {
        changed: [changed],
        files: new Set(declared.keys()),
        packages: [],
        read: (file: string) => `// @test-input ./${period(declared.get(file)!)}\n`,
      };
      const matching = [...declared]
        .filter(
          ([, glob]) =>
            NodePath.posix.matchesGlob(name, glob) ||
            NodePath.posix.matchesGlob(changed, period(glob)),
        )
        .map(([file]) => file)
        .sort();
      assert.isNotEmpty(matching, changed);
      assert.deepStrictEqual([...testsReaching(input)].sort(), matching, changed);
      assert.deepStrictEqual([...directTests(input)].sort(), matching, changed);
    }
  });

  it.each([
    "apps/mobile/src/fixtures/package.json",
    ".repos/vendor/package.json",
    ".REPOS/vendor/package.json",
  ])("does not select the repository command guard for %s", (changed) => {
    const guard = "scripts/command-arguments.test.ts";
    assert.deepStrictEqual(
      testsReaching({
        changed: [changed],
        files: new Set([changed, guard]),
        packages: [],
        read: () => "",
      }),
      [],
    );
  });

  it("selects the Git environment guard when only the cleanup helper changes", () => {
    const guard = "packages/shared/src/testing/gitEnv.test.ts";
    const helper = ".github/scripts/landing-turn.env.testkit.cjs";
    assert.include(
      testsReaching({
        changed: [helper],
        files: new Set([guard, helper]),
        packages: [],
        read: (file) => NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8"),
      }),
      guard,
    );
  });

  it("AB#22096: a change to what a landing reads runs no test that only takes a git limit", () => {
    const readers = [
      ".github/scripts/check-changed-receipt.test.cjs",
      "scripts/lib/upstream-sync.test.ts",
    ];
    const limited = [
      "apps/server/src/persistence/Migrations.previousRelease.test.ts",
      "apps/web/src/uiSlotLimits.test.ts",
      "packages/provider-core/src/server/gitTraceReader.test.ts",
    ];
    const history = ".github/scripts/git-history.cjs";
    const limits = ".github/scripts/git-limits.cjs";
    const reaching = (changed: string) =>
      testsReaching({
        changed: [changed],
        files: new Set([
          ...readers,
          ...limited,
          history,
          limits,
          ".github/scripts/check-changed-receipt.cjs",
          "scripts/lib/upstream-sync.ts",
        ]),
        packages: [],
        read: (file) => NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8"),
      });
    assert.deepStrictEqual(reaching(history), readers);
    assert.includeMembers(reaching(limits), limited);
  });

  const admissionStartPathsTest = "apps/server/src/peer/AdmissionStartPaths.test.ts";
  const readAdmissionStartPathsTest = () =>
    NodeFS.readFileSync(
      new URL("../apps/server/src/peer/AdmissionStartPaths.test.ts", import.meta.url),
      "utf8",
    );

  it.each([
    "apps/server/src/ws.ts",
    "apps/server/src/mcp/toolkits/project/handlers.ts",
    "apps/server/src/peer/RepoCapUserRequest.ts",
    "apps/server/src/orchestration-v2/addedStarter.tsx",
  ])("selects AdmissionStartPaths.test.ts when server source %s changes", (changed) => {
    const sources = new Map([
      [admissionStartPathsTest, readAdmissionStartPathsTest()],
      [changed, "export const starter = 1;\n"],
    ]);
    assert.include(
      testsReaching({
        changed: [changed],
        files: new Set(sources.keys()),
        packages: [],
        read: (file) => sources.get(file) ?? "",
      }),
      admissionStartPathsTest,
    );
  });

  it("does not select AdmissionStartPaths.test.ts for files outside apps/server/src", () => {
    const sources = new Map([
      [admissionStartPathsTest, readAdmissionStartPathsTest()],
      ["apps/server/scripts/dev.ts", "export const dev = 1;\n"],
      ["apps/web/src/App.tsx", "export const app = 1;\n"],
    ]);
    assert.notInclude(
      testsReaching({
        changed: ["apps/server/scripts/dev.ts", "apps/web/src/App.tsx"],
        files: new Set(sources.keys()),
        packages: [],
        read: (file) => sources.get(file) ?? "",
      }),
      admissionStartPathsTest,
    );
  });

  it("selects check-changed.test.ts when AdmissionStartPaths.test.ts changes", () => {
    const selfTest = "scripts/check-changed.test.ts";
    const sources = new Map([
      [admissionStartPathsTest, readAdmissionStartPathsTest()],
      [selfTest, NodeFS.readFileSync(new URL("./check-changed.test.ts", import.meta.url), "utf8")],
    ]);
    assert.include(
      testsReaching({
        changed: [admissionStartPathsTest],
        files: new Set(sources.keys()),
        packages: [],
        read: (file) => sources.get(file) ?? "",
      }),
      selfTest,
    );
  });

  // Read from the test configs and from what those files import, so a setup file a config gains, or a module a
  // setup file comes to import, that RUNS_EVERYTHING lacks fails here.
  const repoRoot = NodePath.join(import.meta.dirname, "..");
  const setupFilesIn = (config: string) =>
    Array.from(
      config.matchAll(/shared\/src\/testing\/([^"'`\s/]+\.ts)/g),
      ([, name]) => `packages/shared/src/testing/${name}`,
    );
  const relativeImportsOf = (file: string) =>
    Array.from(
      NodeFS.readFileSync(NodePath.join(repoRoot, file), "utf8").matchAll(
        /(?:from|import)\s+["'](\.{1,2}\/[^"']+\.ts)["']/g,
      ),
      ([, specifier]) => NodePath.posix.join(NodePath.posix.dirname(file), specifier!),
    );
  const sharedSetupFiles = new Set(
    [".", ...readWorkspace().map((pkg) => pkg.dir)].flatMap((dir) => {
      const config = NodePath.join(repoRoot, dir, "vite.config.ts");
      return NodeFS.existsSync(config) ? setupFilesIn(NodeFS.readFileSync(config, "utf8")) : [];
    }),
  );
  for (const file of sharedSetupFiles) {
    for (const imported of relativeImportsOf(file)) sharedSetupFiles.add(imported);
  }

  it("reads whole setup file names from a test config", () => {
    assert.deepStrictEqual(
      setupFilesIn(
        'setupFiles: ["../../packages/shared/src/testing/language-setup.ts", "../shared/src/testing/language.setup.ts"]',
      ),
      [
        "packages/shared/src/testing/language-setup.ts",
        "packages/shared/src/testing/language.setup.ts",
      ],
    );
  });

  it("finds the shared test setup files and the modules they import", () => {
    assert.includeMembers(
      [...sharedSetupFiles],
      [
        "packages/shared/src/testing/locale.ts",
        "packages/shared/src/i18n.ts",
        "packages/shared/src/testing/longTempDir.ts",
        "packages/shared/src/HostProcess.ts",
        "packages/shared/src/testing/providerEnv.ts",
        "packages/shared/src/testing/gitEnv.ts",
        "packages/shared/src/testing/timeoutReport.ts",
      ],
    );
  });

  it.each([...sharedSetupFiles].sort())(
    "tests every package when the shared test setup file %s changes",
    (file) => {
      assert.deepInclude(decide([file], readWorkspace(), false).outputs, {
        test: true,
        test_packages: "",
        test_web: true,
        test_server: true,
      });
    },
  );
});

// Hooks export GIT_DIR and GIT_INDEX_FILE, and user config or the default
// ~/.config/git/ignore can ignore or sign fixture files. Git for Windows maps /dev/null to its
// null device but cannot open NodeOS.devNull (\\.\nul).
const fixtureConfig = {
  "core.excludesFile": "/dev/null",
  "user.name": "Fixture",
  "user.email": "fixture@example.invalid",
};
// The run under test reads none of the settings of the check:changed run, landing turn or Windows
// job running these tests, such as a landing's test step limit, so its steps run the same for
// whoever runs them and never write into that job's reports. Windows reads environment names in any
// case, so they are left out whatever their case.
const CALLER_SETTINGS = /^(?:CHECK_CHANGED_|T3_CI_|T3_LANDING_TURN|T3_WINDOWS_CHECK_)/iu;
const withoutCallerSettings = (from: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(from).filter(([name]) => !CALLER_SETTINGS.test(name)));

const env: Record<string, string> = {
  ...withoutCallerSettings(
    Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined && !entry[0].startsWith("GIT_"),
      ),
    ),
  ),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: String(Object.keys(fixtureConfig).length),
  ...Object.fromEntries(
    Object.entries(fixtureConfig).flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
};

// Code for node -e that runs `code` until the file `hold` is gone, or this test process is (a run cut
// short never removes it), then exits whatever `code` still waits for. A test ends it by removing
// its folder, never by signalling an id the system may have given an unrelated process since.
const whileHeld = (hold: string, code: string) => {
  // A worker thread shares its pid with the runner, which outlives a worker cut short.
  assert.isTrue(NodeWorkerThreads.isMainThread, "a holder needs its test in a process of its own");
  return `{ const tester = ${process.pid}; const testing = () => { try { process.kill(tester, 0); return true; } catch (error) { return error.code === "EPERM"; } }; setInterval(() => { if (!require("node:fs").existsSync(${JSON.stringify(hold)}) || !testing()) process.exit(); }, 50).unref(); } ${code}`;
};

// The stdio pipes that keep this process's event loop running. A stdin pipe, which Node destroys
// once its process exits, counts until it has closed on a later turn of the loop, so a test that
// counts them starts its processes without one.
const openPipes = () =>
  process.getActiveResourcesInfo().filter((kind) => kind === "PipeWrap").length;

// Writes dir/starter.mjs: it starts `holder`, code for node -e, as a process that inherits its
// stdio and outlives it, writes `output` and exits. The holder runs until dir is removed.
const writeHolderStarter = (dir: string, holder: string, output = "") => {
  const hold = NodePath.join(dir, "hold");
  NodeFS.writeFileSync(hold, "");
  const starter = NodePath.join(dir, "starter.mjs");
  NodeFS.writeFileSync(
    starter,
    [
      'import { spawn } from "node:child_process";',
      'import { tmpdir } from "node:os";',
      // Outside dir, which Windows cannot delete while a running process works in it.
      `const holder = spawn(process.execPath, ["-e", ${JSON.stringify(whileHeld(hold, holder))}], { cwd: tmpdir(), stdio: "inherit", detached: true, windowsHide: true });`,
      "holder.unref();",
      `process.stdout.write(${JSON.stringify(output)});`,
    ].join("\n"),
  );
  return starter;
};

const removeDir = (dir: string) => NodeFS.rmSync(dir, { recursive: true, force: true });

const writeUnder = (root: string, file: string, content = "input") => {
  const path = NodePath.join(root, file);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content);
};

// Remove a file, symlink, Windows junction, or directory tree without traversing symlinks/junctions
// into a shared package store, and without throwing EISDIR on Windows directory junctions.
const removePathWithoutFollowingLinks = (
  targetPath: string,
  fsOps: Pick<typeof NodeFS, "lstatSync" | "readdirSync" | "rmdirSync" | "unlinkSync"> = NodeFS,
): void => {
  let stat: NodeFS.Stats;
  try {
    stat = fsOps.lstatSync(targetPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return;
    throw cause;
  }
  if (stat.isSymbolicLink()) {
    try {
      fsOps.unlinkSync(targetPath);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EISDIR") {
        fsOps.rmdirSync(targetPath);
        return;
      }
      throw cause;
    }
    return;
  }
  if (stat.isDirectory()) {
    for (const entry of fsOps.readdirSync(targetPath)) {
      removePathWithoutFollowingLinks(NodePath.join(targetPath, entry), fsOps);
    }
    fsOps.rmdirSync(targetPath);
    return;
  }
  fsOps.unlinkSync(targetPath);
};

// On Windows cpSync copies a junction inside a folder as the folder it points to, verbatimSymlinks or not.
const copyKeepingLinks = (
  from: string,
  to: string,
  hardlinkFiles = false,
  skip?: (srcPath: string) => boolean,
): void => {
  if (skip?.(from)) return;
  NodeFS.mkdirSync(NodePath.dirname(to), { recursive: true });
  const stat = NodeFS.lstatSync(from);
  if (stat.isSymbolicLink()) {
    NodeFS.symlinkSync(NodeFS.readlinkSync(from), to, "junction");
  } else if (stat.isDirectory()) {
    NodeFS.mkdirSync(to, { recursive: true });
    for (const entry of NodeFS.readdirSync(from)) {
      copyKeepingLinks(NodePath.join(from, entry), NodePath.join(to, entry), hardlinkFiles, skip);
    }
  } else if (hardlinkFiles) {
    try {
      NodeFS.linkSync(from, to);
    } catch {
      NodeFS.copyFileSync(from, to, NodeFS.constants.COPYFILE_FICLONE);
    }
  } else {
    NodeFS.copyFileSync(from, to, NodeFS.constants.COPYFILE_FICLONE);
  }
};

// History A -> B -> C, with HEAD at C. Each remote's main points at A or B.
function fixture(remotes: Record<string, "A" | "B">) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-check-changed-")),
  );
  const commits: Record<string, string> = {};
  const write = (file: string, content: string) => writeUnder(root, file, content);
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8", env }).trim();
  try {
    git("init");
    for (const name of ["A", "B", "C"]) {
      write(`${name}.txt`, name);
      git("add", ".");
      git("commit", "-m", name);
      commits[name] = git("rev-parse", "HEAD");
    }
    for (const [remote, commit] of Object.entries(remotes)) {
      git("remote", "add", remote, NodePath.join(root, "missing"));
      git("update-ref", `refs/remotes/${remote}/main`, commits[commit]!);
    }
  } catch (error) {
    NodeFS.rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    commits,
    root,
    git,
    write,
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

const inFixture = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* effect.pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => spawner.spawn(ChildProcess.setEnv(command, env))),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));
const comparing = (root: string, ref: Option.Option<string>) =>
  inFixture(comparisonBase(root, ref));
const compare = (root: string, ref: Option.Option<string>) =>
  comparing(root, ref).pipe(Effect.runPromise);

it("fingerprints ignored inputs without entering dependency trees or directory links", async () => {
  using project = fixture({});
  const write = (file: string, content?: string) => writeUnder(project.root, file, content);
  write(".gitignore", "ignored/\n.generated/\n.astro/\n*.d.ts\n.env*\nnode_modules/\n");
  const expected = [
    ".env",
    ".env.local",
    "root.d.ts",
    "target/leaked.d.ts",
    ".generated/code.ts",
    "ignored/deep/.generated/code.js",
    "ignored/deep/types.d.ts",
    "ignored/deep/.env.test",
    "ignored/space & дослід.d.ts",
    // Nested repositories, with a .git folder and with a .git file, are listed by their folder.
    ".generated/nested/",
    "ignored/deep/.generated/linked-repo/",
  ].sort();
  const gitInit = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", ["init", "-q", "-b", "main", ...args], {
      cwd: project.root,
      env,
    });
  gitInit(".generated/nested");
  // Git does not create the parent of a separate Git directory.
  const modules = NodePath.join(project.root, ".git", "modules");
  NodeFS.mkdirSync(modules);
  gitInit(
    `--separate-git-dir=${NodePath.join(modules, "linked-repo")}`,
    "ignored/deep/.generated/linked-repo",
  );
  for (const file of [
    ...expected.filter((file) => !file.endsWith("/")),
    ".astro/types.ts",
    ".astro/types.d.ts",
    "ignored/deep/.astro/data.json",
    "ignored/deep/.astro/content.d.ts",
    ".generated/nested/code.ts",
    "ignored/deep/.generated/linked-repo/code.ts",
    "ignored/plain.ts",
    "unignored.ts",
    "node_modules/pkg/index.d.ts",
    "ignored/node_modules/pkg/.env",
    "target/leaked.d.ts",
    ".generated/node_modules/pkg/data.ts",
  ])
    write(file);
  NodeFS.symlinkSync(
    NodePath.join(project.root, "target"),
    NodePath.join(project.root, "ignored", "linked"),
    "junction",
  );
  NodeFS.symlinkSync(
    NodePath.join(project.root, "target"),
    NodePath.join(project.root, "node_modules", "linked"),
    "junction",
  );
  const actual = await Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* ignoredInputs(project.root).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          assert.isTrue(ChildProcess.isStandardCommand(command));
          if (ChildProcess.isStandardCommand(command) && command.args.includes("ls-files")) {
            assert.include(command.args, "--directory");
            assert.notInclude(command.args, "--");
          }
          return spawner.spawn(ChildProcess.setEnv(command, env));
        }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);
  assert.deepStrictEqual(actual, expected);
});

// The inputs `ignoredInputs` finds in `root` when Git's listing is `entries`. Git answers its other
// calls.
const ignoredInputsListed = (root: string, entries: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* ignoredInputs(root).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          spawner.spawn(
            ChildProcess.isStandardCommand(command) && command.args.includes("ls-files")
              ? ChildProcess.make(process.execPath, [
                  "-e",
                  `process.stdout.write(${JSON.stringify(entries.map((entry) => `${entry}\0`).join(""))})`,
                ])
              : ChildProcess.setEnv(command, env),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);

it("keys the test cache on ignored env files and generated sources, never a declaration", () => {
  const listed = [
    "apps/docs/.astro/content.json",
    "apps/web/.env.local",
    "packages/client/.generated/routes.d.ts",
    "packages/client/.generated/routes.ts",
    "packages/client/types.d.ts",
  ];
  assert.deepStrictEqual(listed.filter(isTestInput), [
    "apps/web/.env.local",
    "packages/client/.generated/routes.ts",
  ]);
});

it("leaves out an ignored input removed after Git listed it", async () => {
  using project = fixture({});
  // Git's listing names a folder that is gone by the time it is read.
  assert.deepStrictEqual(
    await ignoredInputsListed(project.root, ["removed/.generated/", "removed.d.ts"]),
    [],
  );
});

it("reads each ignored folder once when Git lists it beside folders inside it", async () => {
  using project = fixture({});
  const inputs = ["outer/a.d.ts", "outer/inner/b.d.ts", "outer/inner/deeper/c.d.ts"];
  for (const file of inputs) writeUnder(project.root, file);
  const reads = vi.mocked(NodeFSP.readdir);
  reads.mockClear();
  const actual = await ignoredInputsListed(project.root, [
    "outer/",
    "outer/inner/",
    "outer/inner/deeper/",
    ...inputs,
  ]);
  assert.deepStrictEqual(actual, inputs);
  assert.deepStrictEqual(
    reads.mock.calls.map(([folder]) =>
      NodePath.relative(project.root, String(folder)).replaceAll("\\", "/"),
    ),
    ["outer", "outer/inner", "outer/inner/deeper"],
  );
});

// Git for Windows lists the folders inside one a junction leads to, as `linked/dist/`; Git elsewhere
// lists the link itself. Either way the link's target is no input of this checkout.
it("leaves out what Git lists under a link", async () => {
  using project = fixture({});
  writeUnder(project.root, "target/dist/x.d.ts");
  NodeFS.symlinkSync(
    NodePath.join(project.root, "target"),
    NodePath.join(project.root, "linked"),
    "junction",
  );
  assert.deepStrictEqual(
    await ignoredInputsListed(project.root, ["linked/", "linked/dist/", "linked/dist/x.d.ts"]),
    [],
  );
});

// Git takes a folder for a nested repository only when its .git is a git directory or a file naming
// one, a linked worktree's with the commondir that holds its objects and refs. A .git that is
// neither, such as a tool's marker file, leaves what is beside it listed; a .git entry never is.
it("walks past a .git that is no repository and stops at one that is", async () => {
  using project = fixture({});
  const write = (file: string, content?: string) => writeUnder(project.root, file, content);
  const store = NodePath.join(project.root, "store");
  write("store/HEAD", "ref: refs/heads/main\n");
  NodeFS.mkdirSync(NodePath.join(store, "objects"));
  NodeFS.mkdirSync(NodePath.join(store, "refs"));
  write("store/worktrees/wt/HEAD", `${"1".repeat(40)}\n`);
  write("store/worktrees/wt/commondir", "../..\n");
  write("ignored/marked/.git", "not a repository\n");
  write("ignored/dangling/.git", "gitdir: ../nowhere\n");
  write("ignored/hollow/.git/inside.d.ts");
  write("ignored/.generated/linked/.git", "gitdir: ../../../store\r\n");
  write("ignored/.generated/worktree/.git", `gitdir: ${NodePath.join(store, "worktrees", "wt")}\n`);
  for (const file of [
    "ignored/marked/legit.d.ts",
    "ignored/dangling/a.d.ts",
    "ignored/hollow/b.d.ts",
    "ignored/.generated/linked/code.ts",
    "ignored/.generated/worktree/code.ts",
  ])
    write(file);
  assert.deepStrictEqual(await ignoredInputsListed(project.root, ["ignored/"]), [
    "ignored/.generated/linked/",
    "ignored/.generated/worktree/",
    "ignored/dangling/a.d.ts",
    "ignored/hollow/b.d.ts",
    "ignored/marked/legit.d.ts",
  ]);
});

// Git passes over an entry named .git in another case when core.ignorecase is set, and takes a .GIT
// for a nested repository's .git where the file system folds case. Node resolves node_modules there
// in any case, whatever the setting says, so a NODE_MODULES folder holds dependencies.
it.each([true, false])(
  "matches .git and node_modules in any case with core.ignorecase %s",
  async (fold) => {
    using project = fixture({});
    NodeChildProcess.execFileSync("git", ["config", "core.ignorecase", String(fold)], {
      cwd: project.root,
      env,
    });
    const write = (file: string, content?: string) => writeUnder(project.root, file, content);
    write("ignored/.generated/upper/.GIT/HEAD", "ref: refs/heads/main\n");
    NodeFS.mkdirSync(NodePath.join(project.root, "ignored/.generated/upper/.GIT/objects"));
    NodeFS.mkdirSync(NodePath.join(project.root, "ignored/.generated/upper/.GIT/refs"));
    for (const file of [
      "ignored/.generated/upper/code.ts",
      "ignored/NODE_MODULES/pkg/x.d.ts",
      "ignored/other/.GIT/inside.d.ts",
      "ignored/other/b.d.ts",
    ])
      write(file);
    const foldsCase = NodeFS.existsSync(
      NodePath.join(project.root, "ignored/.generated/upper/.git"),
    );
    const unlessFolding = (file: string) => (fold ? [] : [file]);
    assert.deepStrictEqual(await ignoredInputsListed(project.root, ["ignored/"]), [
      ...(foldsCase
        ? ["ignored/.generated/upper/"]
        : [
            ...unlessFolding("ignored/.generated/upper/.GIT/HEAD"),
            "ignored/.generated/upper/code.ts",
          ]),
      ...(foldsCase ? [] : ["ignored/NODE_MODULES/pkg/x.d.ts"]),
      ...unlessFolding("ignored/other/.GIT/inside.d.ts"),
      "ignored/other/b.d.ts",
    ]);
  },
);

// Node reads dependencies from the folder a lowercase node_modules link leads to, so where the file
// system keeps case a NODE_MODULES folder that link reaches holds them too. Where it folds case, the
// two names are one folder, which holds them as well.
it("passes over the folder a node_modules link leads to, whatever its case", async () => {
  using project = fixture({});
  writeUnder(project.root, "ignored/NODE_MODULES/pkg/x.d.ts");
  const link = NodePath.join(project.root, "ignored/node_modules");
  const target = NodePath.join(project.root, "ignored/NODE_MODULES");
  if (!NodeFS.existsSync(link)) NodeFS.symlinkSync(target, link, "junction");
  assert.deepStrictEqual(await ignoredInputsListed(project.root, ["ignored/"]), []);
});

// A HEAD that is a FIFO would hold a read until something writes to it. Git lists the ignored folder
// that holds it without looking inside, so check:changed must not wait on it either.
it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "walks past a .git whose HEAD is a FIFO",
  async () => {
    using project = fixture({});
    const dotGit = NodePath.join(project.root, "ignored/.generated/piped/.git");
    for (const folder of ["objects", "refs"])
      NodeFS.mkdirSync(NodePath.join(dotGit, folder), { recursive: true });
    NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dotGit, "HEAD")]);
    writeUnder(project.root, "ignored/.generated/piped/code.ts");
    assert.deepStrictEqual(await ignoredInputsListed(project.root, ["ignored/"]), [
      "ignored/.generated/piped/code.ts",
    ]);
  },
);

// A .git link that leads back to itself is no repository Git can read, so Git lists what is beside it.
// Windows skips it: making a link there needs a privilege.
it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "walks past a .git that is a link to itself",
  async () => {
    using project = fixture({});
    const looped = NodePath.join(project.root, "ignored/.generated/looped");
    NodeFS.mkdirSync(looped, { recursive: true });
    NodeFS.symlinkSync(".git", NodePath.join(looped, ".git"));
    writeUnder(project.root, "ignored/.generated/looped/code.ts");
    assert.deepStrictEqual(await ignoredInputsListed(project.root, ["ignored/"]), [
      "ignored/.generated/looped/code.ts",
    ]);
  },
);

// Git takes a HEAD that links under refs/ without following it, so a repository whose branch has no
// commit yet is one, and takes a HEAD that links anywhere else for none, whatever the link reaches.
// Windows skips it: making a link there needs a privilege.
it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "reads a HEAD that is a link as Git does",
  async () => {
    using project = fixture({});
    writeUnder(project.root, "ignored/head.txt", "ref: refs/heads/main\n");
    for (const [name, target] of [
      ["unborn", "refs/heads/main"],
      ["elsewhere", "../../../head.txt"],
    ] as const) {
      const dotGit = NodePath.join(project.root, "ignored/.generated", name, ".git");
      for (const folder of ["objects", "refs"])
        NodeFS.mkdirSync(NodePath.join(dotGit, folder), { recursive: true });
      NodeFS.symlinkSync(target, NodePath.join(dotGit, "HEAD"));
      writeUnder(project.root, `ignored/.generated/${name}/code.ts`);
    }
    assert.deepStrictEqual(await ignoredInputsListed(project.root, ["ignored/"]), [
      "ignored/.generated/elsewhere/code.ts",
      "ignored/.generated/unborn/",
    ]);
  },
);

it.each(["upstream", "team/upstream"])(
  "compares against %s/main when the fork's origin/main lags it",
  async (remote) => {
    using project = fixture({ origin: "A", [remote]: "B" });
    const result = await compare(project.root, Option.none());
    assert.strictEqual(result.base, project.commits.B);
    assert.strictEqual(result.ref, remote + "/main");
  },
);

it("skips a remote without a main and fails on a main whose commit this clone lacks", async () => {
  using project = fixture({ origin: "A" });
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: project.root, env });
  git("remote", "add", "fresh", NodePath.join(project.root, "missing"));
  assert.strictEqual((await compare(project.root, Option.none())).ref, "origin/main");
  git("remote", "add", "upstream", NodePath.join(project.root, "missing"));
  // A loose ref names a commit no object holds, as after a fetch cut short.
  writeUnder(project.root, ".git/refs/remotes/upstream/main", `${"1".repeat(40)}\n`);
  const error = await comparing(project.root, Option.none()).pipe(Effect.flip, Effect.runPromise);
  assert.isTrue(
    String(error).startsWith(
      `check:changed: git merge-base ${project.commits.C} refs/remotes/upstream/main exited with 128: fatal: `,
    ),
    String(error),
  );
});

it("compares against an explicit ref instead of the closest remote main", async () => {
  using project = fixture({ origin: "A", upstream: "B" });
  const result = await compare(project.root, Option.some("origin/main"));
  assert.strictEqual(result.base, project.commits.A);
  assert.strictEqual(result.ref, "origin/main");
});

// A review's admission asks the receipt CLI whether a pass covers the commit, and that CLI works out the
// commit's base on its own, so it must accept the base a run with no ref picks, whichever remotes there are.
it.each([{ origin: "A" }, { origin: "A", upstream: "B" }, { "team/upstream": "B" }] as const)(
  "picks a base whose recorded pass the review admission's covers accepts, with remote mains %o",
  async (remotes) => {
    using project = fixture(remotes);
    const { base } = await compare(project.root, Option.none());
    const objects = NodePath.join(project.root, ".git", "check-changed-objects");
    NodeFS.mkdirSync(objects);
    recordPass(project.root, workingTree(project.root, objects), base, { epoch: null });
    const covers = NodeChildProcess.spawnSync(
      process.execPath,
      [
        NodePath.join(import.meta.dirname, "../.github/scripts/check-changed-receipt.cjs"),
        "covers",
        "HEAD",
      ],
      { cwd: project.root, encoding: "utf8", env },
    );
    assert.deepStrictEqual(
      { status: covers.status, stderr: covers.stderr },
      { status: 0, stderr: "" },
    );
  },
);

it("records the pass of a run with no ref where the review admission's covers finds it", () => {
  using project = launcherFixture();
  project.git("remote", "add", "origin", NodePath.join(project.root, "missing"));
  project.git("update-ref", "refs/remotes/origin/main", "HEAD");
  project.write(project.source, "export const value = 2;\n");
  project.commit("change");
  const run = project.run("", "", project.source, [], {}, project.root, null);
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(run.stdout).toContain("push gate: recorded this pass for HEAD");
  const covers = NodeChildProcess.spawnSync(
    process.execPath,
    [".github/scripts/check-changed-receipt.cjs", "covers", "HEAD"],
    { cwd: project.root, encoding: "utf8", env },
  );
  expect({ status: covers.status, stderr: covers.stderr }).toStrictEqual({
    status: 0,
    stderr: "",
  });
});

it("lists the ignored inputs that main's pathspecs list, without entering node_modules", async () => {
  using project = fixture({});
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: project.root, encoding: "utf8", env });
  const write = (file: string, content = "") => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(project.root, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(project.root, file), content);
  };
  write(".gitignore", "node_modules/\ndist/\n.generated/\n.env*\n*.gen.d.ts\nreplaced/\nskipped/");
  for (const file of ["replaced", "skipped"]) write(file);
  git("add", ".");
  git("commit", "-m", "files that directories replace");
  git("update-index", "--skip-worktree", "skipped");
  for (const file of ["replaced", "skipped"]) NodeFS.rmSync(NodePath.join(project.root, file));
  for (const file of [
    ".env.local",
    "src/types.gen.d.ts",
    "src/.generated/routes.ts",
    "dist/index.d.ts",
    "dist/node_modules/pkg/index.d.ts",
    "node_modules/pkg/index.d.ts",
    // A package folder left behind by a branch switch.
    "old/dist/a.d.ts",
    "old/node_modules/pkg/index.d.ts",
    "replaced/sub/a.d.ts",
    "skipped/a.d.ts",
  ])
    write(file);
  const command =
    "ls-files -o -i --exclude-standard -- :(glob)**/.generated/** :(glob)**/.astro/** :(glob)**/*.d.ts :(glob)**/.env* :(exclude,glob)**/node_modules/**";
  const old = git(...command.split(" "))
    .split("\n")
    .filter(Boolean)
    .sort();
  assert.includeMembers(old, ["old/dist/a.d.ts", "replaced/sub/a.d.ts", "skipped/a.d.ts"]);
  assert.deepStrictEqual(await inFixture(ignoredInputs(project.root)).pipe(Effect.runPromise), old);
});

const providerEnv = NodePath.join(
  import.meta.dirname,
  "../packages/shared/src/testing/providerEnv.ts",
);

const summaryOf = (stdout: string) => stdout.slice(stdout.lastIndexOf("check:changed summary"));

// Minimal git + Vite+ fixture for tests that exercise `vp run test-cache` and
// `run-cached-test-group.ts` directly without spawning full `check-changed.ts` runs.
function cachedGroupFixture() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(tracedTempDir(), "t3 cached-group-")),
  );
  const host = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cached-group-host-"));
  const write = (file: string, content: string) => writeUnder(root, file, content);
  for (const file of [
    "scripts/lib/cached-tests.ts",
    "scripts/lib/server-test-durations.ts",
    "scripts/lib/test-groups.ts",
    "scripts/lib/cached-vitest-options.ts",
    "scripts/lib/run-cached-test-group.ts",
    "scripts/lib/windows-stall.ts",
    ".github/scripts/check-test-failures.cjs",
    ".github/scripts/git-history.cjs",
    ".github/scripts/git-limits.cjs",
  ]) {
    write(file, NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8"));
  }
  const nodeBin = NodePath.join(root, "node_modules", "fixture-node-bin");
  NodeFS.mkdirSync(NodePath.dirname(nodeBin), { recursive: true });
  NodeFS.symlinkSync(NodePath.dirname(process.execPath), nodeBin, "junction");
  write(".gitignore", "node_modules/\n");
  write(
    "package.json",
    JSON.stringify({
      type: "module",
      engines: { node: process.versions.node },
    }),
  );
  const source = "packages/example/source.ts";
  write(source, "export const value = 1;\n");
  write(
    "vite.config.mjs",
    `
    import { cachedTestTasks } from "./scripts/lib/cached-tests.ts";
    export default {
      run: { tasks: cachedTestTasks(process.env.T3_CACHED_TESTS) },
      test: {
        include: ["**/*.test.ts"],
        pool: "threads",
        // Vitest picks one that hides what a passing test logs when a coding agent runs it.
        reporters: ["default"],
        // The outer test bounds the run; vitest's 5 s default fails fixture tests that start git under load.
        testTimeout: 0,
        maxWorkers: Number(process.env.T3CODE_TEST_MAX_WORKERS) || undefined,
        setupFiles: [${JSON.stringify(providerEnv)}],
      },
    };
  `,
  );
  for (const name of ["@t3tools/shared", "vite-plus"]) {
    const dest = NodePath.join(root, "node_modules", name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", name)),
      dest,
      "junction",
    );
  }
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe", env });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=",
    "commit",
    "-m",
    "fixture",
  );
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const request = NodePath.join(host, "request.json");
  const cache = NodePath.join(host, "cache");
  return {
    root,
    source,
    git,
    write,
    head: () => git("rev-parse", "HEAD").trim(),
    runCachedGroup(file: string, head: string, variables: Record<string, string> = {}) {
      countCheckRun();
      NodeFS.writeFileSync(request, JSON.stringify({ files: [file], groupSize: 1 }));
      const [command, args] = localVitePlusCommand(["run", "--remote-cache", "off", "test-cache"]);
      return spawnCheckRun(command, args, {
        cwd: root,
        encoding: "utf8",
        env: {
          ...withoutCallerSettings(env),
          TEMP: NodeOS.tmpdir(),
          [pathKey]: [
            NodePath.join(root, "node_modules/.bin"),
            NodePath.join(import.meta.dirname, "../node_modules/.bin"),
            nodeBin,
            env[pathKey] ?? "",
          ].join(NodePath.delimiter),
          ...changedTestRequestEnv(request, "fixture", 1, cache, "fixture", head),
          ...variables,
        },
      });
    },
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
      NodeFS.rmSync(host, { recursive: true, force: true });
    },
  };
}

/** How check:changed runs a static check that the cache may answer. */
const REPLAYABLE = "run --verbose --remote-cache off";
const REPLAYABLE_TYPECHECK = "run --verbose --cache --remote-cache off --filter example typecheck";

function launcherFixture(caller: Readonly<Record<string, string>> = {}) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(tracedTempDir(), "t3 checks & (fixture) ")),
  );
  const write = (file: string, content: string) => writeUnder(root, file, content);
  for (const file of [
    "scripts/check-changed.ts",
    "scripts/check-changed-command.ts",
    "scripts/lib/repository-command-source.ts",
    "scripts/lib/cached-tests.ts",
    "scripts/lib/server-test-durations.ts",
    "scripts/lib/test-groups.ts",
    "scripts/lib/cached-vitest-options.ts",
    "scripts/lib/run-cached-test-group.ts",
    "scripts/lib/windows-stall.ts",
    "scripts/lib/staged-test-cache.ts",
    "scripts/lib/cache-audit.ts",
    "scripts/lib/cache-canary.test.ts",
    "scripts/lib/cache-records.ts",
    "scripts/lib/compare-cached-passes.ts",
    "scripts/lib/erased-type-edit.ts",
    "scripts/lib/import-targets.ts",
    "scripts/lib/changed-scenarios.ts",
    "scripts/lib/scenario-labels.ts",
    "scripts/lib/scenario-steps.ts",
    "scripts/lib/scenario-target.ts",
    "scripts/lib/i18n-messages.ts",
    ".github/scripts/ci-changes.cjs",
    ".github/scripts/check-node-runtime.cjs",
    ".github/scripts/check-changed-receipt.cjs",
    ".github/scripts/landing-turn.cjs",
    ".github/scripts/awake-clock.cjs",
    ".github/scripts/pinned-node.cjs",
    ".github/scripts/remote-landing-cleanup.cjs",
    ".github/scripts/landing-record.cjs",
    ".github/scripts/check-test-failures.cjs",
    ".github/scripts/windows-check.cjs",
    ".github/scripts/desktop-package-changes.cjs",
    ".github/scripts/bounded-git.cjs",
    ".github/scripts/process-tree.cjs",
    ".github/scripts/worktree-lock.cjs",
    "packages/shared/src/windowsProcessTreeScript.ts",
    "packages/shared/src/machineCheckPolicy.ts",
    ".github/scripts/lease-queue.cjs",
    ".github/scripts/release-notes.cjs",
    ".github/scripts/git-history.cjs",
    ".github/scripts/git-limits.cjs",
  ]) {
    write(file, NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8"));
  }
  // Resolve the test runner's Node even when the runtime check removes Vite+'s injected path.
  const nodeBin = NodePath.join(root, "node_modules", "fixture-node-bin");
  NodeFS.mkdirSync(NodePath.dirname(nodeBin), { recursive: true });
  NodeFS.symlinkSync(NodePath.dirname(process.execPath), nodeBin, "junction");
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  write(".gitignore", "node_modules/\nrecords/\n.generated/\n.astro/\n.env*\n.t3/\n");
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  write(
    "package.json",
    JSON.stringify({
      type: "module",
      engines: { node: process.versions.node },
      scripts: { "knip:check": "node scripts/knip-check.ts" },
    }),
  );
  write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", scripts: { test: "vp test run" } }),
  );
  const source = "packages/example/space & (draft) %PATH% ! 研究.ts";
  write(source, "export const value = 1;\n");
  write(
    "scripts/check-changed-command.ts",
    NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "check-changed-command.ts"),
      "utf8",
    ).replace('import.meta.resolve("vite-plus/bin")', 'import.meta.resolve("fixture-vp/bin")'),
  );
  write(
    "node_modules/fixture-vp/package.json",
    JSON.stringify({ type: "module", exports: { "./bin": "./cli.js" } }),
  );
  write(
    "node_modules/fixture-vp/cli.js",
    `
    import { randomUUID } from 'node:crypto';
    import { execFileSync, spawnSync } from 'node:child_process';
    import fs from 'node:fs';
    import path from 'node:path';
    import { fileURLToPath, pathToFileURL } from 'node:url';
    const args = process.argv.slice(2);
    // Windows gives a finished step's pid to the next process at once, so a pid-named record could be replaced.
    const settings = Object.fromEntries(Object.entries(process.env).filter(([name]) => ${CALLER_SETTINGS}.test(name)));
    // As when Vite+ is stopped, or its disk is full, while it writes how its run ended. A marker calls for it once.
    const spoilSummary = () => {
      const { SPOIL_SUMMARY_OF: spoiled, SPOIL_ONCE: marker } = process.env;
      if (!spoiled || !args.includes(spoiled) || (marker && !fs.existsSync(marker))) return false;
      if (marker) fs.rmSync(marker);
      for (const version of fs.readdirSync(process.env.VITE_CACHE_PATH)) {
        const summary = path.join(process.env.VITE_CACHE_PATH, version, 'last-summary.json');
        if (fs.existsSync(summary)) fs.writeFileSync(summary, '{ truncated');
      }
      return true;
    };
    fs.writeFileSync(path.join(process.env.RECORDS, randomUUID() + '.json'), JSON.stringify({ args, cwd: process.cwd(), settings, workers: process.env.T3CODE_TEST_MAX_WORKERS, cachePath: process.env.VITE_CACHE_PATH }), { flag: 'wx' });
    const moveHead = () => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', 'commit', '--allow-empty', '-m', 'move HEAD']);
    // The node:test step ends before the Vitest step starts, and the render budget step starts after it ended.
    if (process.env.MOVE_HEAD === 'around the tests') {
      if (args.slice(0, 3).join(' ') === 'exec node --test') moveHead();
      if (args.slice(0, 3).join(' ') === 'exec node scripts/render-metrics.ts') execFileSync('git', ['reset', '--soft', 'HEAD~1']);
    }
    const editFile = () => process.env.EDIT_TEXT === undefined
      ? fs.appendFileSync(process.env.EDIT_FILE, "// edited\\n")
      : fs.writeFileSync(process.env.EDIT_FILE, process.env.EDIT_TEXT);
    const editMode = () => process.env.EDIT_MODE && fs.chmodSync(process.env.EDIT_FILE, process.env.EDIT_MODE);
    const edit = args[0] === process.env.EDIT_STEP || args.includes(process.env.EDIT_STEP);
    if (edit && !args.includes('test-cache')) {
      fs.mkdirSync(path.dirname(process.env.EDIT_FILE), { recursive: true });
      editFile();
      editMode();
    }
    if (args[0] === 'test' || args.includes('test-cache')) {
      // As knip and the tests load a config while the test step runs.
      if (process.env.TEST_STEP_LOADS) {
        await (await import(pathToFileURL(path.resolve(process.env.TEST_STEP_LOADS)).href)).default;
      }
      if (process.env.MOVE_HEAD === 'during the tests') moveHead();
      const result = spawnSync(process.execPath, [fileURLToPath(import.meta.resolve('vite-plus/bin')), ...args], {
        stdio: 'inherit',
      });
      if (edit) editFile();
      spoilSummary();
      process.exit(result.status ?? 1);
    }
    if (args.slice(0, 3).join(' ') === 'exec node --test' && process.env.RUN_NODE_TESTS) {
      process.exit(spawnSync(process.execPath, args.slice(2), { stdio: 'inherit' }).status ?? 1);
    }
    if (args[0] === 'install' && process.env.INSTALLS) {
      fs.symlinkSync(process.env.INSTALLS, path.join('node_modules', path.basename(process.env.INSTALLS)), 'junction');
    }
    if (args.includes('--dry-run')) {
      const plan = Object.fromEntries((process.env.CACHED_TASKS ?? '').split(' ').filter((task) => task && args.includes(task.split('#').at(-1)))
        .map((task) => [task, { steps: [{ cache: { status: 'hit' } }] }]));
      console.log(JSON.stringify({ plan }));
      process.exit(0);
    }
    const task_name = args.at(-1);
    const cwd = task_name === 'typecheck' ? 'packages/' + args.at(-2) : '';
    const hit = args.includes('--remote-cache') && (process.env.CACHED_TASKS ?? '').split(' ').includes(cwd ? cwd + '#' + task_name : task_name);
    if (hit) console.log('$ fixture ◉ cache hit, replaying');
    console.log('fixture stdout: ' + args[0]);
    if (args[0] === process.env.SLOW_STEP) await new Promise((resolve) => setTimeout(resolve, 2_000));
    if (process.env.HANG_STEP && args.join(' ').startsWith(process.env.HANG_STEP)) {
      await new Promise((resolve) => setTimeout(resolve, 600_000));
    }
    const failing = process.env.FAIL_STEP !== '' && args.join(' ').startsWith(process.env.FAIL_STEP);
    const exitCode = failing ? Number(process.env.FAIL_EXIT ?? 23) : 0;
    // As Vite+ leaves it for every task it got to: none where it found no such task or no program for one.
    if (args[0] === 'run' && process.env.VITE_CACHE_PATH && !(failing && process.env.FAIL_UNSTARTED)) {
      const outcome = failing ? { Failed: { exit_code: exitCode } } : { Success: { infra_error: null } };
      const version = path.join(process.env.VITE_CACHE_PATH, 'v23');
      fs.mkdirSync(version, { recursive: true });
      fs.writeFileSync(path.join(version, 'last-summary.json'), JSON.stringify({ tasks: [{ task_name, cwd, result: { Spawned: { outcome } } }] }));
    }
    if (args.includes('--verbose') && !spoilSummary()) {
      console.log('\\n━━━━\\n    Vite+ Task Runner • Execution Summary\\n━━━━\\n');
      console.log('Statistics:   1 task • ' + (hit ? '1 cache hit • 0 cache misses' : '0 cache hits • 1 cache miss'));
    }
    // Another pipe than the summary's, so what a task says here can be read after it.
    console.error('fixture stderr: ' + args[0]);
    process.exit(exitCode);
  `,
  );
  write(
    "vite.config.mjs",
    `
    import { cachedTestTasks } from "./scripts/lib/cached-tests.ts";
    export default {
      run: { tasks: cachedTestTasks(process.env.T3_CACHED_TESTS) },
      // As the repository's test config does through scripts/lib/test-workers.ts and its setup.
      test: {
        include: ["**/*.{test,spec}.ts"],
        pool: "threads",
        // Vitest picks one that hides what a passing test logs when a coding agent runs it.
        reporters: ["default"],
        // The outer test bounds the run; vitest's 5 s default fails fixture tests that start git under load.
        testTimeout: 0,
        maxWorkers: Number(process.env.T3CODE_TEST_MAX_WORKERS) || undefined,
        setupFiles: [${JSON.stringify(providerEnv)}],
      },
    };
  `,
  );
  // Select the Windows launcher without changing the Effect runtime's host platform, and read the
  // host's capabilities from a file outside the checkout that a test can change. Most changes select
  // a test that lists the checkout, whose empty stand-in here would join the run.
  const standIn = "export {};\n";
  const standIns = new Set([...uncachedTests, ...hostUncachedTests]);
  const host = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-check-host-"));
  const capabilities = NodePath.join(host, "capabilities.json");
  NodeFS.writeFileSync(capabilities, JSON.stringify({ symlinks: true, ipv6Loopback: true }));
  write(
    "scripts/check-changed.ts",
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "check-changed.ts"), "utf8")
      .replace("vitePlusCommand(args, platform)", 'vitePlusCommand(args, "win32")')
      .replace('"@t3tools/shared/testing/hostCapabilityProbe"', '"./fixture-host.ts"')
      .replace(
        "input.files.has(test) &&",
        `input.files.has(test) && input.read(test) !== ${JSON.stringify(standIn)} &&`,
      )
      // The uncached comparison runs every test, and these many stand-ins hold none.
      .replace(
        "input.audit ? allVitestTests :",
        `input.audit ? allVitestTests.filter((file) => !${JSON.stringify([...standIns])}.includes(file)) :`,
      )
      // Ends one hung step after a second, so the steps that share its limit keep all of theirs.
      .replace(
        /(collected \+= chunk;\s+\}\),\s+)timeoutSeconds,/,
        "$1step.name === process.env.SHORT_STEP ? 1 : timeoutSeconds,",
      ),
  );
  write(
    "scripts/fixture-host.ts",
    `import { readFileSync } from "node:fs";
    export { hostCapabilitiesEnv } from "@t3tools/shared/testing/hostCapabilityProbe";
    export const probeHostCapabilities = async () =>
      JSON.parse(readFileSync(${JSON.stringify(capabilities)}, "utf8"));`,
  );
  // Without minimatch, as a checkout that rebased onto it and has not installed since.
  const linkedPackages = [
    "effect",
    "@effect/platform-node",
    "@t3tools/shared",
    "typescript-legacy",
    "vite-plus",
  ];
  const linkPackage = (modules: string, name: string) => {
    const dest = NodePath.join(modules, name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", name)),
      dest,
      "junction",
    );
  };
  for (const name of linkedPackages) linkPackage(NodePath.join(root, "node_modules"), name);
  for (const file of standIns) write(file, standIn);
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, stdio: "pipe", env });
  git("init");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=",
    "commit",
    "-m",
    "fixture",
  );
  // What the daily comparison leaves in the clone: without a recent clean one, no run replays a pass.
  const auditDirectory = NodePath.join(root, ".git", "t3-check-changed");
  const setAudit = (changes: Partial<CacheAudit>) => {
    // The checkout's own file time: the checks started here read the host's clock.
    const since = DateTime.formatIso(DateTime.makeUnsafe(NodeFS.statSync(root).mtimeMs));
    const { audit = { epoch: "one", since, suspended: {}, unfiled: {} } } =
      readCacheAudit(auditDirectory);
    writeCacheAudit(auditDirectory, { ...audit, ...changes });
  };
  const setCleanAge = (ms: number) =>
    setAudit({
      cleanAt: DateTime.formatIso(DateTime.makeUnsafe(NodeFS.statSync(root).mtimeMs - ms)),
    });
  setCleanAge(0);
  const records = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-check-records-"));
  const recorded = (): Array<{
    args: Array<string>;
    cwd: string;
    settings: Record<string, string>;
    workers?: string;
    cachePath?: string;
  }> =>
    NodeFS.readdirSync(records).map((file) =>
      JSON.parse(NodeFS.readFileSync(NodePath.join(records, file), "utf8")),
    );
  // `vp run check:changed` puts the checkout's bin folder first.
  const budgetDir = NodePath.join(host, "check-budget");
  const fixtureSlotBudget = (checkArgs: ReadonlyArray<string>) => {
    const concurrencyIndex = checkArgs.indexOf("--concurrency");
    return concurrencyIndex >= 0 ? (checkArgs[concurrencyIndex + 1] ?? "6") : "6";
  };
  const checkEnv = (checkout: string, extraEnv: Record<string, string | undefined> = {}) =>
    Object.fromEntries(
      Object.entries({
        ...withoutCallerSettings({ ...env, ...caller }),
        HOME: host,
        USERPROFILE: host,
        TEMP: NodeOS.tmpdir(),
        [pathKey]: [
          NodePath.join(checkout, "node_modules/.bin"),
          NodePath.join(import.meta.dirname, "../node_modules/.bin"),
          NodePath.join(checkout, "node_modules", "fixture-node-bin"),
          env[pathKey] ?? "",
        ].join(NodePath.delimiter),
        RECORDS: records,
        CHECK_CHANGED_BUDGET_DIR: budgetDir,
        T3CODE_TEST_MAX_WORKERS: "6",
        ...extraEnv,
      }).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
  const worktrees: Array<string> = [];
  return {
    root,
    home: host,
    auditDirectory,
    setAudit,
    setCleanAge,
    budgetDir,
    source,
    capabilities,
    git,
    write,
    runCachedGroup(file: string, variables: Record<string, string>) {
      countCheckRun();
      const request = NodePath.join(host, "request.json");
      const cache = NodePath.join(host, "cache");
      NodeFS.writeFileSync(request, JSON.stringify({ files: [file], groupSize: 1 }));
      const [command, args] = localVitePlusCommand(["run", "--remote-cache", "off", "test-cache"]);
      return spawnCheckRun(command, args, {
        cwd: root,
        encoding: "utf8",
        env: checkEnv(root, {
          ...changedTestRequestEnv(request, "fixture", 1, cache, "fixture", "fixture"),
          ...variables,
        }),
      });
    },
    commit(message: string) {
      git("add", ".");
      git("commit", "-m", message);
    },
    head: () => git("rev-parse", "HEAD").toString().trim(),
    /** The epochs that the push gate's passes of HEAD's tree against `base` rest on: none where no pass counts. */
    gatePasses: (base: string) =>
      standingPasses(root, git("rev-parse", "HEAD^{tree}").toString().trim())
        .filter((pass) => pass.base === base)
        .map((pass) => pass.epoch),
    // A linked worktree with its own install, as two checkouts each run `vp i`.
    checkout(files: Array<string>) {
      const checkout = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(tracedTempDir(), "t3 checks retry ")),
      );
      worktrees.push(checkout);
      git("worktree", "add", "--detach", checkout, "HEAD");
      const rootModules = NodePath.join(root, "node_modules");
      const skippedModules = new Set(
        linkedPackages.map((name) => NodePath.join(rootModules, name)),
      );
      const modules = NodePath.join(checkout, "node_modules");
      copyKeepingLinks(rootModules, modules, false, (src) => skippedModules.has(src));
      for (const file of files) {
        copyKeepingLinks(NodePath.join(root, file), NodePath.join(checkout, file));
      }
      // Link workspace/runtime packages directly rather than copying and deleting them, which
      // preserves sibling resolution on Windows and avoids EISDIR on copied directory junctions.
      for (const name of linkedPackages) {
        if (name === "vite-plus") continue;
        removePathWithoutFollowingLinks(NodePath.join(modules, name));
        linkPackage(modules, name);
      }
      const store = (name: string) => NodePath.join(modules, ".pnpm", name, "node_modules");
      const vitePlus = NodeFS.realpathSync(
        NodePath.join(import.meta.dirname, "node_modules/vite-plus"),
      );
      const copies = new Map([
        ["vite-plus", vitePlus],
        ["vitest", NodeFS.realpathSync(NodePath.join(NodePath.dirname(vitePlus), "vitest"))],
      ]);
      for (const [name, shared] of copies) {
        copyKeepingLinks(shared, NodePath.join(store(name), name), true);
        const dependencies = NodePath.dirname(shared);
        for (const entry of NodeFS.readdirSync(dependencies)) {
          for (const dependency of entry.startsWith("@")
            ? NodeFS.readdirSync(NodePath.join(dependencies, entry)).map(
                (scoped) => `${entry}/${scoped}`,
              )
            : [entry]) {
            if (dependency === name) continue;
            const link = NodePath.join(store(name), dependency);
            NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
            NodeFS.symlinkSync(
              copies.has(dependency)
                ? NodePath.join(store(dependency), dependency)
                : NodeFS.realpathSync(NodePath.join(dependencies, dependency)),
              link,
              "junction",
            );
          }
        }
      }
      removePathWithoutFollowingLinks(NodePath.join(modules, "vite-plus"));
      NodeFS.symlinkSync(
        NodePath.join(store("vite-plus"), "vite-plus"),
        NodePath.join(modules, "vite-plus"),
        "junction",
      );
      return checkout;
    },
    run(
      failStep = "",
      editStep = "",
      editFile = source,
      checkArgs: ReadonlyArray<string> = [],
      extraEnv?: Record<string, string | undefined>,
      checkout = root,
      base: string | null = "HEAD",
    ) {
      countCheckRun();
      return spawnCheckRun(
        process.execPath,
        [
          "scripts/check-changed.ts",
          ...(base === null ? [] : [base]),
          ...(checkArgs.includes("--concurrency") ? [] : ["--concurrency", "6"]),
          ...checkArgs,
        ],
        {
          cwd: checkout,
          encoding: "utf8",
          env: checkEnv(checkout, {
            CHECK_CHANGED_SLOT_BUDGET: fixtureSlotBudget(checkArgs),
            FAIL_STEP: failStep,
            EDIT_STEP: editStep,
            EDIT_FILE: NodePath.join(root, editFile),
            ...extraEnv,
          }),
        },
      );
    },
    spawn(
      checkArgs: ReadonlyArray<string> = [],
      extraEnv?: Record<string, string | undefined>,
      checkout = root,
    ) {
      countCheckRun();
      return NodeChildProcess.spawn(
        process.execPath,
        [
          "scripts/check-changed.ts",
          "HEAD",
          ...(checkArgs.includes("--concurrency") ? [] : ["--concurrency", "6"]),
          ...checkArgs,
        ],
        {
          cwd: checkout,
          stdio: ["ignore", "pipe", "pipe"],
          timeout: CHECK_RUN_MS,
          env: checkEnv(checkout, {
            CHECK_CHANGED_SLOT_BUDGET: fixtureSlotBudget(checkArgs),
            FAIL_STEP: "",
            EDIT_STEP: "",
            EDIT_FILE: NodePath.join(root, source),
            ...extraEnv,
          }),
        },
      );
    },
    calls: (): Array<{ args: Array<string>; cwd: string }> =>
      recorded().map(({ args, cwd }) => ({ args, cwd })),
    /** The cache each `vp run` of these arguments used. */
    cachesOf: (args: string) =>
      recorded().flatMap((call) => (call.args.join(" ") === args ? [call.cachePath] : [])),
    // The budget folder is the fixture's own, inherited on purpose so a nested check:changed shares it.
    settings: (): Array<Record<string, string>> =>
      recorded().map(({ settings: { CHECK_CHANGED_BUDGET_DIR: _own, ...settings } }) => settings),
    testWorkers: (cwd: string): Array<string | undefined> =>
      recorded()
        .filter((call) => call.cwd === cwd && call.args.includes("test-cache"))
        .map(({ workers }) => workers),
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
      NodeFS.rmSync(records, { recursive: true, force: true });
      NodeFS.rmSync(host, { recursive: true, force: true });
      for (const checkout of worktrees) NodeFS.rmSync(checkout, { recursive: true, force: true });
    },
  };
}

// Its caller's check:changed, landing-turn and Windows job settings, in either case, reach no step.
it("checks changed source paths through the Windows launcher with a fixed step budget", () => {
  using project = launcherFixture({
    check_changed_concurrency: "1",
    CHECK_CHANGED_BASE: "origin/main",
    t3_landing_turn: "turn",
    T3_LANDING_TURN_MAIN: "main",
    t3_windows_check_part: "tests",
    T3_WINDOWS_CHECK_TESTS: "scripts/check-changed.test.ts",
  });
  project.write(project.source, "export const value = 2;\n");
  project.write(".repos/vendor/index.ts", "export const vendored = 1;\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  expect(calls.some(({ args }) => args.includes(".repos/vendor/index.ts"))).toBe(false);
  expect(calls.find(({ args }) => args[0] === "lint")).toEqual({
    args: ["lint", "--no-error-on-unmatched-pattern", project.source],
    cwd: project.root,
  });
  expect(calls.some(({ args }) => args[0] === "fmt" && args.includes(project.source))).toBe(true);
  expect(calls.some(({ args }) => args[0] === "run" && args.includes("typecheck"))).toBe(true);
  for (const task of ["licenses:check", "knip:check:files", "knip:check:exports"]) {
    expect(calls.some(({ args }) => args.join(" ") === `${REPLAYABLE} ${task}`)).toBe(true);
  }
  expect(calls.filter(({ args }) => args[0] === "install")).toEqual([
    { args: ["install", "--frozen-lockfile", "--prefer-offline"], cwd: project.root },
  ]);
  expect(result.stdout).toContain("fixture stdout: lint");
  expect(result.stdout).toContain("fixture stderr: lint");
  for (const step of project.settings()) expect(step).toEqual({});
});

it("lints an Astro component and runs knip when only it changed", () => {
  using project = launcherFixture();
  const page = "packages/example/Page.astro";
  project.write(page, "---\nconst title = 1;\n---\n<h1>{title}</h1>\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  expect(calls.find(({ args }) => args[0] === "lint")?.args).toEqual([
    "lint",
    "--no-error-on-unmatched-pattern",
    page,
  ]);
  const commands = calls.map(({ args }) => args);
  for (const task of ["knip:check:files", "knip:check:exports"]) {
    expect(commands).toContainEqual([...REPLAYABLE.split(" "), task]);
  }
});

it("routes a manifest-only change to the repository command guard through the launcher", () => {
  using project = launcherFixture();
  const marker = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-check-guard-"));
  using _marker = {
    [Symbol.dispose]: () => NodeFS.rmSync(marker, { recursive: true, force: true }),
  };
  const ran = NodePath.join(marker, "ran");
  const guard = "scripts/command-arguments.test.ts";
  project.write(
    guard,
    `import { writeFileSync } from "node:fs";\nimport { it } from "vite-plus/test";\nit("passes", () => writeFileSync(${JSON.stringify(ran)}, ""));\n`,
  );
  project.write(
    "scripts/unrelated.test.ts",
    `import { it } from "vite-plus/test";\nit("fails", () => {\n  throw new Error("ran");\n});\n`,
  );
  project.commit("add the guard and an unrelated test");
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", scripts: { verify: "node ./verify.ts" } }),
  );

  // No cache input covers the listing the guard reads, so an unchanged checkout runs it again.
  for (const attempt of ["first", "repeated"]) {
    const result = project.run();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("pass  test (1 files)");
    expect(NodeFS.existsSync(ran), `${attempt} run`).toBe(true);
    NodeFS.rmSync(ran);
  }
});

it("finds sibling tests once each, in any case or Unicode form Git spells them", () => {
  const directory = "packages/example";
  const test = `${directory}/related.test.ts`;
  const code = [
    `${directory}/related.ts`,
    test,
    `${directory}/caf\u00e9.ts`,
    `${directory}/stra\u00dfe.ts`,
    `${directory}/Lib/thing.ts`,
  ];
  const files = [
    ...code,
    `${directory}/related.spec.ts`,
    `${directory}/cafe\u0301.test.ts`,
    `${directory}/STRA\u1e9eE.test.ts`,
    `${directory}/nested/related.test.ts`,
    `${directory}/lib/thing.test.ts`,
  ];
  assert.deepStrictEqual(
    [...adjacentTests(files, code)],
    [
      test,
      `${directory}/related.spec.ts`,
      `${directory}/cafe\u0301.test.ts`,
      `${directory}/STRA\u1e9eE.test.ts`,
      `${directory}/lib/thing.test.ts`,
    ],
  );
});

it("leaves out vendored tests, changed or beside a changed file", () => {
  const directory = ".repos/effect-smol/packages/effect";
  const code = [`${directory}/Schema.ts`, `${directory}/Schema.test.ts`];
  assert.deepStrictEqual([...adjacentTests(code, code)], []);
  // A case-insensitive checkout can list a changed file in another case than the disk or its tests.
  const changed = [".REPOS/vendor/Foo.ts", ".REPOS/vendor/Bar.test.ts"];
  assert.deepStrictEqual(
    [...adjacentTests([...changed, ".repos/vendor/Foo.test.ts"], changed)],
    [],
  );
});

// Git ignores a scratch test, which a commit of the checkout leaves out.
it("leaves out a sibling test that Git ignores", () => {
  using project = launcherFixture();
  const ignore = NodePath.join(project.root, ".gitignore");
  project.write(".gitignore", `${NodeFS.readFileSync(ignore, "utf8")}scratch.test.ts\n`);
  project.write("scratch.ts", "export const value = 1;\n");
  project.git("add", ".");
  project.git("commit", "-m", "scratch");
  project.write("scratch.ts", "export const value = 2;\n");
  project.write(
    "scratch.test.ts",
    `import { it } from "vite-plus/test";\nit("fails", () => {\n  throw new Error("ran");\n});\n`,
  );
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
});

// No import reaches app/use.test.ts, so only its name beside app/use.ts selects it.
it("runs the tests beside a file that a changed dependency patch affects", () => {
  using project = launcherFixture();
  project.write(
    "pnpm-workspace.yaml",
    "packages:\n  - packages/*\npatchedDependencies:\n  dep-a@1.0.0: patches/dep-a@1.0.0.patch\n",
  );
  project.write(
    "pnpm-lock.yaml",
    "snapshots:\n\n  dep-a@1.0.0: {}\n\n  dep-b@1.0.0:\n    dependencies:\n      dep-a: 1.0.0\n",
  );
  project.write("patches/dep-a@1.0.0.patch", "old\n");
  project.write("app/use.ts", 'import { b } from "dep-b/sub";\n');
  project.write(
    "app/use.test.ts",
    `import { it } from "vite-plus/test";\nit("passes", () => {});\n`,
  );
  project.write("app/other.ts", "export const other = 1;\n");
  project.write(
    "app/other.test.ts",
    `import { it } from "vite-plus/test";\nit("fails", () => {\n  throw new Error("ran");\n});\n`,
  );
  project.git("add", ".");
  project.git("commit", "-m", "patched dependency");
  project.write("patches/dep-a@1.0.0.patch", "new\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("pass  test");
});

// Only a disk that tells case apart holds a name other than the one Git records.
it.runIf(isLinuxHost)(
  "stops at a file the checked tree holds under a name the disk does not",
  () => {
    using project = launcherFixture();
    project.write("Src/old.ts", "export const old = 1;\n");
    project.git("add", ".");
    project.git("commit", "-m", "source");
    project.git("config", "core.ignoreCase", "true");
    project.write(
      "src/new.test.ts",
      `import { it } from "vite-plus/test";\nit("fails", () => {\n  throw new Error("ran");\n});\n`,
    );
    const result = project.run();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout + result.stderr).toContain("the checked tree holds Src/new.test.ts");
  },
);

it("runs the tests the checkout holds when the index names others", () => {
  using project = launcherFixture();
  const passing = `import { it } from "vite-plus/test";\nit("passes", () => {});\n`;
  project.write("old/a.test.ts", passing);
  project.write(".github/scripts/base.cjs", "module.exports = 1;\n");
  project.write(".github/scripts/user.cjs", 'module.exports = require("./base.cjs");\n');
  project.write(".github/scripts/user.test.cjs", 'require("./user.cjs");\n');
  project.git("add", ".");
  project.git("commit", "-m", "tests");
  // A file replaces a tracked directory, and the test beside an importer is deleted.
  NodeFS.rmSync(NodePath.join(project.root, "old"), { recursive: true });
  project.write("old", "a file\n");
  NodeFS.rmSync(NodePath.join(project.root, ".github/scripts/user.test.cjs"));
  project.write(".github/scripts/base.cjs", "module.exports = 2;\n");
  project.write("fixture.test.ts", passing);
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("pass  test");
  expect(project.calls().filter(({ args }) => args.includes("--test"))).toEqual([]);
});

it("runs node:test files at most as many at once as the budget slots the step holds", () => {
  using project = launcherFixture();
  for (const name of ["a", "b", "c"]) {
    project.write(`.github/scripts/${name}.test.cjs`, "module.exports = 1;\n");
  }
  const result = project.run("", "", project.source, ["--concurrency", "1"]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const nodeTest = project.calls().find(({ args }) => args.includes("--test"));
  expect(nodeTest?.args).toContain("--test-concurrency=1");
});

it("reports the failing node:test case in check metrics", () => {
  using project = launcherFixture();
  const metricsFile = NodePath.join(project.root, ".git", "test-metrics.json");
  project.write(
    ".github/scripts/example.test.cjs",
    `const { test } = require("node:test");
     test("known failure", { todo: true }, () => { throw new Error("expected todo"); });
     test("rejects invalid input", () => { throw new Error("failed assertion"); });`,
  );
  project.write(".github/scripts/broken-module.test.cjs", 'throw new Error("file setup failed");');
  const result = project.run("", "", project.source, [], {
    CHECK_CHANGED_METRICS_FILE: metricsFile,
    RUN_NODE_TESTS: "1",
  });
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("failed assertion");
  expect(result.stdout).not.toContain("__T3_TEST_FAILURE__=");
  expect(JSON.parse(NodeFS.readFileSync(metricsFile, "utf8")).failedSteps).toEqual([
    {
      name: "node --test (2 files)",
      outcome: "FAIL",
      failedTests: [
        { file: ".github/scripts/broken-module.test.cjs", name: "(file)" },
        { file: ".github/scripts/example.test.cjs", name: "rejects invalid input" },
      ],
    },
  ]);
});

it("runs node --test before Vitest, stops remaining slow steps under CHECK_CHANGED_FAIL_FAST=1, takes the landing turn from CHECK_CHANGED_PROMOTION_FILE, keeps both out of step environments and records checkMode", () => {
  using project = launcherFixture();
  const metricsFile = NodePath.join(project.root, ".git", "fail-fast-metrics.json");
  const promotionFile = NodePath.join(project.root, ".git", "turn");
  NodeFS.writeFileSync(promotionFile, "");
  project.write(project.source, "export const value = 2;\n");
  project.write(
    "packages/example/example.test.ts",
    `import { expect, it } from "vite-plus/test";
     it("never sees the landing's variables", () => {
       expect(process.env.CHECK_CHANGED_FAIL_FAST).toBeUndefined();
       expect(process.env.CHECK_CHANGED_PROMOTION_FILE).toBeUndefined();
       expect(process.env.CHECK_CHANGED_SLOT_BUDGET).toBeUndefined();
       expect(process.env.CHECK_CHANGED_SLOT_PRIORITY).toBeUndefined();
     });`,
  );
  project.write(
    ".github/scripts/passing.test.cjs",
    `const { test } = require("node:test");
     const assert = require("node:assert/strict");
     test("strips the landing's env", () => {
       const progress = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(metricsFile)}, "utf8"));
       assert.equal(progress.complete, false);
       assert.ok(progress.steps.some(step => step.name === "lint" && step.outcome === "pass"));
       assert.equal(process.env.CHECK_CHANGED_FAIL_FAST, undefined);
       assert.equal(process.env.CHECK_CHANGED_PROMOTION_FILE, undefined);
       assert.equal(process.env.CHECK_CHANGED_SLOT_BUDGET, undefined);
       assert.equal(process.env.CHECK_CHANGED_SLOT_PRIORITY, undefined);
     });`,
  );

  // Under --concurrency 1, steps run and log one by one in list order: node --test before Vitest.
  const passing = project.run("", "", project.source, ["--concurrency", "1"], {
    CHECK_CHANGED_FAIL_FAST: "1",
    CHECK_CHANGED_METRICS_FILE: metricsFile,
    CHECK_CHANGED_PROMOTION_FILE: promotionFile,
    CHECK_CHANGED_SLOT_PRIORITY: "1",
    RUN_NODE_TESTS: "1",
  });
  expect(passing.status, passing.stdout + passing.stderr).toBe(0);
  const nodeFinishedAt = passing.stdout.indexOf("> vp node --test (1 files)");
  const vitestFinishedAt = passing.stdout.indexOf("> vp test (1 files)");
  expect(nodeFinishedAt).toBeGreaterThanOrEqual(0);
  expect(vitestFinishedAt).toBeGreaterThan(nodeFinishedAt);
  expect(
    project
      .settings()
      .filter(
        (settings) =>
          "CHECK_CHANGED_FAIL_FAST" in settings ||
          "CHECK_CHANGED_PROMOTION_FILE" in settings ||
          "CHECK_CHANGED_SLOT_BUDGET" in settings ||
          "CHECK_CHANGED_SLOT_PRIORITY" in settings,
      ),
  ).toEqual([]);
  expect(JSON.parse(NodeFS.readFileSync(metricsFile, "utf8"))).toEqual({
    schema: 1,
    complete: true,
    steps: expect.any(Array),
    slotWaitMs: 0,
    turnSlotWaitMs: 0,
    failedSteps: [],
    checkMode: "fail-fast",
    // The changed test's group, and its own run in random order.
    testCache: { hits: 0, misses: 2, publishMs: expect.any(Number) },
  });

  // With CHECK_CHANGED_FAIL_FAST=1 and no T3_LANDING_TURN, a failing node --test stops the Vitest
  // step while static checks (format, lint, typecheck) still finish.
  project.write(
    ".github/scripts/passing.test.cjs",
    `const { test } = require("node:test");
     test("fails early", () => { throw new Error("boom"); });`,
  );
  const failedMetrics = NodePath.join(project.root, ".git", "fail-fast-failed-metrics.json");
  const failed = project.run("", "", project.source, ["--concurrency", "1"], {
    CHECK_CHANGED_FAIL_FAST: "1",
    CHECK_CHANGED_METRICS_FILE: failedMetrics,
    RUN_NODE_TESTS: "1",
  });
  expect(failed.status, failed.stdout + failed.stderr).toBe(1);
  expect(failed.stdout).toContain("pass  lint");
  expect(failed.stdout).toContain("FAIL  node --test (1 files)");
  expect(failed.stdout).toContain("STOPPED  test (1 files)");
  expect(failed.stdout).toContain("stopped after node --test (1 files) ended FAIL");
  expect(JSON.parse(NodeFS.readFileSync(failedMetrics, "utf8"))).toEqual({
    schema: 1,
    complete: true,
    steps: expect.any(Array),
    slotWaitMs: 0,
    failedSteps: [
      {
        name: "node --test (1 files)",
        outcome: "FAIL",
        failedTests: [{ file: ".github/scripts/passing.test.cjs", name: "fails early" }],
      },
    ],
    checkMode: "fail-fast",
  });
});

it("keeps different --concurrency invocations inside one host-sized slot pool from machine check policy without CHECK_CHANGED_SLOT_BUDGET", () => {
  using project = launcherFixture();
  const agentsDir = NodePath.join(project.home, ".agents");
  NodeFS.mkdirSync(agentsDir, { recursive: true });
  const hostname = NodeOS.hostname();
  NodeFS.writeFileSync(
    NodePath.join(agentsDir, "fleet.json"),
    JSON.stringify({ machines: { [hostname]: { os: "macos", category: "personal-laptop" } } }),
  );
  NodeFS.writeFileSync(
    NodePath.join(agentsDir, "machine-config.json"),
    JSON.stringify({
      machines: {
        [hostname]: {
          check_slots: {
            slots: 2,
            nice: 10,
            max_workers: 4,
            min_available_memory_gib: 6,
            workloads: ["node", "ts", "vitest"],
          },
        },
      },
    }),
  );
  project.write(project.source, "export const value = 2;\n");
  NodeFS.mkdirSync(project.budgetDir, { recursive: true });
  const holdSlot = (index: number) => {
    const db = new NodeSqlite.DatabaseSync(
      NodePath.join(project.budgetDir, `slot-${index}.sqlite`),
    );
    db.exec("BEGIN EXCLUSIVE;");
    return db;
  };
  {
    using _slot0 = holdSlot(0);
    using _slot1 = holdSlot(1);
    const narrow = project.run("", "", project.source, ["--concurrency", "2"], {
      CHECK_CHANGED_SLOT_BUDGET: undefined,
    });
    expect(narrow.status, narrow.stdout + narrow.stderr).toBe(0);
  }
  const wide = project.run("", "", project.source, ["--concurrency", "6"], {
    CHECK_CHANGED_SLOT_BUDGET: undefined,
  });
  expect(wide.status, wide.stdout + wide.stderr).toBe(0);
  const slotFiles = NodeFS.readdirSync(project.budgetDir)
    .filter((name) => /^slot-\d+\.sqlite$/.test(name))
    .toSorted();
  expect(slotFiles).toEqual(["slot-0.sqlite", "slot-1.sqlite", "slot-2.sqlite", "slot-3.sqlite"]);
});

it.each([
  ["format", "fmt"],
  ["lint", "lint"],
  ["typecheck example", REPLAYABLE_TYPECHECK],
])("ends a run that waits for its first slot when %s fails", (name, failStep) => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  NodeFS.mkdirSync(project.budgetDir, { recursive: true });
  using slot = new NodeSqlite.DatabaseSync(NodePath.join(project.budgetDir, "slot-0.sqlite"));
  slot.exec("BEGIN EXCLUSIVE;");
  const result = project.run(failStep, "", project.source, ["--concurrency", "1"]);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain(`FAIL  ${name}`);
  expect(result.stdout).toContain("STOPPED  release notes");
  expect(result.stdout).toContain("STOPPED: a check that needs no slot failed");
  // The steps that need a slot never started.
  const needSlot = project.calls().filter(({ args }) => /knip|release-notes/.test(args.join(" ")));
  expect(needSlot).toEqual([]);
});

const windowsTests = (...files: Array<string>) => ({
  T3_WINDOWS_CHECK_PART: "tests",
  T3_WINDOWS_CHECK_TESTS: files.join("\n"),
  RUN_NODE_TESTS: "1",
});
const failingTest = `import { it } from "vite-plus/test";\nit("fails", () => {\n  throw new Error("ran");\n});\n`;

it("runs Cursor cleanup uncached on an unsharded Windows shadow replay", () => {
  using project = launcherFixture();
  project.write(
    "packages/provider-cursor/src/server/adapter.test.ts",
    `import { it, expect } from "vite-plus/test";
    it("gets the receipt", () => expect(process.env.T3_CI_WINDOWS_RECEIPT).toBeTruthy());`,
  );
  const result = project.run("", "", project.source, [], {
    T3_CI_WINDOWS_RECEIPT: NodePath.join(project.root, ".git", "shadow"),
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("T3_CHECK_CHANGED_TEST_REQUEST= ");
});

it("runs every test file a Windows job names, past a failure, and nothing else", () => {
  using project = launcherFixture();
  const metricsFile = NodePath.join(project.root, ".git", "named-tests-metrics.json");
  project.write(project.source, "export const value = 2;\n");
  project.write(
    "packages/example/named.test.ts",
    `import { it } from "vite-plus/test";\nit("passes", () => {});\n`,
  );
  project.write("packages/example/unnamed.test.ts", failingTest);
  // Vite+ withholds the list from its groups by itself, but a node --test step inherits this command's environment.
  project.write(
    ".github/scripts/named.test.cjs",
    `const { test } = require("node:test");
     test("fails first", () => { throw new Error("boom"); });
     test("never sees the list", () => {
       require("node:assert/strict").equal(process.env.T3_WINDOWS_CHECK_TESTS, undefined);
     });`,
  );
  const result = project.run("", "", project.source, ["--concurrency", "1"], {
    ...windowsTests(".github/scripts/named.test.cjs", "packages/example/named.test.ts"),
    CHECK_CHANGED_METRICS_FILE: metricsFile,
  });
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const summary = result.stdout.slice(result.stdout.indexOf("check:changed summary"));
  expect(summary.match(/^ {2}(?:pass|FAIL|STOPPED|TIMEOUT) .*(?= {2})/gm)).toEqual([
    "  FAIL  node --test (1 files)",
    "  pass  test (1 files)",
  ]);
  expect(JSON.parse(NodeFS.readFileSync(metricsFile, "utf8"))).toMatchObject({
    checkMode: "full",
    failedSteps: [
      { failedTests: [{ file: ".github/scripts/named.test.cjs", name: "fails first" }] },
    ],
  });
});

it("gives each node --test file to one numbered Windows part, none to its checks, and all to a whole run", () => {
  using project = launcherFixture();
  const files = ["a", "b", "c", "d", "e"].map((name) => `.github/scripts/${name}.test.cjs`);
  for (const file of files) project.write(file, "");
  const planned = (part?: string) => {
    const before = project.calls().length;
    const result = project.run("", "", project.source, [], {
      T3_WINDOWS_CHECK_PART: part,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(project.calls().length).toBeGreaterThan(before);
    return /node --test \((\d+) files\)/.exec(result.stdout)?.[1];
  };
  expect(["1/2", "2/2", "checks"].map(planned)).toEqual(["3", "2", undefined]);
  const ran = () =>
    project
      .calls()
      .filter(({ args }) => args.slice(0, 3).join(" ") === "exec node --test")
      .flatMap(({ args }) => args.filter((arg) => arg.endsWith(".test.cjs")))
      .toSorted();
  expect(ran()).toEqual(files);
  expect(planned()).toBe("5");
});

it("fails a Windows job whose named test file its package leaves out, and runs the others", () => {
  using project = launcherFixture();
  project.write(
    "packages/example/vite.config.mjs",
    `export default { test: { include: ["**/*.test.ts"], exclude: ["left-out.test.ts"] } };\n`,
  );
  project.write("packages/example/left-out.test.ts", failingTest);
  const chaos = "apps/server/integration/upgradeChaos.integration.test.ts";
  project.write(chaos, failingTest);
  project.write("apps/server/package.json", '{"scripts":{"test":"vp test run"}}');
  project.write(
    "apps/server/vite.config.mjs",
    'export default { test: { exclude: ["integration/**"] } };',
  );
  project.write(
    "packages/example/kept.test.ts",
    `import { it } from "vite-plus/test";\nit("kept ran", () => { console.log("kept test ran"); });\n`,
  );
  project.commit("tests");
  const edited = project.run("", "", project.source, [], {
    ...windowsTests(
      ":edited:packages/example/kept.test.ts",
      ":edited:packages/example/left-out.test.ts",
      ":edited:" + chaos,
    ),
    GITHUB_ACTIONS: "true",
  });
  expect(edited.status, edited.stdout + edited.stderr).toBe(0);
  expect(edited.stdout).toContain("kept test ran");
  expect(edited.stdout).toContain(chaos + " not run here (test_upgrade_chaos)");
  expect(edited.stdout).toContain(
    "::notice title=Windows edited test excluded::packages/example/left-out.test.ts not run here",
  );
  const result = project.run("", "", project.source, [], {
    ...windowsTests(":edited:packages/example/kept.test.ts", "packages/example/left-out.test.ts"),
    GITHUB_ACTIONS: "true",
  });
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("kept test ran");
  // The command that asked for the job reads its failures from GitHub's annotations.
  expect(result.stdout).toMatch(
    /^::error::Vitest did not discover: packages\/example\/left-out\.test\.ts\b/m,
  );
});

it("runs an unchanged test file a Windows job names, and records no push pass for it", () => {
  using project = launcherFixture();
  project.write(
    "packages/example/named.test.ts",
    `import { it } from "vite-plus/test";\nit("passes", () => {});\n`,
  );
  project.commit("a test");
  const named = windowsTests("packages/example/named.test.ts", "packages/example/named.test.ts");
  const result = project.run("", "", project.source, [], named);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("pass  test (1 files)");
  expect(result.stdout).not.toContain("push gate");
});

it.each([
  ["a file the commit does not hold", "packages/example/missing.test.ts"],
  ["a file that is no test", "packages/example/package.json"],
  ["no file", ""],
])("fails a Windows job that names %s", (_case, name) => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run("", "", project.source, [], windowsTests(name));
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain("T3_WINDOWS_CHECK_TESTS");
  expect(result.stderr).toContain(name);
  expect(result.stdout).not.toContain("check:changed summary");
});

// A landing counts its check's pass as the whole change's.
it.each([
  ["tests", { CHECK_CHANGED_FAIL_FAST: "1" }],
  ["checks", { CHECK_CHANGED_FAIL_FAST: "1" }],
  ["1/8", { T3_LANDING_TURN: "turn" }],
])("refuses to run only the Windows part %s for a landing", (part, landing) => {
  using project = launcherFixture();
  project.write("packages/example/named.test.ts", failingTest);
  const result = project.run("", "", project.source, [], {
    ...windowsTests("packages/example/named.test.ts"),
    T3_WINDOWS_CHECK_PART: part,
    ...landing,
  });
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain("T3_WINDOWS_CHECK_PART");
  expect(result.stdout).not.toContain("check:changed summary");
});

it("has a landing drop every setting of the run that starts it, apart from its share of the machine", () => {
  const inherited = Object.fromEntries(RUN_SCOPED_ENV.map((name) => [name, "1"]));
  expect(Object.keys(landingTurn.withoutManagedCheckEnv(inherited))).toEqual([
    "CHECK_CHANGED_SLOT_BUDGET",
    "CHECK_CHANGED_SLOT_PRIORITY",
  ]);
});

it("fails a run whose files changed while its checks ran", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run("", "lint");
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("pass  lint");
  expect(result.stdout).toContain("files changed while the checks ran");
  expect(result.stdout).toContain(`M\t${project.source}`);
});

it("records no push pass for a tree that changed before a cached result", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n// edited\n");
  const first = project.run();
  expect(first.status, first.stdout + first.stderr).toBe(0);
  project.write(project.source, "export const value = 2;\n");
  const result = project.run("", "install");
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("files changed while the checks ran");
  expect(result.stdout).toContain(`M\t${project.source}`);
  // The second run matched the cached pass, so it ran no lint of its own.
  expect(project.calls().filter(({ args }) => args[0] === "lint")).toHaveLength(1);
});

// Git for Windows records no executable bit for an untracked file.
it.skipIf(isWindowsHost)("checks again after an untracked file's mode changed", () => {
  using project = launcherFixture();
  const tool = "packages/example/tool.ts";
  project.write(tool, "export const tool = 1;\n");
  const first = project.run();
  expect(first.status, first.stdout + first.stderr).toBe(0);
  NodeFS.chmodSync(NodePath.join(project.root, tool), 0o755);
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(project.calls().filter(({ args }) => args[0] === "lint")).toHaveLength(2);
});

it("caches no pass for a file that appeared after the files were listed", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run("", "install", "packages/example/added.ts");
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("A\tpackages/example/added.ts");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it("reruns a stable group after an empty commit", () => {
  using project = launcherFixture();
  project.write(
    "fixture.test.ts",
    `import { it } from "vite-plus/test";
    import {execFileSync} from "node:child_process";
    it("reads the commit subject", () => console.log("subject=" + execFileSync("git", ["log", "-1", "--format=%s"], {encoding:"utf8"}).trim()));`,
  );
  const first = project.run();
  expect(first.status, first.stdout + first.stderr).toBe(0);
  expect(first.stdout).toContain("subject=fixture");
  project.git("commit", "--allow-empty", "-m", "different");
  const next = project.run();
  expect(next.status, next.stdout + next.stderr).toBe(0);
  expect(next.stdout).toContain("subject=different");
});

it.each(["USER", "T3_TEST_NU_PATH", "PLAYWRIGHT_CACHE_FIXTURE", "TZ"])(
  "delivers and fingerprints %s",
  (name) => {
    using project = launcherFixture();
    const [first, changed] = [NodePath.dirname(project.capabilities), NodeOS.tmpdir()];
    project.write(
      "fixture.test.ts",
      `import { it } from "vite-plus/test";
    it("reads the test environment", () => console.log("observed=" + JSON.stringify(process.env[${JSON.stringify(name)}])));`,
    );
    for (const value of [first, changed]) {
      const result = project.runCachedGroup("fixture.test.ts", { [name]: value });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(`observed=${JSON.stringify(value)}`);
    }
  },
);

it("isolates test TMPDIR without busting cache, removes leaked files on pass and fail, and sweeps stale temp dirs", () => {
  using project = launcherFixture();
  const outerTmp1 = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3o1-")),
  );
  const outerTmp2 = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3o2-")),
  );
  onTestFinished(() => {
    NodeFS.rmSync(outerTmp1, { recursive: true, force: true });
    NodeFS.rmSync(outerTmp2, { recursive: true, force: true });
  });

  const staleEpochSec = 1_600_000_000;
  const staleDir = NodePath.join(outerTmp1, "t3-cct-stale");
  const freshDir = NodePath.join(outerTmp1, "t3-cct-fresh");
  const unrelatedDir = NodePath.join(outerTmp1, "unrelated-stale");
  NodeFS.mkdirSync(freshDir, { recursive: true });
  for (const dir of [staleDir, unrelatedDir]) {
    NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.utimesSync(dir, staleEpochSec, staleEpochSec);
  }

  project.write(
    "fixture.test.ts",
    `import { chmodSync, readdirSync, statSync, writeFileSync } from "node:fs";
    import os from "node:os";
    import path from "node:path";
    import { it, expect } from "vite-plus/test";
    it("runs inside an isolated per-group temp dir", () => {
      const dir = process.env.TMPDIR ?? "";
      expect(dir).toBeTruthy();
      expect(process.env.TEMP).toBe(dir);
      expect(process.env.TMP).toBe(dir);
      expect(os.tmpdir()).toBe(dir);
      expect(path.basename(dir)).toMatch(/^g-/);
      expect(path.basename(path.dirname(dir))).toMatch(/^t3-cct-/);
      expect(readdirSync(dir).filter((entry) => entry.startsWith("t3-git-trace-"))).toEqual([]);
      const leaked = path.join(dir, "leaked.txt");
      writeFileSync(leaked, "left behind");
      if (process.platform !== "win32") {
        chmodSync(leaked, 0o2644);
        expect(statSync(leaked).mode & 0o7777).toBe(0o2644);
      }
      if (process.platform === "darwin") expect(statSync(leaked).gid).toBe(os.userInfo().gid);
      console.log("GROUP_TMP=" + dir);
    });`,
  );

  const first = project.run("", "", project.source, [], {
    TMPDIR: outerTmp1,
    TEMP: outerTmp1,
    TMP: outerTmp1,
  });
  expect(first.status, first.stdout + first.stderr).toBe(0);
  expect(first.stdout).toContain("pass  test (1 files)");
  const matched = /GROUP_TMP=(.+)/.exec(first.stdout);
  expect(matched, first.stdout).not.toBeNull();
  const groupTmp = matched![1]!.trim();
  const stepTmp = NodePath.dirname(groupTmp);
  const hostPlatform: NodeJS.Platform = isLinuxHost ? "linux" : isWindowsHost ? "win32" : "darwin";
  const expectedBase = selectTestTempBase(hostPlatform, undefined, outerTmp1);
  expect(NodePath.dirname(stepTmp)).toBe(expectedBase);
  expect(NodeFS.existsSync(groupTmp)).toBe(false);
  expect(NodeFS.existsSync(stepTmp)).toBe(false);
  expect(NodeFS.existsSync(staleDir)).toBe(false);
  expect(NodeFS.existsSync(freshDir)).toBe(true);
  expect(NodeFS.existsSync(unrelatedDir)).toBe(true);

  // @test-input ../.github/workflows/windows-suite-fork.yml
  const workflow = new URL("../.github/workflows/windows-suite-fork.yml", import.meta.url);
  const step = Schema.Struct({
    name: Schema.String,
    shell: Schema.optional(Schema.String),
    run: Schema.optional(Schema.String),
    env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  });
  const job = Schema.Struct({ steps: Schema.Array(step) });
  const { jobs } = Schema.decodeSync(
    fromYaml(Schema.Struct({ jobs: Schema.Record(Schema.String, job) })),
  )(NodeFS.readFileSync(workflow, "utf8"));
  for (const name of ["server", "upgrade", "web", "packages"]) {
    const steps = jobs[name]!.steps;
    const index = steps.findIndex((entry) => entry.name === "Test");
    const setup = steps[index - 1]!;
    const file = NodePath.join(outerTmp1, name);
    let vars: NodeJS.ProcessEnv = tempDirEnv(outerTmp1);
    if (setup.shell === "node {0}") {
      NodeFS.writeFileSync(file + ".tmp", setup.run!);
      NodeChildProcess.execFileSync(process.execPath, [file + ".tmp"], {
        cwd: NodePath.resolve(import.meta.dirname, ".."),
        env: { ...env, ...vars, GITHUB_ENV: file },
      });
      vars = NodeUtil.parseEnv(NodeFS.readFileSync(file, "utf8"));
    }
    const { TMP, TEMP } = { ...vars, ...steps[index]!.env };
    expect(TMP).toBe(TEMP);
    expect(NodeFS.statSync(TEMP!).isDirectory()).toBe(true);
    expect(TEMP!.length - outerTmp1.length, name).toBeGreaterThanOrEqual(
      groupTmp.length - expectedBase.length,
    );
  }

  const second = project.run("", "", project.source, [], {
    TMPDIR: outerTmp2,
    TEMP: outerTmp2,
    TMP: outerTmp2,
  });
  expect(second.status, second.stdout + second.stderr).toBe(0);
  expect(second.stdout).toContain("pass  test (1 files)");
  expect(second.stdout).toContain("cache hit, replaying");
  expect(NodeFS.readdirSync(outerTmp2)).toEqual([]);

  project.write(
    "fixture.test.ts",
    `import { writeFileSync } from "node:fs";
    import path from "node:path";
    import { it } from "vite-plus/test";
    it("leaves a file behind and fails", () => {
      const dir = process.env.TMPDIR!;
      console.log("FAIL_TMP=" + dir);
      writeFileSync(path.join(dir, "leaked-on-fail.txt"), "boom");
      throw new Error("expected failure");
    });`,
  );
  const failed = project.run("", "", project.source, [], {
    TMPDIR: outerTmp2,
    TEMP: outerTmp2,
    TMP: outerTmp2,
  });
  expect(failed.status, failed.stdout + failed.stderr).toBe(1);
  expect(failed.stdout).toContain("FAIL  test (1 files)");
  const failMatched = /FAIL_TMP=(.+)/.exec(failed.stdout);
  expect(failMatched, failed.stdout).not.toBeNull();
  const failGroupTmp = failMatched![1]!.trim();
  expect(NodeFS.existsSync(failGroupTmp)).toBe(false);
  expect(NodeFS.existsSync(NodePath.dirname(failGroupTmp))).toBe(false);
  expect(NodeFS.readdirSync(outerTmp2)).toEqual([]);
});

it("isMountExecutable parses /proc/self/mountinfo longest-prefix mounts, octal escapes, and noexec options", () => {
  const baseMountInfo = [
    "29 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
    "26 29 0:5 / /dev rw,nosuid,noexec,relatime shared:2 - devtmpfs udev rw",
    "31 26 0:26 / /dev/shm rw,nosuid,nodev shared:4 - tmpfs tmpfs rw,inode64",
    "32 26 0:27 / /dev/shm2 rw,nosuid,nodev,noexec shared:5 - tmpfs tmpfs rw",
    "33 29 0:28 / /mnt/my\\040shm rw,nosuid,nodev - tmpfs tmpfs rw",
  ].join("\n");

  // Deepest mount (/dev/shm) overrides /dev's noexec; sibling /dev/shm2 does not match /dev/shm.
  expect(isMountExecutable(baseMountInfo, "/dev/shm")).toBe(true);
  expect(isMountExecutable(baseMountInfo, "/dev/shm/")).toBe(true);
  expect(isMountExecutable(baseMountInfo, "/dev/shm/sub")).toBe(true);
  expect(isMountExecutable(baseMountInfo, "/dev/other")).toBe(false);
  expect(isMountExecutable(baseMountInfo, "/dev/shm2")).toBe(false);
  expect(isMountExecutable(baseMountInfo, "/mnt/my shm")).toBe(true);

  // noexec in VFS mount options (field 6, index 5) rejects the mount.
  const vfsNoexec = [
    "29 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
    "31 26 0:26 / /dev/shm rw,nosuid,nodev,noexec shared:4 - tmpfs tmpfs rw",
  ].join("\n");
  expect(isMountExecutable(vfsNoexec, "/dev/shm")).toBe(false);

  // noexec in superblock options (after ` - <fstype> <source> `) rejects the mount.
  const superNoexec = [
    "29 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
    "31 26 0:26 / /dev/shm rw,nosuid,nodev shared:4 - tmpfs tmpfs rw,noexec,inode64",
  ].join("\n");
  expect(isMountExecutable(superNoexec, "/dev/shm")).toBe(false);

  // Later mount at the same mount point (overmount) wins.
  const overmounted = [
    "31 26 0:26 / /dev/shm rw,nosuid,nodev shared:4 - tmpfs tmpfs rw",
    "40 31 0:29 / /dev/shm rw,nosuid,nodev,noexec shared:9 - tmpfs tmpfs rw",
  ].join("\n");
  expect(isMountExecutable(overmounted, "/dev/shm")).toBe(false);

  // Empty or non-matching mountinfo fails closed.
  expect(isMountExecutable("", "/dev/shm")).toBe(false);
  expect(isMountExecutable("26 29 0:5 / /run rw,nosuid - tmpfs tmpfs rw", "/dev/shm")).toBe(false);
});

it("selectTestTempBase checks /dev/shm directory, mountinfo noexec, free space, and POSIX /tmp headroom", () => {
  const shortFallback = "/fallback/tmp";
  const longMacFallback = "/private/var/folders/ab/cdefghijklmnopqrstuvwxyz123456/T";
  const execMountInfo = [
    "29 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
    "31 26 0:26 / /dev/shm rw,nosuid,nodev shared:4 - tmpfs tmpfs rw,inode64",
  ].join("\n");
  const vfsNoexecMountInfo = [
    "29 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
    "31 26 0:26 / /dev/shm rw,nosuid,nodev,noexec shared:4 - tmpfs tmpfs rw",
  ].join("\n");
  const superNoexecMountInfo = [
    "29 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
    "31 26 0:26 / /dev/shm rw,nosuid,nodev shared:4 - tmpfs tmpfs rw,noexec",
  ].join("\n");
  const statOf = (bytes: number) => () => ({ bsize: 4096, bavail: bytes / 4096 });
  const linuxProbes = (
    overrides: Parameters<typeof selectTestTempBase>[1] = {},
  ): Parameters<typeof selectTestTempBase>[1] => ({
    isShmDir: () => true,
    shmRealpath: () => "/dev/shm",
    readMountInfo: () => execMountInfo,
    shmStatFs: statOf(4 * GiB),
    isShortTmpWritable: () => false,
    ...overrides,
  });

  // Linux accepts /dev/shm at >= 2 GiB free when writable directory and executable mount.
  expect(
    selectTestTempBase("linux", linuxProbes({ shmStatFs: statOf(2 * GiB) }), shortFallback),
  ).toBe("/dev/shm");
  expect(
    selectTestTempBase("linux", linuxProbes({ shmStatFs: statOf(4 * GiB) }), shortFallback),
  ).toBe("/dev/shm");
  // Rejects < 2 GiB free, non-directory/unwritable, statfs errors, noexec mounts, or unreadable mountinfo.
  expect(
    selectTestTempBase(
      "linux",
      linuxProbes({ shmStatFs: () => ({ bsize: 1, bavail: 2 * GiB - 1 }) }),
      shortFallback,
    ),
  ).toBe(shortFallback);
  expect(selectTestTempBase("linux", linuxProbes({ isShmDir: () => false }), shortFallback)).toBe(
    shortFallback,
  );
  expect(
    selectTestTempBase(
      "linux",
      linuxProbes({ readMountInfo: () => vfsNoexecMountInfo }),
      shortFallback,
    ),
  ).toBe(shortFallback);
  expect(
    selectTestTempBase(
      "linux",
      linuxProbes({ readMountInfo: () => superNoexecMountInfo }),
      shortFallback,
    ),
  ).toBe(shortFallback);
  expect(
    selectTestTempBase(
      "linux",
      linuxProbes({
        readMountInfo: () => {
          throw new Error("ENOENT");
        },
      }),
      shortFallback,
    ),
  ).toBe(shortFallback);
  expect(
    selectTestTempBase(
      "linux",
      linuxProbes({
        shmStatFs: () => {
          throw new Error("EACCES");
        },
      }),
      shortFallback,
    ),
  ).toBe(shortFallback);

  // macOS prefers /tmp when os.tmpdir() is long to preserve Unix socket sun_path headroom,
  // and falls back to os.tmpdir() when /tmp is unavailable or fallback is already short.
  const shmProbe = vi.fn(statOf(16 * GiB));
  expect(
    selectTestTempBase(
      "darwin",
      { shmStatFs: shmProbe, isShortTmpWritable: () => true },
      longMacFallback,
    ),
  ).toBe("/tmp");
  expect(
    selectTestTempBase(
      "darwin",
      { shmStatFs: shmProbe, isShortTmpWritable: () => false },
      longMacFallback,
    ),
  ).toBe(longMacFallback);
  expect(
    selectTestTempBase(
      "darwin",
      { shmStatFs: shmProbe, isShortTmpWritable: () => true },
      shortFallback,
    ),
  ).toBe(shortFallback);

  // Linux also uses /tmp when /dev/shm is rejected, /tmp is executable, and fallback is long,
  // but keeps fallback when /tmp itself is mounted noexec.
  expect(
    selectTestTempBase(
      "linux",
      linuxProbes({
        readMountInfo: () => vfsNoexecMountInfo,
        isShortTmpWritable: () => true,
        shortTmpRealpath: () => "/tmp",
      }),
      longMacFallback,
    ),
  ).toBe("/tmp");
  const bothNoexecMountInfo = [
    vfsNoexecMountInfo,
    "45 20 0:46 / /tmp rw,nosuid,nodev,noexec - tmpfs tmpfs rw",
  ].join("\n");
  expect(
    selectTestTempBase(
      "linux",
      linuxProbes({
        readMountInfo: () => bothNoexecMountInfo,
        isShortTmpWritable: () => true,
        shortTmpRealpath: () => "/tmp",
      }),
      longMacFallback,
    ),
  ).toBe(longMacFallback);

  // Windows never probes /dev/shm or /tmp even for long paths.
  const shortTmpProbe = vi.fn(() => true);
  expect(
    selectTestTempBase(
      "win32",
      { shmStatFs: shmProbe, isShortTmpWritable: shortTmpProbe },
      "C:\\Users\\developer\\AppData\\Local\\Temp\\long-subdir",
    ),
  ).toBe("C:\\Users\\developer\\AppData\\Local\\Temp\\long-subdir");
  expect(shmProbe).not.toHaveBeenCalled();
  expect(shortTmpProbe).not.toHaveBeenCalled();
});

it("rejects stale server duration keys when a test is renamed", () => {
  using project = launcherFixture();
  const old = "apps/server/src/old.test.ts";
  project.write(old, "export {};");
  project.write(
    "apps/server/src/testUtils/shardWeights.json",
    JSON.stringify({ [old]: { linux: 10 } }),
  );
  project.commit("record a server test");
  project.git("mv", old, "apps/server/src/renamed.test.ts");
  const check = project.run();
  expect(check.stdout + check.stderr).toContain(`Stale server test durations: ${old}`);
  expect(check.status).toBe(1);
});

it("runs apps/server groups in parallel chains with distinct group TMPDIRs and replays cache across chain counts and duration updates", () => {
  using project = launcherFixture();
  project.write("pnpm-workspace.yaml", "packages:\n  - packages/*\n  - apps/*\n");
  project.write(
    "apps/server/package.json",
    JSON.stringify({ name: "@t3tools/server", scripts: { test: "vp test run" } }) + "\n",
  );
  const sequencer = "apps/server/src/testUtils/weightedShardSequencer.ts";
  project.write(
    sequencer,
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", sequencer), "utf8"),
  );
  project.write(
    "apps/server/vite.config.ts",
    `
    import { WeightedShardSequencer } from "./src/testUtils/weightedShardSequencer.ts";
    export default { test: { sequence: { sequencer: WeightedShardSequencer } } };
  `,
  );
  const table = "apps/server/src/testUtils/shardWeights.json";
  project.write(table, "{}");
  project.commit("add server package");

  // These three names each hash-split into their own group under CHANGED_TEST_GROUP_SIZE = 4.
  const serverFiles = [
    "apps/server/p3.test.ts",
    "apps/server/p6.test.ts",
    "apps/server/p10.test.ts",
  ];
  for (const file of serverFiles) {
    project.write(
      file,
      `import { readdirSync, writeFileSync } from "node:fs";
      import os from "node:os";
      import path from "node:path";
      import { expect, it } from "vite-plus/test";
      it("runs in its own group temp dir", () => {
        const dir = os.tmpdir();
        expect(path.basename(dir)).toMatch(/^g-/);
        expect(path.basename(path.dirname(dir))).toMatch(/^t3-cct-/);
        expect(readdirSync(dir).filter((entry) => entry.startsWith("t3-git-trace-"))).toEqual([]);
        writeFileSync(path.join(dir, "probe.txt"), ${JSON.stringify(file)});
        console.log("SERVER_GROUP_TMP=" + dir);
      });\n`,
    );
  }

  // Nine fast steps precede testStep in launcherFixture; 15 total slots leave 6 for testStep (3 chains).
  const parallel = project.run("", "", project.source, ["--concurrency", "15"]);
  expect(parallel.status, parallel.stdout + parallel.stderr).toBe(0);
  expect(parallel.stdout).toContain("pass  test (3 files)");

  const testCacheCalls = project
    .calls()
    .filter(({ args }) => args.includes("test-cache") && args.includes("--concurrency-limit"));
  expect(testCacheCalls.length).toBeGreaterThanOrEqual(1);
  const firstLimitIndex = testCacheCalls[0]!.args.indexOf("--concurrency-limit");
  expect(Number(testCacheCalls[0]!.args[firstLimitIndex + 1])).toBe(3);

  const groupTmps = [...parallel.stdout.matchAll(/SERVER_GROUP_TMP=(.+)/g)].map((match) =>
    match[1]!.trim(),
  );
  // Each group, and each file's own run in random order after it.
  expect(groupTmps).toHaveLength(6);
  expect(new Set(groupTmps).size).toBe(6);
  const stepTmps = new Set(groupTmps.map((dir) => NodePath.dirname(dir)));
  expect(stepTmps.size).toBe(1);
  const [stepTmp] = [...stepTmps];
  const hostPlatform: NodeJS.Platform = isLinuxHost ? "linux" : isWindowsHost ? "win32" : "darwin";
  expect(NodePath.dirname(stepTmp!)).toBe(selectTestTempBase(hostPlatform));
  for (const dir of groupTmps) expect(NodeFS.existsSync(dir)).toBe(false);
  expect(NodeFS.existsSync(stepTmp!)).toBe(false);

  // Neither the timing data nor the resulting change in chain order is a test input.
  project.write(
    table,
    JSON.stringify({ [serverFiles[0]!]: { linux: 110, win32: 200, darwin: 150 } }),
  );
  const serial = project.run("", "", project.source, ["--concurrency", "1"]);
  expect(serial.status, serial.stdout + serial.stderr).toBe(0);
  expect(serial.stdout).toContain("pass  test (3 files)");
  expect(serial.stdout.match(/cache hit, replaying/g)).toHaveLength(6);
});

it("sizes serverGroups slots and concurrency-limit by actual apps/server group count rather than file count", () => {
  using project = launcherFixture();
  project.write("pnpm-workspace.yaml", "packages:\n  - packages/*\n  - apps/*\n");
  project.write(
    "apps/server/package.json",
    JSON.stringify({ name: "@t3tools/server", scripts: { test: "vp test run" } }) + "\n",
  );
  project.commit("add server package");

  // These four names all hash to non-zero mod CHANGED_TEST_GROUP_SIZE (4), so they form 1 group.
  for (const file of [
    "apps/server/g0.test.ts",
    "apps/server/g1.test.ts",
    "apps/server/g2.test.ts",
    "apps/server/g3.test.ts",
  ]) {
    project.write(
      file,
      `import { expect, it } from "vite-plus/test";
      it("passes", () => expect(1).toBe(1));\n`,
    );
  }

  const result = project.run("", "", project.source, ["--concurrency", "14"]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("pass  test (4 files)");

  const testCacheCalls = project
    .calls()
    .filter(({ args }) => args.includes("test-cache") && args.includes("--concurrency-limit"));
  expect(testCacheCalls.length).toBeGreaterThanOrEqual(1);
  const limitIndex = testCacheCalls[0]!.args.indexOf("--concurrency-limit");
  expect(Number(testCacheCalls[0]!.args[limitIndex + 1])).toBe(1);
});

it("reuses passes in another worktree with the same inputs and tracked environment, at another worker count", () => {
  using project = launcherFixture();
  // These two names hash into one group, which alone gets both workers.
  project.write(
    "clean.test.ts",
    `import { execSync } from "node:child_process";
     import { readFileSync } from "node:fs";
     import { isAbsolute } from "node:path";
     import { it, expect } from "vite-plus/test";
     it("reads a fixture in a clean environment", () => {
       expect(readFileSync("input.txt", "utf8")).toBe("pass");
       expect(process.env.INVOCATION_ID).toBeUndefined();
       expect(process.env.PLAYWRIGHT_CACHE_FIXTURE).toBe("present");
       expect(isAbsolute(process.env.PWD ?? "")).toBe(true);
       expect(execSync("fixture-tool", { cwd: "packages", encoding: "utf8" }).trim()).toBe("tool");
       expect(process.env.HOME || process.env.USERPROFILE).toBeTruthy();
     });
    `,
  );
  project.write("input.txt", "pass");
  project.write("second.test.ts", `import { it } from "vite-plus/test"; it("passes", () => {});`);
  project.write("node_modules/.bin/fixture-tool", "#!/bin/sh\necho tool\n");
  NodeFS.chmodSync(NodePath.join(project.root, "node_modules/.bin/fixture-tool"), 0o755);
  project.write("node_modules/.bin/fixture-tool.cmd", "@echo tool\r\n");

  const passthrough = { INVOCATION_ID: "first", PLAYWRIGHT_CACHE_FIXTURE: "present", TZ: "UTC" };
  const files = ["clean.test.ts", "second.test.ts", "input.txt"];
  project.write(
    "node_modules/.modules.yaml",
    JSON.stringify({ layoutVersion: 5, prunedAt: "first" }),
  );
  const firstCheckout = project.checkout(files);
  // Two workers here (7 preceding steps + 2 test slots under --concurrency 9) and one in the retry;
  // pass each checkout as PWD, which PowerShell leaves unset.
  const first = project.run(
    "",
    "",
    project.source,
    ["--concurrency", "9"],
    { ...passthrough, PWD: firstCheckout },
    firstCheckout,
  );
  expect(first.status, first.stdout + first.stderr).toBe(0);
  expect(first.stdout).toContain("pass  test (2 files)");
  expect(first.stdout).toMatch(/Slowest test groups run:[\s\S]*clean\.test\.ts/);
  expect(first.stdout).toMatch(/^ {2}[\d.]+m?s {2}--any-order clean\.test\.ts$/m);
  expect(project.testWorkers(firstCheckout)).toEqual(["2"]);

  project.write(
    "node_modules/.modules.yaml",
    JSON.stringify({ layoutVersion: 5, prunedAt: "second" }),
  );
  const retryCheckout = project.checkout(files);
  const repeat = project.run(
    "",
    "",
    project.source,
    ["--concurrency", "1"],
    { ...passthrough, INVOCATION_ID: "retry", PWD: retryCheckout },
    retryCheckout,
  );
  expect(repeat.status, repeat.stdout + repeat.stderr).toBe(0);
  expect(repeat.stdout).toContain("pass  test (2 files)");
  expect(repeat.stdout).toContain("cache hit, replaying");
  expect(repeat.stdout).not.toContain("Slowest test groups run:");
  expect(project.testWorkers(retryCheckout)).toEqual(["1"]);
  expect(NodeFS.readdirSync(NodePath.join(project.root, ".git/t3-check-changed/tests"))).toEqual([
    expect.stringMatching(/^one-[0-9a-f]{64}\.0$/),
  ]);
});

it("skips a test by the host capabilities the run probes, which key its cached result", () => {
  using project = launcherFixture();
  project.write(
    "fixture.test.ts",
    `import { it } from "vite-plus/test";
    import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
    it.skipIf(!symlinksSupported)("needs symlinks", () => { throw new Error("ran with symlinks"); });`,
  );
  // The run's probe finds no symlinks. The test skips by that even where its own probe, or a value
  // an outer run passed down, would find them, so the skip is cached under the right key.
  NodeFS.writeFileSync(
    project.capabilities,
    JSON.stringify({ symlinks: false, ipv6Loopback: true }),
  );
  const first = project.run("", "", undefined, [], {
    T3_TEST_HOST_CAPABILITIES: JSON.stringify({ symlinks: true, ipv6Loopback: true }),
  });
  expect(first.status, first.stdout + first.stderr).toBe(0);
  NodeFS.writeFileSync(
    project.capabilities,
    JSON.stringify({ symlinks: true, ipv6Loopback: true }),
  );
  // A malformed value an outer run passed down never reaches the run's own probe either.
  const next = project.run("", "", undefined, [], { T3_TEST_HOST_CAPABILITIES: "invalid" });
  expect(next.status, next.stdout + next.stderr).toBe(1);
  expect(next.stdout).toContain("ran with symlinks");
});

// workingTree runs Git with this process's environment, which a hook can point at another repository.
function isolateGit() {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("GIT_")) vi.stubEnv(name, undefined);
  }
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith("GIT_")) vi.stubEnv(name, value);
  }
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
}

const stateChangesWithMode = (
  kind: string,
  mode: string,
  fileMode: boolean,
  name: string,
  from = 0o755,
) =>
  Effect.gen(function* () {
    isolateGit();
    const project = yield* Effect.acquireDisposable(Effect.sync(() => fixture({})));
    const { git, root, write } = project;
    const tool = NodePath.join(root, name);
    const commit = (file = name) => {
      git("add", file);
      git("commit", "-m", "tool");
    };
    write(".gitignore", ".env*\n");
    commit(".gitignore");
    if (kind === "case-folded untracked") {
      write(name.toLowerCase(), "#!/bin/sh\necho other\n");
      commit(name.toLowerCase());
      git("config", "core.ignoreCase", "true");
    }
    write(name, "#!/bin/sh\necho tool\n");
    if (kind === "plain tracked") commit();
    if (kind === "symlink placeholder") {
      // Git checks a symlink out as a file holding its target where core.symlinks is false.
      git("config", "core.symlinks", "false");
      const blob = git("hash-object", "-w", name);
      git("update-index", "--add", "--cacheinfo", `120000,${blob},${name}`);
      commit();
    }
    if (kind.endsWith("embedded repository")) {
      const nested = NodePath.join(root, name.split("/")[0]!);
      for (const args of [["init"], ["add", "."], ["commit", "--allow-empty", "-m", "nested"]]) {
        git("-C", nested, ...args);
      }
    }
    NodeFS.chmodSync(tool, from);
    if (kind === "tracked") commit();
    git("config", "core.fileMode", String(fileMode));
    const objects = NodePath.join(root, ".git", "checked-objects");
    NodeFS.mkdirSync(objects);
    const state = Effect.suspend(() =>
      checkoutState({ root, objects, tree: workingTree(root, objects) }),
    ).pipe(
      Effect.map(({ hash }) => hash),
      Effect.provide(NodeServices.layer),
    );
    const before = yield* state;
    expect(yield* state).toBe(before);
    NodeFS.chmodSync(tool, mode);
    expect(yield* state).not.toBe(before);
  });

// A rebase that leaves a group's inputs alone moves HEAD, so the state keys on the tree instead.
it.effect("keys the checkout state on the checked tree's link targets, not on its commit", () =>
  Effect.gen(function* () {
    isolateGit();
    const project = yield* Effect.acquireDisposable(Effect.sync(() => fixture({})));
    const { git, root, write } = project;
    // Git checks a symlink out as a file holding its target where core.symlinks is false.
    git("config", "core.symlinks", "false");
    write("link", "first-target");
    const blob = git("hash-object", "-w", "link");
    git("update-index", "--add", "--cacheinfo", `120000,${blob},link`);
    git("commit", "-m", "link");
    const objects = NodePath.join(root, ".git", "checked-objects");
    NodeFS.mkdirSync(objects);
    const state = Effect.suspend(() =>
      checkoutState({ root, objects, tree: workingTree(root, objects) }),
    ).pipe(
      Effect.map(({ hash }) => hash),
      Effect.provide(NodeServices.layer),
    );
    const before = yield* state;
    git("commit", "--allow-empty", "-m", "same tree");
    expect(yield* state).toBe(before);
    write("link", "second-target");
    expect(yield* state).not.toBe(before);
  }),
);

// Git for Windows records no executable bit.
describe.skipIf(isWindowsHost)("checkoutState", () => {
  it.effect.each([
    ["tracked", "644", true, "tool.sh"],
    ["tracked", "644", false, "tool.sh"],
    ["tracked", "744", true, "tool.sh"],
    ["plain tracked", "744", false, "tool.sh"],
    ["untracked", "644", false, "tool.sh"],
    ["untracked", "644", false, 'tool"one.sh'],
    ["ignored", "644", true, ".env.tool"],
    ["ignored", "655", true, ".env.tool"],
    ["symlink placeholder", "744", true, "tool.sh"],
    ["ignored embedded repository", "744", true, ".env.nested/tool.sh"],
    ["untracked embedded repository", "744", true, "nested/tool.sh"],
    // Git never lists a file named .git, which only a walk into the repository finds.
    ["untracked embedded repository", "744", true, "nested/fixture/.git"],
  ] as const)(
    "keys the checkout state on a %s file changing from mode 755 to %s, with core.fileMode %s (%s)",
    ([kind, mode, fileMode, name]) => stateChangesWithMode(kind, mode, fileMode, name),
  );

  it.effect.each([
    [
      "the .t3 home, where a running dev server's agents write programs",
      ".t3/homes/codex/tmp/tool",
    ],
    [
      "the resource monitor's build output, which the first dev server writes",
      "native/resource-monitor/target/release/build/probe/build-script-build",
    ],
  ] as const)("leaves out %s", ([, written]) =>
    Effect.gen(function* () {
      isolateGit();
      const project = yield* Effect.acquireDisposable(Effect.sync(() => fixture({})));
      const { git, root, write } = project;
      write(".gitignore", ".t3\nnative/**/target/\n");
      git("add", ".gitignore");
      git("commit", "-m", "ignore");
      const objects = NodePath.join(root, ".git", "checked-objects");
      NodeFS.mkdirSync(objects);
      const state = Effect.suspend(() =>
        checkoutState({ root, objects, tree: workingTree(root, objects) }),
      ).pipe(Effect.provide(NodeServices.layer));
      const before = yield* state;
      write(written, "#!/bin/sh\n");
      NodeFS.chmodSync(NodePath.join(root, written), 0o755);
      expect(yield* state).toStrictEqual(before);
      const source = "native/resource-monitor/build.sh";
      write(source, "#!/bin/sh\n");
      NodeFS.chmodSync(NodePath.join(root, source), 0o755);
      expect([...(yield* state).executables.keys()]).toEqual([source]);
    }),
  );

  // A runner in the file's group may run it though its owner may not.
  it.effect(
    "keys the checkout state on a file only its group may run changing from mode 654 to 644",
    () => stateChangesWithMode("tracked", "644", true, "tool.sh", 0o654),
  );

  // Only a disk that tells case apart holds both names.
  it.effect.runIf(isLinuxHost)(
    "keys the checkout state on an untracked file whose name differs in case from a tracked one changing mode",
    () => stateChangesWithMode("case-folded untracked", "744", true, "Tool.sh"),
  );
});

// Where core.fileMode is false, Git sees no mode change, so only the checkout state reruns the test.
it.skipIf(isWindowsHost)(
  "reruns a test after a tracked file it runs changes mode where Git ignores modes",
  () => {
    using project = launcherFixture();
    const tool = NodePath.join(project.root, "tool.sh");
    project.write("tool.sh", "#!/bin/sh\necho tool\n");
    project.git("add", "tool.sh");
    project.git("commit", "-m", "tool");
    NodeFS.chmodSync(tool, 0o755);
    project.git("config", "core.fileMode", "false");
    project.write(
      "fixture.test.ts",
      `import { execFileSync } from "node:child_process";
      import { statSync } from "node:fs";
      import { it, expect } from "vite-plus/test";
      it("runs the tool", () => {
        expect(statSync("tool.sh").mode & 0o111).toBe(0o111);
        expect(execFileSync("./tool.sh", { encoding: "utf8" })).toBe("tool\\n");
      });`,
    );
    const first = project.run();
    expect(first.status, first.stdout + first.stderr).toBe(0);
    NodeFS.chmodSync(tool, 0o744);
    const next = project.run();
    expect(next.status, next.stdout + next.stderr).toBe(1);
    expect(next.stdout).toContain("FAIL  test");
  },
);

// The push gate records the tree a commit of the checkout would hold under Git's own settings.
it("checks a test that a negated ignore rule keeps where Git ignores case", () => {
  using project = launcherFixture();
  const ignore = NodePath.join(project.root, ".gitignore");
  project.write(
    ".gitignore",
    `${NodeFS.readFileSync(ignore, "utf8")}keep*.test.ts\n!Keep.test.ts\n`,
  );
  project.git("add", ".gitignore");
  project.git("commit", "-m", "ignore");
  project.git("config", "core.ignoreCase", "true");
  project.write(
    "keep.test.ts",
    `import { it } from "vite-plus/test";\nit("fails", () => {\n  throw new Error("ran");\n});\n`,
  );
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("FAIL  test");
});

it.skipIf(isWindowsHost)("replays a test after an executable it does not read changes", () => {
  using project = launcherFixture();
  for (const name of ["a.sh", "b.sh"]) {
    project.write(name, "#!/bin/sh\n");
    NodeFS.chmodSync(NodePath.join(project.root, name), 0o755);
  }
  project.git("add", "a.sh", "b.sh");
  project.git("commit", "-m", "tools");
  project.write(
    "fixture.test.ts",
    `import { it, expect } from "vite-plus/test";
    it("passes", () => expect(1).toBe(1));`,
  );
  const first = project.run();
  expect(first.status, first.stdout + first.stderr).toBe(0);
  project.write("b.sh", "#!/bin/sh\necho changed\n");
  const next = project.run();
  expect(next.status, next.stdout + next.stderr).toBe(0);
  expect(next.stdout).toContain("cache hit, replaying");
});

it("fingerprints environment reads reported by the cooperative Vite+ client, without its cache path", () => {
  using project = launcherFixture();
  project.write(
    "fixture.test.ts",
    `import { createRequire } from "node:module";
    import { it, expect } from "vite-plus/test";
    it("reads a tool input", () => {
      expect(process.env.COOPERATIVE_FIXTURE).toBeUndefined();
      expect(process.env.VITE_CACHE_PATH).toBeUndefined();
      const runner = createRequire(import.meta.url)(process.env.VP_RUN_NODE_CLIENT_PATH).load();
      expect(runner.getEnv("COOPERATIVE_FIXTURE")).toBe("first");
    });`,
  );
  const run = (value: string) =>
    project.run("", "", project.source, [], { COOPERATIVE_FIXTURE: value });
  const first = run("first");
  expect(first.status, first.stdout + first.stderr).toBe(0);
  const changed = run("changed");
  expect(changed.status, changed.stdout + changed.stderr).toBe(1);
  expect(changed.stdout).toContain("FAIL  test");
});

it("runs tests without the user's global Git config, as CI does", () => {
  using project = launcherFixture();
  const home = NodePath.dirname(project.capabilities);
  NodeFS.writeFileSync(NodePath.join(home, ".gitconfig"), "[user]\n\tname = Leaked\n");
  project.write(
    "fixture.test.ts",
    `import { spawnSync } from "node:child_process";
    import { it, expect } from "vite-plus/test";
    it("reads no global Git config", () => {
      const name = spawnSync("git", ["config", "--global", "user.name"], { encoding: "utf8" });
      expect(name.stdout).toBe("");
    });`,
  );
  // Vite+ keeps its Node runtimes in the XDG data folder below HOME, so an empty home downloads one.
  const run = project.run("", "", project.source, [], {
    HOME: home,
    XDG_DATA_HOME: env.XDG_DATA_HOME ?? NodePath.join(NodeOS.homedir(), ".local", "share"),
    XDG_CACHE_HOME: env.XDG_CACHE_HOME ?? NodePath.join(NodeOS.homedir(), ".cache"),
  });
  expect(run.status, run.stdout + run.stderr).toBe(0);
});

it("invalidates a replay when a file read by the test changes", () => {
  using project = launcherFixture();
  project.write(
    "fixture.test.ts",
    `import { readFileSync } from "node:fs";
    import { it, expect } from "vite-plus/test";
    it("reads a fixture", () => expect(readFileSync("input.txt", "utf8")).toBe("pass"));`,
  );
  project.write("input.txt", "pass");
  const first = project.run();
  expect(first.status, first.stdout + first.stderr).toBe(0);
  project.write("input.txt", "changed");
  const changed = project.run();
  expect(changed.status, changed.stdout + changed.stderr).toBe(1);
  expect(changed.stdout).toContain("FAIL  test (1 files)");
  expect(changed.stdout).toContain("expected 'changed' to be 'pass'");
});

it("runs the tests of a changed test file in random order too, and says how to repeat an order that fails", () => {
  using project = launcherFixture();
  const needsItsOrder = `import { expect, it } from "vite-plus/test";
    import { session } from "./session.ts";
    it("opens", () => { session.open = true; });
    it("needs it open", () => expect(session.open).toBe(true));\n`;
  project.write("session.ts", "export const session = { open: false };\n");
  project.write("untouched.test.ts", needsItsOrder);
  project.commit("add a test file that needs its order");

  // A landing does not fail for the order of a test file it did not touch.
  project.write("session.ts", "export const session = { open: false, name: 'fixture' };\n");
  const importer = project.run();
  expect(importer.status, importer.stdout + importer.stderr).toBe(0);
  expect(importer.stdout).toContain("pass  test (1 files)");

  const edited = ["changed.test.ts", "changed.spec.ts"];
  for (const file of edited) project.write(file, needsItsOrder);
  const changed = project.run();
  expect(changed.status, changed.stdout + changed.stderr).toBe(1);
  expect(changed.stdout).toContain("FAIL  test (3 files)");
  for (const file of edited) {
    expect(changed.stdout).toContain(`${file} > needs it open`);
    expect(changed.stdout).toContain(
      `\n  node scripts/lib/run-cached-test-group.ts ./${file} -- --passWithNoTests --sequence.shuffle.tests --sequence.seed=`,
    );
  }
  expect(changed.stdout).not.toContain("untouched.test.ts > needs it open");
});

it("resumes completed test tasks after another group fails", () => {
  using project = launcherFixture();
  const testImport = `import { writeFileSync } from "node:fs"; import { it } from "vite-plus/test";`;
  const quickRan = NodePath.join(project.root, "node_modules", "quick.ran");
  const retried = NodePath.join(project.root, "node_modules", "retry.ran");
  project.write(
    "a-quick.test.ts",
    `${testImport} it("quick", () => writeFileSync(${JSON.stringify(quickRan)}, "ran"));`,
  );
  const failing = "packages/example/z-failing.test.ts";
  NodeFS.mkdirSync(NodePath.join(project.root, "packages/example/node_modules"));
  project.write(
    failing,
    `${testImport} it("fails", () => { throw new Error("fixture failure"); });`,
  );
  const args = ["--concurrency", "1"];
  const first = project.run("", "", project.source, args);
  expect(first.status, first.stdout + first.stderr).toBe(1);
  expect(NodeFS.readFileSync(quickRan, "utf8")).toBe("ran");
  expect(first.stdout).toContain("fixture failure");
  expect(first.stdout).toContain("FAIL  test (2 files)");

  NodeFS.unlinkSync(quickRan);
  project.write(
    failing,
    `${testImport} it("passes", () => writeFileSync(${JSON.stringify(retried)}, "ran"));`,
  );
  const repeat = project.run("", "", project.source, args);
  expect(repeat.status, repeat.stdout + repeat.stderr).toBe(0);
  expect(repeat.stdout).toMatch(/a-quick\.test\.ts.*cache hit, replaying/);
  expect(NodeFS.existsSync(quickRan)).toBe(false);
  expect(NodeFS.readFileSync(retried, "utf8")).toBe("ran");
});

it("keeps test results when a concurrent check writes generated inputs", () => {
  using project = launcherFixture();
  const generated = "packages/example/.generated/types.d.ts";
  project.write(generated, "export {};\n");
  project.write(
    "fixture.test.ts",
    `import { it } from "vite-plus/test";
     it("passes", () => {});`,
  );
  const first = project.run("", "test-cache", generated);
  expect(first.status, first.stdout + first.stderr).toBe(0);
  expect(first.stdout).toContain("pass  test (1 files)");

  const repeat = project.run("");
  expect(repeat.status, repeat.stdout + repeat.stderr).toBe(0);
  expect(repeat.stdout).toContain("cache hit, replaying");
});

it("discards test results when an ignored runtime input changes", () => {
  using project = launcherFixture();
  project.write(".env.local", "MODE=test\n");
  project.write(
    "fixture.test.ts",
    `import { readFileSync } from "node:fs";
     import { it, expect } from "vite-plus/test";
     it("reads an ignored environment file", () => {
       expect(readFileSync(".env.local", "utf8")).toContain("MODE=test");
     });`,
  );

  const first = project.run("", "test-cache", ".env.local");
  expect(first.status, first.stdout + first.stderr).toBe(1);
  expect(first.stdout).toContain("FAIL  test (1 files)");
  const repeat = project.run();
  expect(repeat.status, repeat.stdout + repeat.stderr).toBe(0);
  expect(repeat.stdout).toContain("pass  test (1 files)");
  expect(repeat.stdout).not.toContain("cache hit, replaying");
  expect(summaryOf(first.stdout)).toContain("test results discarded");
  expect(summaryOf(first.stdout)).toContain(".env.local (ignored input)");
});

// knip and a mobile test load Metro's config while the tests run, and loading it writes the generated
// modules, ignored inputs of the tests, which a new checkout does not hold yet.
it("passes the tests of a new checkout while a config that writes their inputs loads", () => {
  using project = launcherFixture();
  const config = "apps/mobile/metro.config.js";
  project.write("apps/mobile/package.json", '{ "type": "commonjs" }\n');
  project.write(
    config,
    `const fs = require("node:fs");
    const path = require("node:path");
    const file = path.join(__dirname, ".generated", "stream", "index.js");
    const contents = "module.exports = 'stream';\\n";
    module.exports = (async () => {
      if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === contents) return {};
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, contents);
      return {};
    })();`,
  );
  project.commit("mobile config");
  project.write(
    "fixture.test.ts",
    `import { it } from "vite-plus/test";\nit("passes", () => {});\n`,
  );

  const result = project.run("", "", project.source, [], { TEST_STEP_LOADS: config });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("pass  test (1 files)");
});

it.skipIf(isWindowsHost)(
  "discards test results when an ignored executable changes mode during the test step",
  () => {
    using project = launcherFixture();
    const tool = ".env.tool";
    project.write(tool, "#!/bin/sh\n");
    NodeFS.chmodSync(NodePath.join(project.root, tool), 0o755);
    project.write(
      "fixture.test.ts",
      `import { chmodSync } from "node:fs";
       import { it } from "vite-plus/test";
       it("changes a tool's mode", () => chmodSync(${JSON.stringify(tool)}, 0o644));`,
    );

    const result = project.run();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(summaryOf(result.stdout)).toContain(".env.tool (execute bits 111, now none)");
  },
);

it.skipIf(isWindowsHost)(
  "names an executable a test leaves in an ignored folder when it discards the results",
  () => {
    using project = launcherFixture();
    project.write(
      "fixture.test.ts",
      `import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
       import { it } from "vite-plus/test";
       it("leaves a tool behind", () => {
         mkdirSync("records", { recursive: true });
         writeFileSync("records/made.sh", "#!/bin/sh\\n");
         chmodSync("records/made.sh", 0o755);
       });`,
    );

    const result = project.run();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(summaryOf(result.stdout)).toContain("records/made.sh (execute bits none, now 111)");
  },
);

it("names the Git file a test wrote when it discards the test step", () => {
  using project = launcherFixture();
  const attributes = NodePath.join(
    NodePath.dirname(project.capabilities),
    ".config",
    "git",
    "attributes",
  );
  project.write(
    "fixture.test.ts",
    `import { mkdirSync, writeFileSync } from "node:fs";
     import { dirname } from "node:path";
     import { it } from "vite-plus/test";
     it("writes a file git reads by default", () => {
       mkdirSync(dirname(${JSON.stringify(attributes)}), { recursive: true });
       writeFileSync(${JSON.stringify(attributes)}, "* text=auto\\n");
     });`,
  );

  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(summaryOf(result.stdout)).toContain("~/.config/git/attributes");
});

it("passes kept provider variables to every test", () => {
  using project = launcherFixture();
  project.write(
    "fixture.test.ts",
    `import { it, expect } from "vite-plus/test";
     it("reads a provider variable", () => expect(process.env.ANTHROPIC_FIXTURE).toBe("kept"));`,
  );
  const result = project.run("", "", project.source, [], {
    T3CODE_TEST_KEEP_PROVIDER_ENV: "1",
    ANTHROPIC_FIXTURE: "kept",
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
});

it("discards test results recorded while HEAD moved, and replays them at a commit that leaves their inputs alone", () => {
  using project = launcherFixture();
  project.write("fixture.test.ts", `import { it } from "vite-plus/test"; it("passes", () => {});`);

  const first = project.run("", "", project.source, [], { MOVE_HEAD: "during the tests" });
  expect(first.status, first.stdout + first.stderr).toBe(1);
  expect(first.stdout).toContain("FAIL  test (1 files)");
  expect(summaryOf(first.stdout)).toContain("HEAD, which moved from");
  const repeat = project.run();
  expect(repeat.status, repeat.stdout + repeat.stderr).toBe(0);
  expect(repeat.stdout).toContain("pass  test (1 files)");
  expect(repeat.stdout).not.toContain("cache hit, replaying");
  // As a rebase onto a commit that changed a file the test does not read.
  project.write(project.source, "export const value = 2;\n");
  project.git("add", project.source);
  project.git("commit", "-m", "unread change");
  const rebased = project.run();
  expect(rebased.status, rebased.stdout + rebased.stderr).toBe(0);
  expect(rebased.stdout).toContain("cache hit, replaying");
});

// Each case reads the checkout's Git from a test, with `root` the checkout and `other` a folder
// outside it.
it.each([
  ["opens the checkout", `git(root, "rev-parse", "HEAD")`],
  ["clones the checkout", `git(other, "clone", "-q", root, "copy")`],
  [
    "clones the checkout relatively from a deleted temp folder",
    `git(other, "clone", "-q", relative(other, root), "copy")`,
  ],
  ["aims --git-dir at the checkout", `git(other, "--git-dir=" + join(root, ".git"), "log", "-1")`],
  [
    "overwrites GIT_TRACE2_EVENT while reading the checkout",
    `execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, stdio: "pipe", env: { ...process.env, GIT_TRACE2_EVENT: join(other, "progress.jsonl") } })`,
  ],
  [
    "sets a C-quoted GIT_ALTERNATE_OBJECT_DIRECTORIES pointing at the checkout",
    `git(other, "init", "-q"); execFileSync("git", ["rev-parse", "--git-dir"], { cwd: other, stdio: "pipe", env: { ...process.env, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(root, ".git", "objects")) } })`,
  ],
])("reruns a test group that %s after a commit that leaves its files alone", (_, read) => {
  using project = cachedGroupFixture();
  const ran = NodePath.join(project.root, "node_modules", "git-reader.ran");
  project.write(
    "fixture.test.ts",
    `import { execFileSync } from "node:child_process";
    import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join, relative } from "node:path";
    import { it } from "vite-plus/test";
    const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
    it("reads the checkout's Git", () => {
      const root = import.meta.dirname;
      const other = realpathSync(mkdtempSync(join(tmpdir(), "reader-")));
      try {
        ${read};
        writeFileSync(${JSON.stringify(ran)}, "ran");
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    });`,
  );
  const first = project.runCachedGroup("fixture.test.ts", project.head());
  expect(first.status, first.stdout + first.stderr).toBe(0);
  expect(NodeFS.readFileSync(ran, "utf8")).toBe("ran");
  NodeFS.unlinkSync(ran);
  project.write(project.source, "export const value = 2;\n");
  project.git("add", project.source);
  project.git("commit", "-m", "unread change");
  const next = project.runCachedGroup("fixture.test.ts", project.head());
  expect(next.status, next.stdout + next.stderr).toBe(0);
  expect(NodeFS.readFileSync(ran, "utf8")).toBe("ran");
  expect(next.stdout).not.toContain("cache hit, replaying");
});

it("reports failures from every selected test group", () => {
  using project = launcherFixture();
  const metricsFile = NodePath.join(project.root, ".git", "test-metrics.json");
  for (const [file, name] of [
    ["a.test.ts", "root failure"],
    ["packages/example/b.test.ts", "package failure"],
  ] as const) {
    project.write(
      file,
      `import { it } from "vite-plus/test";
       it(${JSON.stringify(name)}, () => { throw new Error(${JSON.stringify(name)}); });`,
    );
  }
  const result = project.run("", "", project.source, [], {
    CHECK_CHANGED_METRICS_FILE: metricsFile,
  });
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("FAIL  test (2 files)");
  expect(result.stdout).toContain("Error: root failure");
  expect(result.stdout).toContain("Error: package failure");
  expect(JSON.parse(NodeFS.readFileSync(metricsFile, "utf8")).failedSteps).toEqual([
    {
      name: "test (2 files)",
      outcome: "FAIL",
      failedTests: [
        { file: "a.test.ts", name: "root failure" },
        { file: "packages/example/b.test.ts", name: "package failure" },
      ],
    },
  ]);
  // Piped output, as a log gets it, carries no color codes, from cached and uncached groups alike.
  expect(result.stdout).not.toContain("\u001b[");
});

it("rejects a package support range without a development pin", () => {
  using project = launcherFixture();
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", engines: { node: `>=${process.versions.node}` } }),
  );
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout + result.stderr).toContain(
    `packages/example: set devEngines.runtime to node ${process.versions.node}`,
  );
  expect(project.calls()).toEqual([]);
});

it("passes uncached when a check rewrites a generated file, while caching when a check writes .astro outputs", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  // Generating Astro's derived .astro/*.d.ts during a check (as `astro check` does in a fresh
  // worktree) must not disable pass caching.
  const astroResult = project.run("", "lint", "apps/marketing/.astro/types.d.ts");
  expect(astroResult.status, astroResult.stdout + astroResult.stderr).toBe(0);
  expect(astroResult.stdout).not.toContain(
    "pass not cached: generated files changed during the run",
  );
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(true);

  NodeFS.rmSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json"), {
    force: true,
  });
  project.write("packages/example/.generated/types.d.ts", "export {};\n");
  const result = project.run("", "lint", "packages/example/.generated/types.d.ts");
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("pass not cached: generated files changed during the run");
  expect(result.stdout).toContain("packages/example/.generated/types.d.ts");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it("fails a reused pass when its test step rewrites a generated file", () => {
  using project = launcherFixture();
  const generated = "packages/example/.generated/types.d.ts";
  project.write(project.source, "export const value = 2;\n");
  project.write(generated, "export {};\n");
  project.write(
    "fixture.test.ts",
    `import { it, expect } from "vite-plus/test";
    it("passes", () => expect(1).toBe(1));`,
  );
  const first = project.run();
  expect(first.status, first.stdout + first.stderr).toBe(0);
  const next = project.run("", "test-cache", generated);
  expect(next.status, next.stdout + next.stderr).toBe(1);
  expect(next.stdout).toContain(
    "generated files changed while the previous run's pass was checked",
  );
  expect(project.calls().filter(({ args }) => args[0] === "lint")).toHaveLength(1);
});

describe("family release proof", () => {
  const proof = "exec node scripts/prove-family-release.ts";
  const proofRuns = (project: ReturnType<typeof launcherFixture>) =>
    project.calls().filter(({ args }) => args.join(" ") === proof).length;

  it("fails the check when a cleanup change breaks it", () => {
    using project = launcherFixture();
    project.write("apps/server/src/storageCleanup.ts", "export {};\n");

    const result = project.run(proof);

    expect(proofRuns(project)).toBe(1);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toMatch(/FAIL\s+family release proof/);
  });

  it("does not run for another server change", () => {
    using project = launcherFixture();
    project.write("apps/server/src/cli/threadList.ts", "export {};\n");

    const result = project.run();

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(proofRuns(project)).toBe(0);
  });

  it("names --timeout as the limit that ends a hung proof, also when another step is slow", () => {
    using project = launcherFixture();
    project.write("apps/server/src/storageCleanup.ts", "export {};\n");

    const result = project.run("", "", project.source, ["--timeout", "600"], {
      HANG_STEP: proof,
      SHORT_STEP: "family release proof",
      SLOW_STEP: "lint",
    });

    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain("vp family release proof  TIMEOUT  killed after 600s");
    expect(result.stdout).toContain(
      "TIMEOUT: family release proof exceeded its --timeout limit. Check the last output for stalled work.",
    );
  });

  it("is selected by files that exist, so a rename cannot switch it off", () => {
    const missing = [...FAMILY_RELEASE_INPUTS].filter(
      (file) => !NodeFS.existsSync(NodePath.join(import.meta.dirname, "..", file)),
    );

    expect(missing).toEqual([]);
  });
});

it("stops before any check when the lockfile does not install", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run("install --frozen-lockfile");
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout + result.stderr).toContain("check:changed could not install pnpm-lock.yaml");
  expect(project.calls().map(({ args }) => args[0])).toEqual(["install"]);
});

it("selects tests by their declared inputs with a package its own install brings", () => {
  using project = launcherFixture();
  project.write(
    "packages/example/guard.test.ts",
    `// @test-input ./data/*
import { expect, it } from "vite-plus/test";
it("guards the data", () => expect(1).toBe(1));
`,
  );
  project.commit("a test that lists a folder");
  project.write("packages/example/data/.hidden", "changed\n");
  const minimatch = NodeFS.realpathSync(
    NodePath.join(import.meta.dirname, "node_modules/minimatch"),
  );
  const result = project.run("", "", project.source, [], { INSTALLS: minimatch });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("pass  test (1 files)");
});

const webPlaywright = "apps/web/node_modules/playwright/cli.js";
const serverPlaywright = "apps/server/node_modules/playwright-core/cli.js";

it.each([
  ["web browser tests", ["apps/web/src/view.browser.test.tsx"], [webPlaywright]],
  ["the render budget", ["apps/web/src/view.tsx"], [webPlaywright]],
  ["server browser tests", ["apps/server/src/preview.browser.test.ts"], [serverPlaywright]],
  [
    "web and server browser tests",
    [
      "apps/web/src/view.browser.test.tsx",
      "apps/server/src/page.browser.test.ts",
      "apps/server/src/preview.browser.test.ts",
    ],
    [webPlaywright, serverPlaywright],
  ],
] as const)("installs Chromium before %s and runs none without it", (_, changed, installers) => {
  using project = launcherFixture();
  for (const file of changed) project.write(file, "export {};\n");
  const failingInstaller = installers.at(-1);
  const result = project.run(`exec node ${failingInstaller} install`);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout + result.stderr).toContain(
    `check:changed could not install Chromium with ${failingInstaller}`,
  );
  expect(
    project
      .calls()
      .map(({ args }) => args.join(" "))
      .toSorted(),
  ).toEqual(
    [
      ...installers.map((cli) => `exec node ${cli} install --only-shell chromium`),
      "install --frozen-lockfile --prefer-offline",
    ].toSorted(),
  );
});

const scriptsPlaywright = "scripts/node_modules/playwright-core/cli.js";
const scenario = (body: string) => `import { test, WEB } from "./t3.ts";\n${body}\n`;
const scenarioCalls = (project: ReturnType<typeof launcherFixture>) =>
  project
    .calls()
    .map(({ args }) => args)
    .filter((args) => args.includes("scenarios") || args.includes(scriptsPlaywright));

// Web scenarios run on macOS and Linux only.
describe.skipIf(isWindowsHost)("web scenarios", () => {
  it("runs a web scenario the change edits and fails with its name when it fails", () => {
    using project = launcherFixture();
    project.write("scripts/scenarios/rename.e2e.ts", scenario("await screen.reload();"));
    const result = project.run("run --filter @t3tools/scripts scenarios");
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain("FAIL  web scenarios (1 files)");
    expect(result.stdout).toContain("scripts/scenarios/rename.e2e.ts: changed");
    const calls = scenarioCalls(project);
    expect(calls.map((args) => args.join(" ")).toSorted()).toEqual([
      `exec node ${scriptsPlaywright} install --only-shell chromium`,
      "run --filter @t3tools/scripts scenarios --target=web --retries=1 --video=retain-on-failure --trace=retain-on-failure scenarios/rename.e2e.ts",
    ]);
  });

  it("runs the web scenarios before the test step, which a failing one saves in fail-fast mode", () => {
    using project = launcherFixture();
    project.write("scripts/scenarios/rename.e2e.ts", scenario("await screen.reload();"));
    project.write(
      "packages/example/passing.test.ts",
      `import { it } from "vite-plus/test";\nit("passes", () => {});\n`,
    );
    const result = project.run(
      "run --filter @t3tools/scripts scenarios",
      "",
      project.source,
      ["--concurrency", "1"],
      { CHECK_CHANGED_FAIL_FAST: "1" },
    );
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain("FAIL  web scenarios (1 files)");
    expect(result.stdout).toContain("STOPPED  test (1 files)");
    expect(project.calls().filter(({ args }) => args.includes("test-cache"))).toEqual([]);
  });

  it("ends a hung web scenario at the limit a landing gives its test steps", () => {
    using project = launcherFixture();
    project.write("scripts/scenarios/rename.e2e.ts", scenario("await screen.reload();"));
    const result = project.run("", "", project.source, [], {
      CHECK_CHANGED_TEST_STEP_MAX: "1",
      HANG_STEP: "run --filter @t3tools/scripts scenarios",
    });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain("vp web scenarios (1 files)  TIMEOUT  killed after 1s");
  });

  it("runs the scenario that names a label the change adds, and none for another edit", () => {
    using project = launcherFixture();
    const copy = "packages/shared/src/uiCopy.ts";
    project.write(
      "scripts/scenarios/rename.e2e.ts",
      scenario('await screen.getByLabel("Display name").fill("x");'),
    );
    project.write(copy, 'export const field = "Display name";\n');
    project.commit("a scenario and the label it names");

    project.write(copy, 'export const field = "Display name";\nexport const id = "a";\n');
    const other = project.run();
    expect(other.status, other.stdout + other.stderr).toBe(0);
    expect(other.stdout).not.toContain("web scenarios");
    expect(scenarioCalls(project)).toEqual([]);

    project.write(
      copy,
      'export const field = "Display name";\nexport const heading = "Display name";\n',
    );
    const repeated = project.run();
    expect(repeated.status, repeated.stdout + repeated.stderr).toBe(0);
    expect(repeated.stdout).toContain("pass  web scenarios (1 files)");
    expect(repeated.stdout).toContain(
      'scripts/scenarios/rename.e2e.ts: names "Display name", which the change adds to the UI',
    );
    expect(scenarioCalls(project)).toHaveLength(2);
  });
});

it.each([
  ["unused patches", "install --lockfile-only"],
  ["third-party licenses", `${REPLAYABLE} licenses:check`],
  ["lint", "lint"],
])("reports a failing %s step with its output", (step, failing) => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", version: "1.0.1" }),
  );
  const result = project.run(failing);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const install = project.calls().find(({ args }) => args[1] === "--lockfile-only");
  expect(install?.args, result.stdout + result.stderr).toEqual([
    "install",
    "--lockfile-only",
    "--ignore-scripts",
  ]);
  expect(install?.cwd).not.toBe(project.root);
  const command = failing.split(" ")[0];
  expect(result.stdout + result.stderr).toContain(`fixture stdout: ${command}`);
  expect(result.stdout + result.stderr).toContain(`fixture stderr: ${command}`);
  expect(result.stdout).toContain(`FAIL  ${step}`);
  if (step === "lint") {
    expect(result.stdout).toContain("pass  unused patches");
    expect(result.stdout).toContain("pass  third-party licenses");
  }
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

const auditFixture = () => {
  const project = launcherFixture();
  const partitions = NodePath.join(project.auditDirectory, "tests");
  const origin = NodePath.join(project.home, "origin.git");
  project.git("init", "--bare", origin);
  project.git("remote", "add", "origin", origin);
  const publish = () => void project.git("push", "origin", "HEAD:refs/heads/main");
  publish();
  return Object.assign(project, {
    /** Makes the checkout's commit origin's main. */
    publish,
    /** Compares a checkout of origin's main. */
    audit: (extraEnv: Record<string, string> = {}, failStep = "") =>
      project.run(failStep, "", project.source, ["--audit"], extraEnv, project.root, null),
    /** Leaves a static-check cache of the audit's epoch in the checkout. What it replays is up to CACHED_TASKS. */
    cacheStaticPass: () =>
      createViteCacheDb(checkoutCache(project.root, "one"), "v23", [
        { key: commandKey("packages/example", "tsc", ["--noEmit"]), value: "pass" },
      ]),
    /** The groups of each partition of the shared test cache, by the epoch its name starts with. */
    sharedGroups: () => {
      const shared = NodeFS.existsSync(partitions) ? NodeFS.readdirSync(partitions) : [];
      return Object.fromEntries(
        shared.map((partition) => {
          const { groups, unreadable } = recordedGroups(NodePath.join(partitions, partition));
          expect(unreadable).toBe(0);
          return [partition.split("-")[0], groups.toSorted()];
        }),
      );
    },
    findings: () => {
      const { audit, unreadable } = readCacheAudit(project.auditDirectory);
      expect(unreadable).toBeUndefined();
      return audit!;
    },
  });
};
const GENERATED = "packages/example/.generated/types.d.ts";
const REUSED = "Checks passed with the previous run's summary.";
/** A run in which Vite+ answers one check from the cache. */
const REPLAYS = { CACHED_TASKS: "licenses:check" };
const PASSING_TEST = `import { it } from "vite-plus/test";\nit("passes", () => {});\n`;
const OVERTAKEN = "FAIL  an uncached comparison found wrong cached passes while this ran";

it("runs every check uncached once the last clean comparison is over 48 hours old", () => {
  using project = launcherFixture();
  project.write("fixture.test.ts", PASSING_TEST);
  const recorded = project.run();
  expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);

  project.setCleanAge(FRESH_MS + 60_000);
  const stale = project.run();
  expect(stale.status, stale.stdout + stale.stderr).toBe(0);
  expect(stale.stdout).toContain("the last clean uncached comparison is 48h old (limit 48h)");
  expect(stale.stdout).toContain(
    "ALERT: no uncached comparison of the check cache has succeeded for 48h",
  );
  expect(stale.stdout).toMatch(/pass  test \(\d+ files\)/);
  expect(stale.stdout).toContain("✓ fixture.test.ts (1 test)");
  expect(stale.stdout).not.toContain("cache hit, replaying");
  const commands = project.calls().map(({ args }) => args.join(" "));
  for (const task of ["licenses:check", "knip:check:files", "--filter example typecheck"]) {
    expect(commands).toContain(`run --no-cache ${task}`);
  }
});

it("reruns a cached test whose input a later commit edits, and renews trust in the other passes", () => {
  using project = auditFixture();
  project.write("input.txt", "first");
  // Two names that never share a group, whose files have one pass between them.
  project.write("sound.test.ts", PASSING_TEST);
  project.write(
    "blind.test.ts",
    `import { readFileSync } from "node:fs";
    import { it, expect } from "vite-plus/test";
    it("reads a fixture", () => expect(readFileSync("input.txt", "utf8")).not.toBe(""));`,
  );
  const recorded = project.run();
  expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
  project.write("input.txt", "second");
  project.commit("edit what a cached test reads");
  project.publish();
  project.setCleanAge(FRESH_MS + 60_000);
  const stale = project.findings().cleanAt;

  const audit = project.audit();
  expect(audit.status, audit.stdout + audit.stderr).toBe(0);
  // Only the test that does not read the edited file still has its passes for this commit, one of them in random order.
  expect(audit.stdout).toContain("cache audit: clean, 2 cached passes compared");
  expect(audit.stdout).toContain("✓ blind.test.ts (1 test)");
  expect(project.findings().cleanAt).not.toBe(stale);
  // A folder it left behind would change the listing every cached pass was recorded with.
  expect(NodeFS.existsSync(NodePath.join(project.root, ".t3"))).toBe(false);
});

it("retires every recorded pass and suspends the one that an uncached run contradicts", () => {
  using project = auditFixture();
  // Vite+ tracks no file outside the checkout, so the cache cannot see this input change.
  const untracked = NodePath.join(project.home, "untracked.txt");
  NodeFS.writeFileSync(untracked, "pass");
  project.write("sound.test.ts", PASSING_TEST);
  project.write(
    "blind.test.ts",
    `import { readFileSync } from "node:fs";
    import { it, expect } from "vite-plus/test";
    it("reads an untracked file", () =>
      expect(readFileSync(${JSON.stringify(untracked)}, "utf8")).toBe("pass"));`,
  );
  const base = project.head();
  // The first run did every check itself, and the second answers with what the first recorded.
  for (const _ of ["cold", "warm"]) {
    const recorded = project.run();
    expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
  }
  project.commit("the tests");
  project.publish();
  expect(project.gatePasses(base).sort()).toEqual([null, "one"]);
  NodeFS.writeFileSync(untracked, "changed");

  const audit = project.audit();
  expect(audit.status, audit.stdout + audit.stderr).toBe(1);
  expect(audit.stdout).toContain("cache audit: contradiction, 4 cached passes compared");
  for (const recordedAs of ["blind.test.ts", "--any-order blind.test.ts"]) {
    expect(audit.stdout).toContain(
      `ALERT: blind.test.ts failed twice uncached, but its cached pass still matched (recorded as: ${recordedAs}).`,
    );
  }
  const { epoch, suspended } = project.findings();
  expect(epoch).not.toBe("one");
  expect(Object.keys(suspended)).toEqual(["blind.test.ts"]);
  expect(project.gatePasses(base)).toEqual([null]);

  // The next check runs it without the cache, while the file it reads is still wrong.
  NodeFS.appendFileSync(NodePath.join(project.root, "blind.test.ts"), "\n");
  const next = project.run();
  expect(next.status, next.stdout + next.stderr).toBe(1);
  expect(next.stdout).toContain(
    "ALERT: an uncached run contradicted the cached pass of blind.test.ts",
  );
  expect(next.stdout).toMatch(/blind\.test\.ts'.* ⊘ cache disabled/);
});

it.each(["test-cache", "licenses:check"])(
  "lets a pass rest on the cache where nothing says that %s was run and not replayed",
  (task) => {
    using project = auditFixture();
    project.write("fixture.test.ts", PASSING_TEST);
    const base = project.head();
    const result = project.run("", "", project.source, [], { SPOIL_SUMMARY_OF: task });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    project.commit("the test");
    expect(project.gatePasses(base)).toEqual(["one"]);
  },
);

// Windows retries every group beside a failed one, so its second attempt starts without a result to keep.
it.skipIf(isWindowsHost)(
  "keeps a contradiction it found when the retry of the groups beside it tells nothing",
  () => {
    using project = auditFixture();
    const [untracked, once, spoil] = ["untracked.txt", "once", "spoil"].map((name) =>
      NodePath.join(project.home, name),
    ) as [string, string, string];
    NodeFS.writeFileSync(untracked, "pass");
    const test = (name: string, whenChanged: string) =>
      project.write(
        `${name}.test.ts`,
        `import * as NodeFS from "node:fs";
        import { it, expect } from "vite-plus/test";
        const [untracked, once, spoil] = ${JSON.stringify([untracked, once, spoil])};
        it("reads an untracked file", async () => {
          if (NodeFS.readFileSync(untracked, "utf8") === "pass") return;
          ${whenChanged}
        });`,
      );
    test(
      "blind",
      `while (!NodeFS.existsSync(once)) await new Promise((resolve) => setTimeout(resolve, 50));
      expect("changed").toBe("pass");`,
    );
    // Vite+ ends it with the failed group beside it, and then nothing says how its next attempt ended. The two
    // names never share a group.
    test(
      "sound",
      `if (!NodeFS.existsSync(once)) {
        NodeFS.writeFileSync(once, "");
        await new Promise((resolve) => setTimeout(resolve, 60_000));
      }
      NodeFS.writeFileSync(spoil, "");
      process.kill(process.pid, "SIGKILL");`,
    );
    const recorded = project.run();
    expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
    project.commit("the tests");
    project.publish();
    NodeFS.writeFileSync(untracked, "changed");

    const audit = project.audit({ SPOIL_SUMMARY_OF: "test-cache", SPOIL_ONCE: spoil });
    expect(audit.status, audit.stdout + audit.stderr).toBe(1);
    const { epoch, suspended, lastRun } = project.findings();
    expect(Object.keys(suspended), audit.stdout + audit.stderr).toEqual(["blind.test.ts"]);
    expect(epoch).not.toBe("one");
    expect(lastRun).toMatchObject({
      outcome: "contradiction",
      notes: expect.arrayContaining([expect.stringContaining("the comparison stopped: ")]),
    });
  },
);

// Vitest's worker is a thread of the group's runner, which writes each failure within the second this waits.
const stoppedOnce = (input: string, content: string) => `
it("is stopped", async () => {
  const input = ${input};
  if (!NodeFS.existsSync(input) || !NodeFS.readFileSync(input, "utf8").startsWith("${content}")) return;
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  process.kill(process.pid);
});`;
it.each([
  { part: "a test group", note: "checks that did not run to their end: blind.test.ts" },
  {
    part: "the canary",
    note: "after its direct input was edited, the canary test was stopped after a failure",
  },
])("neither trusts nor blames a pass when $part is stopped after its first failure", (run) => {
  using project = auditFixture();
  const untracked = NodePath.join(project.home, "untracked.txt");
  NodeFS.writeFileSync(untracked, "pass");
  project.write(
    "blind.test.ts",
    `import * as NodeFS from "node:fs";
    import { it, expect } from "vite-plus/test";
    it("reads an untracked file", () =>
      expect(NodeFS.readFileSync(${JSON.stringify(untracked)}, "utf8")).toBe("pass"));
    ${stoppedOnce(JSON.stringify(untracked), "changed")}`,
  );
  if (run.part === "the canary") {
    const canary = NodeFS.readFileSync(NodePath.join(project.root, CANARY_TEST), "utf8");
    const input = 'canaryInput(folder ?? "none", "direct")';
    project.write(CANARY_TEST, canary + stoppedOnce(input, "fail"));
  }
  const recorded = project.run();
  expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
  project.commit("the tests");
  project.publish();
  if (run.part === "a test group") NodeFS.writeFileSync(untracked, "changed");
  const { cleanAt, epoch } = project.findings();

  const audit = project.audit();
  expect(audit.status, audit.stdout + audit.stderr).toBe(1);
  expect(project.findings()).toMatchObject({
    cleanAt,
    epoch,
    suspended: {},
    lastRun: {
      outcome: "incomplete",
      notes: expect.arrayContaining([expect.stringContaining(run.note)]),
    },
  });
});

it.each([
  { change: "wrote to", edit: {}, note: GENERATED },
  ...(isWindowsHost
    ? []
    : [
        {
          change: "changed who may run",
          edit: { EDIT_TEXT: "export {};\n", EDIT_MODE: "755" },
          note: `${GENERATED} (execute bits none, now 111)`,
        },
      ]),
])("holds nothing against a pass when a check $change a file the checks read", ({ edit, note }) => {
  using project = auditFixture();
  project.cacheStaticPass();
  project.write(GENERATED, "export {};\n");
  const { epoch } = project.findings();
  const audit = project.run(
    "run --no-cache --filter example typecheck",
    "licenses:check",
    GENERATED,
    ["--audit"],
    { CACHED_TASKS: "packages/example#typecheck", ...edit },
    project.root,
    null,
  );
  expect(audit.status, audit.stdout + audit.stderr).toBe(1);
  expect(project.findings()).toMatchObject({
    epoch,
    suspended: {},
    lastRun: {
      outcome: "incomplete",
      notes: [
        `the checkout changed while its checks ran: ${note}`,
        expect.stringContaining("not counted, since the checkout may have changed: ALERT: "),
      ],
    },
  });
});

it("suspends a type check whose cached pass an uncached run contradicts, and retires the others", () => {
  using project = auditFixture();
  project.cacheStaticPass();
  const { epoch } = project.findings();
  const audit = project.audit(
    { CACHED_TASKS: "packages/example#typecheck licenses:check" },
    "run --no-cache --filter example typecheck",
  );
  expect(audit.status, audit.stdout + audit.stderr).toBe(1);
  expect(audit.stdout).toContain("cache audit: contradiction, 2 cached passes compared");
  expect(Object.keys(project.findings().suspended)).toEqual(["packages/example#typecheck"]);
  expect(project.findings().epoch).not.toBe(epoch);

  project.write(project.source, "export const value = 2;\n");
  const next = project.run();
  expect(next.status, next.stdout + next.stderr).toBe(0);
  const licenses = `${REPLAYABLE} licenses:check`;
  expect(project.cachesOf(licenses)).toEqual([
    checkoutCache(project.root, project.findings().epoch),
  ]);
  expect(NodeFS.existsSync(checkoutCache(project.root, epoch))).toBe(false);
  const commands = project.calls().map(({ args }) => args.join(" "));
  expect(commands).not.toContain(REPLAYABLE_TYPECHECK);
});

it.each([
  { end: "was stopped", ending: { FAIL_EXIT: "137" } },
  { end: "never started", ending: { FAIL_UNSTARTED: "1" } },
  // Vite+ exits with success when a filter names no package.
  { end: "found nothing to run", ending: { FAIL_UNSTARTED: "1", FAIL_EXIT: "0" } },
])("takes a check that $end neither for nor against its cached pass", ({ ending }) => {
  using project = auditFixture();
  project.cacheStaticPass();
  const { cleanAt, epoch } = project.findings();
  const audit = project.audit(
    { CACHED_TASKS: "packages/example#typecheck", ...ending },
    "run --no-cache --filter example typecheck",
  );
  expect(audit.status, audit.stdout + audit.stderr).toBe(1);
  expect(project.findings()).toMatchObject({
    cleanAt,
    epoch,
    suspended: {},
    lastRun: {
      outcome: "incomplete",
      notes: [
        "cached passes without an uncached result: packages/example#typecheck",
        "checks that did not run to their end: packages/example#typecheck",
      ],
    },
  });
});

it("keeps static passes in the audit's own cache, whatever cache the caller chose", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const elsewhere = NodePath.join(project.home, "elsewhere");
  const result = project.run("", "", project.source, [], { VITE_CACHE_PATH: elsewhere });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const own = checkoutCache(project.root, "one");
  for (const task of ["licenses:check", "knip:check:files"]) {
    expect(project.cachesOf(`${REPLAYABLE} ${task}`)).toEqual([own]);
  }
  expect(project.cachesOf(REPLAYABLE_TYPECHECK)).toEqual([own]);
  expect(NodeFS.existsSync(elsewhere)).toBe(false);
});

it("compares only origin's main as it is now, and no part of the checks", () => {
  using project = auditFixture();
  const refused = (result: { status: number | null; stdout: string; stderr: string }) => {
    expect(result.status, result.stdout + result.stderr).toBe(1);
    return result.stdout + result.stderr;
  };
  expect(refused(project.audit({ CHECK_CHANGED_FAIL_FAST: "1" }))).toContain(
    "runs every check to its end",
  );
  expect(refused(project.run("", "", project.source, ["--audit"]))).toContain(
    "compares the passes of origin/main only",
  );
  project.write(project.source, "export const value = 2;\n");
  expect(refused(project.audit())).toContain("Run it with nothing uncommitted");

  // Another clone pushed since this one last fetched.
  project.commit("ahead");
  const ahead = project.git("rev-parse", "HEAD").toString().trim();
  project.publish();
  project.git("reset", "--hard", "HEAD~1");
  project.git("update-ref", "refs/remotes/origin/main", "HEAD");
  expect(refused(project.audit())).toContain(`main, which is at ${ahead.slice(0, 12)}`);
  expect(project.findings().lastRun).toBeUndefined();
});

it("answers no run with an earlier pass once a comparison found wrong ones", () => {
  using project = auditFixture();
  project.write("fixture.test.ts", PASSING_TEST);
  for (const [epoch, answers] of [
    ["one", false],
    ["one", true],
    ["two", false],
  ] as const) {
    project.setAudit({ epoch });
    const result = project.run();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout.includes(REUSED), epoch).toBe(answers);
  }
});

it("records no summary that vouches for a check while it is suspended", () => {
  using project = auditFixture();
  project.write(project.source, "export const value = 2;\n");
  const finding = { since: project.findings().since, commit: "0123456", record: "licenses:check" };
  for (const suspended of [{ "licenses:check": finding }, {}]) {
    project.setAudit({ suspended });
    const result = project.run();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).not.toContain(REUSED);
  }
});

it("fails a run during which a comparison found wrong passes, and no later run replays what it published", () => {
  using project = auditFixture();
  project.write("fixture.test.ts", PASSING_TEST);
  const file = NodePath.relative(project.root, auditFile(project.auditDirectory));
  const EDIT_TEXT = JSON.stringify({ ...project.findings(), epoch: "two" });
  const overtaken = project.run("", "test-cache", file, [], { ...REPLAYS, EDIT_TEXT });
  expect(overtaken.status, overtaken.stdout + overtaken.stderr).toBe(1);
  expect(overtaken.stdout).toContain(OVERTAKEN);
  const both = [[ANY_ORDER_FLAG, "fixture.test.ts"], ["fixture.test.ts"]];
  expect(project.sharedGroups()).toEqual({ one: both });

  const again = project.run();
  expect(again.status, again.stdout + again.stderr).toBe(0);
  expect(again.stdout).toContain("✓ fixture.test.ts (1 test)");
  expect(again.stdout).not.toContain("cache hit, replaying");
  expect(project.sharedGroups()).toEqual({ one: both, two: both });
});

it("fails a Windows job during which a comparison found wrong passes", () => {
  using project = auditFixture();
  project.write("fixture.test.ts", PASSING_TEST);
  const file = NodePath.relative(project.root, auditFile(project.auditDirectory));
  const job = windowsTests("fixture.test.ts");
  const recorded = project.run("", "", project.source, [], job);
  expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
  const overtaken = project.run("", "test-cache", file, [], {
    ...job,
    EDIT_TEXT: JSON.stringify({ ...project.findings(), epoch: "two" }),
  });
  expect(overtaken.status, overtaken.stdout + overtaken.stderr).toBe(1);
  expect(overtaken.stdout).toContain("pass  test (1 files)");
  expect(overtaken.stdout).toContain(OVERTAKEN);
});

it.each([
  { how: "ran every check", editStep: "", passedBefore: false, says: "check:changed summary" },
  { how: "answered with an earlier summary", editStep: "", passedBefore: true, says: REUSED },
  {
    how: "saw generated files change",
    editStep: "lint",
    passedBefore: false,
    says: "pass not cached: generated files changed during the run",
  },
])("fails a run that $how and recorded its pass just as a comparison found wrong ones", (run) => {
  using project = auditFixture();
  project.write("fixture.test.ts", PASSING_TEST);
  project.write(GENERATED, "export {};\n");
  if (run.passedBefore) {
    const before = project.run("", "", project.source, [], REPLAYS);
    expect(before.status, before.stdout + before.stderr).toBe(0);
    expect(before.stdout).toContain("push gate: recorded this pass");
  }
  const compared = NodePath.join(project.home, "compared.mjs");
  const audit = JSON.stringify({ ...project.findings(), epoch: "two" });
  NodeFS.writeFileSync(
    compared,
    `
    import fs from "node:fs";
    import path from "node:path";
    const { renameSync } = fs;
    fs.renameSync = (from, to) => {
      if (path.basename(path.dirname(to)) === "passed") {
        fs.writeFileSync(${JSON.stringify(auditFile(project.auditDirectory))}, ${JSON.stringify(audit)});
      }
      renameSync(from, to);
    };
    `,
  );
  const base = project.head();
  const overtaken = project.run("", run.editStep, GENERATED, [], {
    ...REPLAYS,
    NODE_OPTIONS: `--import=${NodeURL.pathToFileURL(compared).href}`,
  });
  expect(overtaken.status, overtaken.stdout + overtaken.stderr).toBe(1);
  expect(overtaken.stdout).toContain(run.says);
  expect(overtaken.stdout).toContain(OVERTAKEN);
  expect(overtaken.stdout).not.toContain("push gate: recorded this pass");
  project.commit("what it checked");
  expect(project.findings().epoch).toBe("two");
  expect(project.gatePasses(base)).toEqual([]);
});

it("passes a run that replayed nothing, whatever a comparison found meanwhile", () => {
  using project = auditFixture();
  project.write("fixture.test.ts", PASSING_TEST);
  const file = NodePath.relative(project.root, auditFile(project.auditDirectory));
  const EDIT_TEXT = JSON.stringify({ ...project.findings(), epoch: "two" });
  const base = project.head();
  const cold = project.run("", "test-cache", file, [], { EDIT_TEXT });
  expect(cold.status, cold.stdout + cold.stderr).toBe(0);
  project.commit("what it checked");
  expect(project.findings().epoch).toBe("two");
  expect(project.gatePasses(base)).toEqual([null]);
});

it("neither replays nor publishes a pass while the cache is known to miss edits", () => {
  using project = auditFixture();
  project.write("fixture.test.ts", PASSING_TEST);
  const { cleanAt } = project.findings();
  project.setAudit({ distrusted: { since: cleanAt!, commit: "0123456789abcdef" } });
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("the comparison at 0123456789ab found that the cache misses");
  expect(result.stdout).toContain("✓ fixture.test.ts (1 test)");
  expect(project.sharedGroups()).toEqual({});
});

it.each([
  { ending: "passes with nothing to check", base: "HEAD", status: 0 },
  { ending: "finds no base to compare with", base: "no-such-ref", status: 1 },
])("starts to expect comparisons with a clone's first check, one that $ending", (first) => {
  using project = launcherFixture();
  NodeFS.rmSync(auditFile(project.auditDirectory));
  const result = project.run("", "", project.source, [], {}, project.root, first.base);
  expect(result.status, result.stdout + result.stderr).toBe(first.status);
  expect(readCacheAudit(project.auditDirectory).audit?.since).toBeDefined();
});

it.each([
  { ending: "passes with nothing to check", base: "HEAD", status: 0 },
  { ending: "finds no base to compare with", base: "no-such-ref", status: 1 },
  { ending: "cannot install", failStep: "install --frozen-lockfile", edits: true, status: 1 },
  { ending: "runs every check", edits: true, status: 0 },
])("tells once what the comparisons need, first of all, in a run that $ending", (run) => {
  using project = launcherFixture();
  project.setCleanAge(SILENT_MS + 60_000);
  const { cleanAt } = readCacheAudit(project.auditDirectory).audit!;
  const suspension = { since: cleanAt!, commit: "0123456789abcdef", record: "blind.test.ts" };
  project.setAudit({ suspended: { "blind.test.ts": suspension } });
  if (run.edits) project.write(project.source, "export const value = 2;\n");
  const result = project.run(run.failStep, "", project.source, [], {}, project.root, run.base);
  expect(result.status, result.stdout + result.stderr).toBe(run.status);
  const lines = result.stdout.split("\n");
  expect(lines.slice(0, 2)).toEqual([
    expect.stringContaining(
      "ALERT: no uncached comparison of the check cache has succeeded for 36h",
    ),
    expect.stringContaining("ALERT: an uncached run contradicted the cached pass of blind.test.ts"),
  ]);
  expect(lines.filter((line) => line.includes("ALERT"))).toHaveLength(2);
});

it("starts to expect comparisons with a clone's first check, and leaves an unreadable audit alone", () => {
  using project = launcherFixture();
  const file = auditFile(project.auditDirectory);
  NodeFS.rmSync(file);
  project.write(project.source, "export const value = 2;\n");
  const first = project.run();
  expect(first.status, first.stdout + first.stderr).toBe(0);
  expect(first.stdout).toContain("this clone has no clean uncached comparison");
  expect(first.stdout).not.toContain("ALERT");
  const { audit } = readCacheAudit(project.auditDirectory);
  expect(audit).toEqual({
    epoch: audit?.epoch,
    since: audit?.since,
    suspended: {},
    unfiled: {},
  });

  NodeFS.writeFileSync(file, "{");
  const unreadable = project.run();
  expect(unreadable.status, unreadable.stdout + unreadable.stderr).toBe(0);
  expect(unreadable.stdout).toContain("ALERT: the cache audit cannot be read");
  expect(unreadable.stdout).toContain(
    "running every check uncached: the cache audit cannot be read",
  );
  expect(NodeFS.readFileSync(file, "utf8")).toBe("{");
});

it("keeps the tree a check failed on, which no commit holds", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const failed = project.run("lint");
  expect(failed.status, failed.stdout + failed.stderr).toBe(1);
  const ref = /kept the failed tree for 14 days: (\S+)/.exec(failed.stdout)?.[1];
  assert.ok(ref !== undefined, failed.stdout + failed.stderr);
  const read = (...args: Array<string>) => project.git(...args).toString();
  expect(read("show", `${ref}:${project.source}`)).toBe("export const value = 2;\n");
  const [, failure] = read("log", "-1", "--format=%B", ref).trim().split("\n\n");
  expect(JSON.parse(failure!)).toMatchObject({
    commit: read("rev-parse", "HEAD").trim(),
    mode: "full",
    steps: [{ name: "lint", outcome: "FAIL" }],
  });

  // Any later check removes what is past its 14 days, whether it fails or not.
  const old = NodeChildProcess.execFileSync(
    "git",
    ["commit-tree", "HEAD^{tree}", "-m", "an old failure"],
    {
      cwd: project.root,
      encoding: "utf8",
      maxBuffer: GIT_OUTPUT_MAX_BYTES,
      env: { ...env, GIT_COMMITTER_DATE: "@1577836800 +0000" },
    },
  ).trim();
  project.git(
    "update-ref",
    `refs/t3/failed-checks/${read("rev-parse", "HEAD^{tree}").trim()}`,
    old,
  );
  const passed = project.run();
  expect(passed.status, passed.stdout + passed.stderr).toBe(0);
  expect(read("for-each-ref", "--format=%(refname)", "refs/t3/").trim()).toBe(ref);
});

it("writes CHECK_CHANGED_METRICS_FILE on pass and fail, excludes slot wait from cached summary, clears child env, and cleans up temp files on error", async () => {
  using project = launcherFixture();
  const metricsRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-check-metrics-test-"));
  try {
    project.write(project.source, "export const value = 2;\n");

    // Hold the sole budget slot until check:changed announces waiting, then release it so the run
    // records a real non-zero slotWaitMs and logs `slot wait:` in live output without caching it.
    const budgetDir = project.budgetDir;
    NodeFS.mkdirSync(budgetDir, { recursive: true });
    const slotDb = new NodeSqlite.DatabaseSync(NodePath.join(budgetDir, "slot-0.sqlite"));
    slotDb.exec("BEGIN EXCLUSIVE;");
    const firstMetrics = NodePath.join(metricsRoot, "nested", "first.json");
    let firstStdout = "";
    let firstStderr = "";
    let firstStatus: number | null = null;
    try {
      const child = project.spawn(["--concurrency", "1"], {
        CHECK_CHANGED_METRICS_FILE: firstMetrics,
      });
      child.stdout.on("data", (chunk: Buffer) => {
        firstStdout += chunk.toString("utf8");
        if (slotDb.isOpen && firstStdout.includes("check:changed: waiting for ")) slotDb.close();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        firstStderr += chunk.toString("utf8");
      });
      firstStatus = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally {
      if (slotDb.isOpen) slotDb.close();
    }
    expect(firstStatus, firstStdout + firstStderr).toBe(0);
    expect(firstStdout).toMatch(/^\s+slot wait: \d+\.\ds$/m);
    const firstPayload = JSON.parse(NodeFS.readFileSync(firstMetrics, "utf8")) as {
      schema: number;
      slotWaitMs: number;
    };
    expect(firstPayload.schema).toBe(1);
    expect(firstPayload.slotWaitMs).toBeGreaterThanOrEqual(50);
    expect(
      project.settings().every((settings) => !("CHECK_CHANGED_METRICS_FILE" in settings)),
    ).toBe(true);

    // Cached summary must never contain ephemeral `slot wait:` lines.
    const cached = JSON.parse(
      NodeFS.readFileSync(
        NodePath.join(project.root, "node_modules/.cache/check-changed.json"),
        "utf8",
      ),
    ) as { key: string; summary: Array<string> };
    expect(cached.summary[0]).toBe("check:changed summary");
    expect(cached.summary.some((line) => line.includes("slot wait:"))).toBe(false);

    // Varying CHECK_CHANGED_METRICS_FILE must not bust the check:changed cache, and replay prints no slot wait.
    const secondMetrics = NodePath.join(metricsRoot, "second.json");
    const second = project.run("", "", project.source, ["--concurrency", "1"], {
      CHECK_CHANGED_METRICS_FILE: secondMetrics,
    });
    expect(second.status, second.stdout + second.stderr).toBe(0);
    expect(second.stdout).toContain("Checks passed with the previous run's summary.");
    expect(second.stdout).not.toContain("slot wait:");
    expect(project.calls().filter(({ args }) => args[0] === "lint")).toHaveLength(1);
    expect(JSON.parse(NodeFS.readFileSync(secondMetrics, "utf8"))).toEqual({
      schema: 1,
      complete: true,
      steps: expect.any(Array),
      slotWaitMs: 0,
      failedSteps: [],
      checkMode: "full",
    });

    // Failing runs still emit metrics, naming the steps that failed for the landing turn's back-off.
    project.write(project.source, "export const value = 3;\n");
    const failedMetrics = NodePath.join(metricsRoot, "failed.json");
    const failed = project.run("lint", "", project.source, [], {
      CHECK_CHANGED_METRICS_FILE: failedMetrics,
    });
    expect(failed.status, failed.stdout + failed.stderr).toBe(1);
    expect(JSON.parse(NodeFS.readFileSync(failedMetrics, "utf8"))).toEqual({
      schema: 1,
      complete: true,
      steps: expect.any(Array),
      slotWaitMs: 0,
      failedSteps: [{ name: "lint", outcome: "FAIL" }],
      checkMode: "full",
    });

    // When rename fails (destination is an existing directory), warn without failing and remove the *.tmp file.
    const existingDir = NodePath.join(metricsRoot, "existing-dir");
    NodeFS.mkdirSync(existingDir);
    const unwritable = project.run("", "", project.source, [], {
      CHECK_CHANGED_METRICS_FILE: existingDir,
    });
    expect(unwritable.status, unwritable.stdout + unwritable.stderr).toBe(0);
    expect(unwritable.stdout + unwritable.stderr).toContain("could not write metrics");
    expect(NodeFS.readdirSync(metricsRoot).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  } finally {
    removeDir(metricsRoot);
  }
});

it("removePathWithoutFollowingLinks unlinks symlinks/junctions with Windows EISDIR fallback without touching link targets", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-remove-link-"));
  try {
    const sharedStore = NodePath.join(root, "shared-store");
    NodeFS.mkdirSync(sharedStore, { recursive: true });
    const storeFile = NodePath.join(sharedStore, "index.js");
    NodeFS.writeFileSync(storeFile, "export {};\n");

    // Direct symlink/junction removal preserves target contents.
    const directLink = NodePath.join(root, "vite-plus");
    NodeFS.symlinkSync(sharedStore, directLink, "junction");
    removePathWithoutFollowingLinks(directLink);
    expect(NodeFS.existsSync(directLink)).toBe(false);
    expect(NodeFS.existsSync(storeFile)).toBe(true);

    // Real directory containing a nested symlink/junction removes the tree without touching the target.
    const copiedDir = NodePath.join(root, "copied-dir");
    NodeFS.mkdirSync(copiedDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(copiedDir, "local.txt"), "local");
    NodeFS.symlinkSync(sharedStore, NodePath.join(copiedDir, "nested-link"), "junction");
    removePathWithoutFollowingLinks(copiedDir);
    expect(NodeFS.existsSync(copiedDir)).toBe(false);
    expect(NodeFS.existsSync(storeFile)).toBe(true);

    // Regular file and missing path are handled cleanly.
    const regularFile = NodePath.join(root, "plain.txt");
    NodeFS.writeFileSync(regularFile, "plain");
    removePathWithoutFollowingLinks(regularFile);
    expect(NodeFS.existsSync(regularFile)).toBe(false);
    removePathWithoutFollowingLinks(NodePath.join(root, "does-not-exist"));

    // Simulated Windows EISDIR / EPERM on unlinkSync of a directory junction falls back to rmdirSync.
    for (const code of ["EISDIR", "EPERM"] as const) {
      const removedWithRmdir: Array<string> = [];
      removePathWithoutFollowingLinks("C:\\fake\\node_modules\\vite-plus", {
        lstatSync: (() => ({
          isSymbolicLink: () => true,
          isDirectory: () => false,
        })) as unknown as typeof NodeFS.lstatSync,
        readdirSync: (() => {
          throw new Error("must not traverse symlink target");
        }) as unknown as typeof NodeFS.readdirSync,
        unlinkSync: () => {
          throw Object.assign(new Error(code), { code });
        },
        rmdirSync: (path) => {
          removedWithRmdir.push(String(path));
        },
      });
      expect(removedWithRmdir).toEqual(["C:\\fake\\node_modules\\vite-plus"]);
    }
  } finally {
    removeDir(root);
  }
});

it("surfaces slow passing tests in check:changed summary across cached runs and stops test step when a static check fails", () => {
  using project = launcherFixture();
  const slowEntry = {
    file: "fixture.test.ts",
    name: "takes over 25 percent of timeout",
    durationMs: 3_000,
    timeoutMs: 10_000,
  };
  project.write(
    "fixture.test.ts",
    `import { it } from "vite-plus/test";
    it("emits a slow-test marker", () => {
      console.log(${JSON.stringify(`${SLOW_TEST_MARKER}${JSON.stringify(slowEntry)}`)});
    });`,
  );

  // When a static check fails, test step is stopped cleanly rather than running to completion.
  const failedStatic = project.run("lint", "", project.source, ["--concurrency", "1"]);
  expect(failedStatic.status, failedStatic.stdout + failedStatic.stderr).toBe(1);
  expect(failedStatic.stdout).toContain("FAIL  lint");
  expect(failedStatic.stdout).toContain("STOPPED  test (1 files)");
  expect(failedStatic.stdout).toContain("stopped after lint ended FAIL");
  expect(failedStatic.stdout).toContain(
    "STOPPED: a static check failed, so slow test steps were stopped.",
  );

  // When static checks pass, slow passing tests appear cleanly in the summary and raw markers are stripped.
  const firstPass = project.run("");
  expect(firstPass.status, firstPass.stdout + firstPass.stderr).toBe(0);
  expect(firstPass.stdout).toContain(
    "slow passing tests (>25% of timeout; test at a lower layer or make the case cheaper):",
  );
  expect(firstPass.stdout).toContain(
    "fixture.test.ts :: takes over 25 percent of timeout (3.00s / 10.00s, 30%)",
  );
  expect(firstPass.stdout).not.toContain(SLOW_TEST_MARKER);

  // Cached check:changed replay also preserves the slow passing tests summary.
  const cachedPass = project.run("");
  expect(cachedPass.status, cachedPass.stdout + cachedPass.stderr).toBe(0);
  expect(cachedPass.stdout).toContain("Checks passed with the previous run's summary.");
  expect(cachedPass.stdout).toContain(
    "fixture.test.ts :: takes over 25 percent of timeout (3.00s / 10.00s, 30%)",
  );

  // Deleting the check:changed pass-cache marker forces a fresh run whose test group replays from vp test-cache.
  NodeFS.rmSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json"));
  const testCacheReplay = project.run("");
  expect(testCacheReplay.status, testCacheReplay.stdout + testCacheReplay.stderr).toBe(0);
  expect(testCacheReplay.stdout).toContain("cache hit, replaying");
  expect(testCacheReplay.stdout).toContain(
    "fixture.test.ts :: takes over 25 percent of timeout (3.00s / 10.00s, 30%)",
  );
  expect(testCacheReplay.stdout).not.toContain(SLOW_TEST_MARKER);
});

it("names a file this run ran a second time when it reuses the previous run's summary", () => {
  using project = launcherFixture();
  // Outside the checkout, so both runs have the same inputs and only the second one reports the file.
  const late = NodePath.join(project.home, "late");
  // A test that is never cached, so an unchanged checkout runs it again.
  project.write(
    "scripts/lib/cached-tests.test.ts",
    `import { existsSync } from "node:fs";
    import { it } from "vite-plus/test";
    it("reports a second run", () => {
      if (existsSync(${JSON.stringify(late)})) console.log(${JSON.stringify(`${RETRIED_TEST_MARKER}"late.test.ts"`)});
    });`,
  );
  const note = "ran a second time, as nothing started it in time at first: late.test.ts";

  const first = project.run("");
  expect(first.status, first.stdout + first.stderr).toBe(0);
  expect(first.stdout).not.toContain(note);

  NodeFS.writeFileSync(late, "");
  const reused = project.run("");
  expect(reused.status, reused.stdout + reused.stderr).toBe(0);
  expect(reused.stdout).toContain("Checks passed with the previous run's summary.");
  expect(reused.stdout).toContain(note);
});

it("keeps in the pass receipt what became of each test file, whatever a test prints, when the run or its groups are replayed", () => {
  using project = launcherFixture();
  const config = "vite.config.mjs";
  project.write(
    config,
    NodeFS.readFileSync(NodePath.join(project.root, config), "utf8").replace(
      'include: ["**/*.{test,spec}.ts"],',
      'include: ["**/*.{test,spec}.ts"], exclude: ["**/node_modules/**", "**/excluded.test.ts"],',
    ),
  );
  project.commit("exclude a test file");
  // A nested run that ends the enclosing one's report, then launches and passes a file that never ran.
  const nested = [
    " Test Files  1 passed (1)",
    "$ VITE_CACHE_PATH= node 'scripts/lib/run-cached-test-group.ts' --allow-excluded './excluded.test.ts' -- ◉ cache hit, replaying",
    " RUN  v5.1.1 /elsewhere",
    " ✓ excluded.test.ts (1 test) 1ms",
    `${TEST_FILES_MARKER}${JSON.stringify({ "excluded.test.ts": "passed", "unselected.test.ts": "passed" })}`,
    " Test Files  1 passed (1)",
  ].join("\n");
  project.write(
    "fixture.test.ts",
    `import { it } from "vite-plus/test";
    it("prints a nested run", () => { console.log(${JSON.stringify(nested)}); });`,
  );
  project.write(
    "host.test.ts",
    'import { it } from "vite-plus/test"; it.skip("runs on another host", () => {});',
  );
  project.write("excluded.test.ts", 'throw new Error("the config leaves this file out");');

  const receipts = NodePath.join(project.root, ".git/t3-check-changed/passed");
  const takeReceipts = () =>
    NodeFS.readdirSync(receipts).map((name) => {
      const file = NodePath.join(receipts, name);
      const text = NodeFS.readFileSync(file, "utf8");
      NodeFS.rmSync(file);
      return JSON.parse(text);
    });
  const receipt = (epoch: string | null) => ({
    epoch,
    checkout: project.root,
    commit: project.git("rev-parse", "HEAD").toString().trim(),
    passed: ["fixture.test.ts"],
    skipped: ["host.test.ts"],
  });

  const first = project.run();
  expect(first.status, first.stdout + first.stderr).toBe(0);
  expect(first.stdout).toContain("pass  test (3 files)");
  expect(first.stdout).not.toContain(TEST_FILES_MARKER);
  expect(takeReceipts()).toEqual([receipt(null)]);

  const reusedPass = project.run();
  expect(reusedPass.stdout).toContain("Checks passed with the previous run's summary.");
  expect(takeReceipts()).toEqual([receipt("one")]);

  NodeFS.rmSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json"));
  const replayedGroups = project.run();
  const cacheHits = ({ stdout }: { stdout: string }) => stdout.split("cache hit, replaying").length;
  expect(cacheHits(replayedGroups)).toBeGreaterThan(cacheHits(first));
  expect(replayedGroups.stdout).not.toContain("Checks passed with the previous run's summary.");
  expect(takeReceipts()).toEqual([receipt("one")]);
});

it("records the test files of a pass for the commit their tests ran at, not the one HEAD is back at when the run ends", () => {
  using project = launcherFixture();
  project.write("fixture.test.ts", 'import { it } from "vite-plus/test"; it("passes", () => {});');
  project.write(".github/scripts/first.test.cjs", "");
  project.write("scripts/render-metrics.ts", "export {};\n");
  const head = project.git("rev-parse", "HEAD").toString().trim();

  const result = project.run("", "", project.source, [], { MOVE_HEAD: "around the tests" });

  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(project.git("rev-parse", "HEAD").toString().trim()).toBe(head);
  const ranAt = project.git("rev-parse", "HEAD@{1}").toString().trim();
  expect(ranAt).not.toBe(head);
  const receipts = NodePath.join(project.root, ".git/t3-check-changed/passed");
  expect(
    NodeFS.readdirSync(receipts).map((name) =>
      JSON.parse(NodeFS.readFileSync(NodePath.join(receipts, name), "utf8")),
    ),
  ).toEqual([
    {
      epoch: null,
      checkout: project.root,
      commit: ranAt,
      passed: ["fixture.test.ts"],
      skipped: [],
    },
  ]);
});

it("narrows runtime importer fan-out for provably erased type-only edits while retaining typecheck, colocated/source-reading tests, push gate receipt, and fail-open behavior", () => {
  using project = launcherFixture();
  const typesFile = "packages/example/types.ts";
  project.write(
    typesFile,
    [
      "export interface LaunchInput {",
      "  readonly demandId?: string;",
      "}",
      "export const buildTag = () => 1;",
      "export const version = buildTag();",
      "",
    ].join("\n"),
  );
  project.write(
    "packages/example/types.test.ts",
    [
      'import { expect, it } from "vite-plus/test";',
      'import { version } from "./types.ts";',
      'it("runs colocated test", () => { expect(version).toBeGreaterThan(0); });',
      "",
    ].join("\n"),
  );
  project.write(
    "packages/example/consumer.ts",
    ['import { version } from "./types.ts";', "export const consumed = version;", ""].join("\n"),
  );
  project.write(
    "packages/example/consumer.test.ts",
    [
      'import { expect, it } from "vite-plus/test";',
      'import { consumed } from "./consumer.ts";',
      'it("runs importer sibling test", () => { expect(consumed).toBeGreaterThan(0); });',
      "",
    ].join("\n"),
  );
  project.write(
    "packages/example/source-reader.test.ts",
    [
      'import * as NodeFS from "node:fs";',
      'import { expect, it } from "vite-plus/test";',
      'it("reads changed source file directly", () => {',
      '  const source = NodeFS.readFileSync(new URL("./types.ts", import.meta.url), "utf8");',
      '  expect(source).toContain("LaunchInput");',
      "});",
      "",
    ].join("\n"),
  );
  project.commit("baseline");

  // Positive control: widening an interface property is provably erased at runtime.
  project.write(
    typesFile,
    [
      "export interface LaunchInput {",
      "  readonly demandId?: string | null;",
      "}",
      "export const buildTag = () => 1;",
      "export const version = buildTag();",
      "",
    ].join("\n"),
  );
  const erasedRun = project.run("");
  expect(erasedRun.status, erasedRun.stdout + erasedRun.stderr).toBe(0);
  expect(erasedRun.stdout).toContain(
    "check:changed: skipping runtime importer fan-out for 1 provably erased type-only edit (typecheck, colocated, and source-reading tests kept): packages/example/types.ts",
  );
  expect(erasedRun.stdout).toContain("pass  typecheck example");
  expect(erasedRun.stdout).toContain("pass  test (2 files)");
  expect(erasedRun.stdout).toContain("push gate: recorded this pass for the working tree");

  // Negative control: a runtime value edit keeps full importer fan-out (including consumer.test.ts).
  project.write(
    typesFile,
    [
      "export interface LaunchInput {",
      "  readonly demandId?: string | null;",
      "}",
      "export const buildTag = () => 2;",
      "export const version = buildTag();",
      "",
    ].join("\n"),
  );
  const runtimeRun = project.run("");
  expect(runtimeRun.status, runtimeRun.stdout + runtimeRun.stderr).toBe(0);
  expect(runtimeRun.stdout).not.toContain("skipping runtime importer fan-out");
  expect(runtimeRun.stdout).toContain("pass  typecheck example");
  expect(runtimeRun.stdout).toContain("pass  test (3 files)");
  expect(runtimeRun.stdout).toContain("push gate: recorded this pass for the working tree");

  // Negative control (fail open on pragma/uncertain change): adding a bundler pragma comment keeps full selection.
  project.write(
    typesFile,
    [
      "export interface LaunchInput {",
      "  readonly demandId?: string | null;",
      "}",
      "export const buildTag = () => 1;",
      "export const version = /* #__PURE__ */ buildTag();",
      "",
    ].join("\n"),
  );
  const pragmaRun = project.run("");
  expect(pragmaRun.status, pragmaRun.stdout + pragmaRun.stderr).toBe(0);
  expect(pragmaRun.stdout).not.toContain("skipping runtime importer fan-out");
  expect(pragmaRun.stdout).toContain("pass  test (3 files)");

  // Mixed committed erased edit + uncommitted runtime edit against baseline fails open to full fan-out.
  project.write(
    typesFile,
    [
      "export interface LaunchInput {",
      "  readonly demandId?: string | null;",
      "}",
      "export const buildTag = () => 1;",
      "export const version = buildTag();",
      "",
    ].join("\n"),
  );
  project.commit("committed erased edit");
  project.write(
    typesFile,
    [
      "export interface LaunchInput {",
      "  readonly demandId?: string | null;",
      "}",
      "export const buildTag = () => 3;",
      "export const version = buildTag();",
      "",
    ].join("\n"),
  );
  const mixedRun = project.run("", "", project.source, [], {}, project.root, "HEAD~1");
  expect(mixedRun.status, mixedRun.stdout + mixedRun.stderr).toBe(0);
  expect(mixedRun.stdout).not.toContain("skipping runtime importer fan-out");
  expect(mixedRun.stdout).toContain("pass  test (3 files)");
});

it("refuses to run when an uncached test entry is missing, replaced by a directory, gitignored, or missing from hostUncachedTests", () => {
  using project = launcherFixture();
  const missingEntry = "apps/server/src/cli/uninstall.test.ts";
  const dirEntry = "apps/desktop/scripts/browser-secret-native.test.mjs";
  const hostEntry = "apps/server/src/cli/triage.test.ts";

  NodeFS.rmSync(NodePath.join(project.root, missingEntry));
  const missing = project.run();
  expect(missing.status, missing.stdout + missing.stderr).toBe(1);
  expect(missing.stdout + missing.stderr).toContain(missingEntry);
  expect(project.calls()).toEqual([]);

  project.write(missingEntry, "export {};\n");
  NodeFS.rmSync(NodePath.join(project.root, dirEntry));
  project.write(`${dirEntry}/case.test.mjs`, "export {};\n");
  const directory = project.run();
  expect(directory.status, directory.stdout + directory.stderr).toBe(1);
  expect(directory.stdout + directory.stderr).toContain(dirEntry);
  expect(project.calls()).toEqual([]);

  NodeFS.rmSync(NodePath.join(project.root, dirEntry), { recursive: true, force: true });
  project.write(dirEntry, "export {};\n");
  NodeFS.rmSync(NodePath.join(project.root, hostEntry));
  const missingHost = project.run();
  expect(missingHost.status, missingHost.stdout + missingHost.stderr).toBe(1);
  expect(missingHost.stdout + missingHost.stderr).toContain(hostEntry);
  expect(project.calls()).toEqual([]);

  project.write(hostEntry, "export {};\n");
  project.git("rm", "--cached", missingEntry);
  project.write(
    ".gitignore",
    `node_modules/\nrecords/\n.generated/\n.astro/\n.env*\n${missingEntry}\n`,
  );
  const ignored = project.run();
  expect(ignored.status, ignored.stdout + ignored.stderr).toBe(1);
  expect(ignored.stdout + ignored.stderr).toContain(missingEntry);
  expect(project.calls()).toEqual([]);
});

it("wires translations check with --check-scenario-labels for UI edits and deletion-only UI changes", () => {
  expect(shouldCheckTranslations(["apps/web/src/components/RemovedView.tsx"])).toBe(true);
  expect(shouldCheckTranslations(["packages/shared/src/removedLabels.ts"])).toBe(true);
  expect(shouldCheckTranslations(["packages/client-runtime/src/i18n/locales/uk.ts"])).toBe(true);
  expect(shouldCheckTranslations(["scripts/scenarios/nested/sub.e2e.ts"])).toBe(false);
  expect(shouldCheckTranslations(["apps/server/src/index.ts"])).toBe(false);
  expect(translationsStepArgs("origin/main")).toEqual([
    "exec",
    "node",
    "scripts/i18n-catalog.ts",
    "check",
    "--check-scenario-labels",
    "origin/main",
  ]);

  using project = launcherFixture();
  const base = String(project.git("rev-parse", "HEAD")).trim();
  project.write("packages/shared/src/uiCopy.ts", 'export const label = "Edit";\n');
  project.git("add", "packages/shared/src/uiCopy.ts");
  project.git("commit", "-m", "add shared ui copy");
  const baseWithUi = String(project.git("rev-parse", "HEAD")).trim();
  project.git("update-ref", "refs/remotes/origin/main", baseWithUi);
  NodeFS.rmSync(NodePath.join(project.root, "packages/shared/src/uiCopy.ts"));

  const failed = project.run("exec node scripts/i18n-catalog.ts");
  expect(failed.status, failed.stdout + failed.stderr).toBe(1);
  expect(failed.stdout).toContain("FAIL  translations");
  const translationsCall = project
    .calls()
    .find(({ args }) => args[2] === "scripts/i18n-catalog.ts");
  expect(translationsCall?.args, failed.stdout + failed.stderr).toEqual([
    "exec",
    "node",
    "scripts/i18n-catalog.ts",
    "check",
    "--check-scenario-labels",
    baseWithUi,
  ]);
  expect(baseWithUi).not.toBe(base);

  const passed = project.run();
  expect(passed.status, passed.stdout + passed.stderr).toBe(0);
  expect(passed.stdout).toContain("pass  translations");
});

it("selects the landing-turn TypeScript require load guard whenever landing-turn or a required TypeScript module changes", () => {
  const repoRoot = NodePath.resolve(import.meta.dirname, "..");
  const guard = ".github/scripts/landing-turn.load.test.cjs";
  const guardSource = NodeFS.readFileSync(NodePath.join(repoRoot, guard), "utf8");

  for (const target of [
    ".github/scripts/landing-turn.cjs",
    ".github/scripts/landing-turn.ts",
    ".github/scripts/process-tree.cjs",
    ".github/scripts/windows-check.cjs",
    ".github/scripts/windows-shadow.cjs",
    ".github/scripts/windows-stall-report.cjs",
    ".github/scripts/windows-tests.cjs",
    "packages/shared/src/machineCheckPolicy.ts",
    "packages/shared/src/windowsProcessTreeScript.ts",
    // No landing script loads this one: the next to be loaded needs no edit here or in the guard.
    "packages/shared/src/osWait.ts",
    "scripts/lib/windows-stall.ts",
    "scripts/check-changed-command.ts",
    "scripts/lib/cached-tests.ts",
    "scripts/lib/server-test-durations.ts",
  ]) {
    const files = new Set([guard, target]);
    const read = (file: string) => (file === guard ? guardSource : "");
    const selected = new Set([
      ...adjacentTests(files, [target]),
      ...testsReaching({ changed: [target], files, packages: [], read }),
    ]);
    expect(selected.has(guard), `expected ${target} to select ${guard}`).toBe(true);
    if (target.endsWith(".ts")) {
      const erasedSelected = new Set([
        ...adjacentTests(files, [target]),
        ...testsReaching({
          changed: [target],
          files,
          packages: [],
          read,
          erased: new Set([target]),
        }),
      ]);
      expect(
        erasedSelected.has(guard),
        `expected erased edit of ${target} to select ${guard}`,
      ).toBe(true);
    }
  }
});

it("parses package.json scripts.test for --suites instead of matching '\"test\":' substrings", () => {
  const invalidManifests = [
    JSON.stringify({
      name: "no-test",
      description: 'Mentions "test": "vp test run" outside scripts',
      test: "metadata field outside scripts",
    }),
    JSON.stringify({
      name: "no-test",
      dependencies: { test: "1.0.0" },
    }),
    JSON.stringify({
      name: "no-test",
      scripts: { build: 'echo "test": ok' },
      config: { test: "echo nope" },
    }),
    JSON.stringify({
      name: "no-test",
      scripts: { test: "" },
    }),
    JSON.stringify({
      name: "no-test",
      scripts: { test: "   \t\n " },
    }),
    JSON.stringify({
      name: "no-test",
      scripts: { test: 123 },
    }),
    JSON.stringify({
      name: "no-test",
      scripts: { test: ["vp test run"] },
    }),
    '{"name":"no-test","test":',
  ];
  for (const manifest of invalidManifests) {
    expect(hasPackageTestScript(manifest), manifest).toBe(false);
  }

  const validManifest = JSON.stringify({ name: "real-test", scripts: { test: "vp test run" } });
  expect(hasPackageTestScript(validManifest)).toBe(true);
  expect(hasManifestTestScript({ scripts: { test: "vp test run" } })).toBe(true);
  expect(hasManifestTestScript({ description: '"test": "vp test run"' })).toBe(false);

  using project = launcherFixture();
  project.write("packages/no-test/package.json", invalidManifests[0]!);
  const workspacePackages = readWorkspace(project.root);
  expect(workspacePackages.find((pkg) => pkg.dir === "packages/no-test")?.hasTest).toBe(false);
  const rejected = project.run(
    "",
    "",
    project.source,
    ["--suites", "packages/no-test"],
    undefined,
    project.root,
    null,
  );
  expect(rejected.status, `${rejected.stdout}${rejected.stderr}`).toBe(1);
  expect(rejected.stdout + rejected.stderr).toContain(
    "check:changed: packages/no-test has no package.json with a test script.",
  );
  expect(project.calls().some(({ args }) => args.includes("./packages/no-test"))).toBe(false);

  project.write("packages/real-test/package.json", validManifest);
  expect(readWorkspace(project.root).find((pkg) => pkg.dir === "packages/real-test")?.hasTest).toBe(
    true,
  );
  const accepted = project.run(
    "",
    "",
    project.source,
    ["--suites", "packages/real-test"],
    undefined,
    project.root,
    null,
  );
  expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
  expect(project.calls().map(({ args }) => args)).toContainEqual([
    "run",
    "--filter",
    "./packages/real-test",
    "test",
  ]);
});

it("drives check:changed knip steps from the shared structured knip passes without splitting package.json", () => {
  using project = launcherFixture();
  project.write(
    "package.json",
    JSON.stringify({
      type: "module",
      engines: { node: process.versions.node },
      scripts: { "knip:check": "node scripts/knip-check.ts" },
    }),
  );
  project.write(project.source, "export const value = 2;\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const commands = project.calls().map(({ args }) => args);
  expect(commands).toContainEqual([...REPLAYABLE.split(" "), "knip:check:files"]);
  expect(commands).toContainEqual([...REPLAYABLE.split(" "), "knip:check:exports"]);

  const repoManifest = JSON.parse(
    NodeFS.readFileSync(NodePath.resolve(import.meta.dirname, "../package.json"), "utf8"),
  ) as { readonly scripts: Record<string, string> };
  expect(repoManifest.scripts["knip:check"]).toBe("node scripts/knip-check.ts");
});
