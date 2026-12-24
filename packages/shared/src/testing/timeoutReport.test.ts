// @effect-diagnostics nodeBuiltinImport:off -- reads the report a nested Vitest wrote.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { afterAll, expect, it } from "vite-plus/test";

import { isWindowsHost } from "./hostPlatform.ts";
import { nestedVitest } from "./nestedVitest.ts";

// An argument of the fixture's children: the report must never print it.
const ARGUMENT = "argument-never-printed";

// Counts what the setup file loaded after it starts, which takes spawnSync when it loads.
const COUNTER = `
import NodeChildProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const { spawnSync } = NodeChildProcess;
globalThis.spawnSyncCalls = 0;
NodeChildProcess.spawnSync = (...args) => {
  globalThis.spawnSyncCalls += 1;
  return spawnSync(...args);
};
syncBuiltinESMExports();
`;

const TIMEOUTS = `
import * as NodeChildProcess from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

let child;
const startChild = () => {
  child = NodeChildProcess.spawn(
    process.execPath,
    ["-e", "setTimeout(() => {}, 60_000)", "${ARGUMENT}"],
    { stdio: "ignore", windowsHide: true },
  );
};
beforeEach(({ task, signal }) => {
  signal.addEventListener("abort", () => child?.kill("SIGKILL"));
  if (task.name !== "a hook waits") return;
  startChild();
  return new Promise(() => {});
}, 1_000);
afterEach(({ task }) => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  child = undefined;
  if (task.name === "a cleanup hook waits") return new Promise(() => {});
}, 1_000);

// First: the system can still be ending a killed child when the next test times out.
it("a test with a fake clock waits for nothing", () => {
  vi.useFakeTimers({ now: 0, toFake: ["Date", "performance", "setTimeout"] });
  return new Promise(() => {});
}, 1_000);

it("a test waits for a child", () => {
  // Linux finds the listing's program in PATH.
  vi.stubEnv("PATH", "");
  startChild();
  return new Promise(() => {});
}, 1_000);

it("a test blocks its process", () => {
  NodeChildProcess.spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 2_000)"], {
    windowsHide: true,
  });
  return new Promise(() => {});
}, 1_000);

it("a hook waits", () => {});

it("a cleanup hook waits", () => new Promise((resolve) => setTimeout(resolve, 1_500)));

it("a test fails before its limit", () => {
  expect(1).toBe(2);
});

it("each timeout listed the processes once", () => {
  // The five timeouts, and the blocking test's own call.
  expect(globalThis.spawnSyncCalls).toBe(6);
});
`;

const PASSING = `
import { expect, it } from "vite-plus/test";

it("a test passes", () => new Promise((resolve) => setTimeout(resolve, 50)));
it("the passing test started no process", () => {
  expect(globalThis.spawnSyncCalls).toBe(0);
});
`;

const REPORT = "report.json";
const setupFiles = ["./counter.mjs", NodePath.join(import.meta.dirname, "timeoutReport.ts")];

const nested = nestedVitest({
  packageDir: NodePath.join(import.meta.dirname, "../.."),
  files: {
    "package.json": '{"name":"timeouts","type":"module"}',
    "vite.config.mjs": `export default { test: ${JSON.stringify({ setupFiles })} };`,
    "counter.mjs": COUNTER,
    "timeouts.test.mjs": TIMEOUTS,
    "passing.test.mjs": PASSING,
  },
  args: ["--reporter=json", `--outputFile=${REPORT}`],
});

afterAll(nested.end);

/** What the run printed, and a fixture test's failure text, empty when it passed. */
const fixtures = async (signal: AbortSignal) => {
  const { folder, terminal } = await nested.run(signal);
  const report = NodePath.join(folder, REPORT);
  if (!NodeFS.existsSync(report)) throw new Error(`The nested run wrote no report:\n${terminal}`);
  const results = JSON.parse(NodeFS.readFileSync(report, "utf8")) as {
    readonly testResults: ReadonlyArray<{
      readonly assertionResults: ReadonlyArray<{
        readonly title: string;
        readonly failureMessages: ReadonlyArray<string>;
      }>;
    }>;
  };
  const failures = new Map(
    results.testResults.flatMap(({ assertionResults }) =>
      assertionResults.map(({ title, failureMessages }) => [title, failureMessages.join("\n")]),
    ),
  );
  const failureOf = (title: string): string => {
    const failure = failures.get(title);
    if (failure === undefined) {
      throw new Error(`The nested run has no result for "${title}". It printed:\n${terminal}`);
    }
    return failure;
  };
  return { terminal, failureOf };
};

const childLine = isWindowsHost
  ? / {2}- node\.exe \(pid \d+\): running for [\d.]+ s, CPU time [\d.]+ s\n/
  : / {2}- node \(pid \d+\): running for \d+ s, CPU time [\d.]+ s, state \S+\n/;

/** The numbers a failure's report gives for the test's own process, in seconds. */
const reported = (failure: string) => {
  const [, elapsed, late, idle, busy, cpu] =
    /When the limit fired, ([\d.]+) s after the test began \(at most ([\d.]+) s late\):\n- test process: event loop idle ([\d.]+) s, busy ([\d.]+) s, CPU time ([\d.]+) s\n/.exec(
      failure,
    ) ?? [];
  return {
    elapsed: Number(elapsed),
    late: Number(late),
    idle: Number(idle),
    busy: Number(busy),
    cpu: Number(cpu),
  };
};

it("names the child a timed out test waited for, in the terminal and in a saved report", async ({
  signal,
}) => {
  const { terminal, failureOf } = await fixtures(signal);
  const failure = failureOf("a test waits for a child");
  expect(failure).toContain("Test timed out in 1000ms.");
  expect(failure).toMatch(/- child processes alive: 1 \(listed in [\d.]+ s\)\n/);
  expect(failure).toMatch(childLine);
  expect(terminal).toMatch(childLine);
  expect(terminal).not.toContain(ARGUMENT);
});

it("shows an idle process and no child when a test with a fake clock waited for nothing", async ({
  signal,
}) => {
  const { failureOf } = await fixtures(signal);
  const failure = failureOf("a test with a fake clock waits for nothing");
  const { elapsed, idle, busy } = reported(failure);
  expect(elapsed).toBeGreaterThanOrEqual(1);
  expect(idle).toBeGreaterThan(busy);
  expect(failure).toMatch(/- child processes: none alive \(listed in [\d.]+ s\)/);
});

it("shows a busy event loop, little CPU time and a late limit when a test blocked its process", async ({
  signal,
}) => {
  const { failureOf } = await fixtures(signal);
  const { late, idle, busy, cpu } = reported(failureOf("a test blocks its process"));
  expect(late).toBeGreaterThanOrEqual(1);
  expect(busy).toBeGreaterThanOrEqual(2);
  expect(busy).toBeGreaterThan(idle);
  expect(cpu).toBeLessThan(busy / 2);
});

it("reports a beforeEach hook that timed out", async ({ signal }) => {
  const { failureOf } = await fixtures(signal);
  const failure = failureOf("a hook waits");
  expect(failure).toContain("Hook timed out in 1000ms.");
  expect(failure).toMatch(childLine);
});

it("does not call a hook's limit late for the time the test took before it", async ({ signal }) => {
  const { failureOf } = await fixtures(signal);
  const failure = failureOf("a cleanup hook waits");
  expect(failure).toContain("Hook timed out in 1000ms.");
  expect(failure).toMatch(/When the limit fired, [\d.]+ s after the test began:\n/);
});

it("adds nothing to another failure and starts nothing for a test that passes", async ({
  signal,
}) => {
  const { failureOf } = await fixtures(signal);
  expect(failureOf("a test fails before its limit")).not.toContain("When the limit fired");
  expect(failureOf("each timeout listed the processes once")).toBe("");
  expect(failureOf("a test passes")).toBe("");
  expect(failureOf("the passing test started no process")).toBe("");
});
