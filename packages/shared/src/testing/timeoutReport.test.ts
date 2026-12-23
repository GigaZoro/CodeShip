// @effect-diagnostics nodeBuiltinImport:off -- runs a nested Vitest on fixture files outside any Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { afterAll, beforeAll, expect, it } from "vite-plus/test";

import { isWindowsHost } from "./hostPlatform.ts";

const packageDir = NodePath.join(import.meta.dirname, "../..");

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
afterEach(() => {
  vi.useRealTimers();
  child = undefined;
});

// First: the system can still be ending a killed child when the next test times out.
it("a test with a fake clock waits for nothing", () => {
  vi.useFakeTimers({ now: 0, toFake: ["Date", "performance", "setTimeout"] });
  return new Promise(() => {});
}, 1_000);

it("a test waits for a child", () => {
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

it("a test fails before its limit", () => {
  expect(1).toBe(2);
});

it("each timeout listed the processes once", () => {
  // The four timeouts, and the blocking test's own call.
  expect(globalThis.spawnSyncCalls).toBe(5);
});
`;

const PASSING = `
import { expect, it } from "vite-plus/test";

it("a test passes", () => new Promise((resolve) => setTimeout(resolve, 50)));
it("the passing test started no process", () => {
  expect(globalThis.spawnSyncCalls).toBe(0);
});
`;

let root: string;
let terminal: string;
/** Each fixture test's failure text, empty when it passed. */
let failures: ReadonlyMap<string, string>;

beforeAll(() => {
  root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-timeouts-")));
  const write = (name: string, content: string) =>
    NodeFS.writeFileSync(NodePath.join(root, name), content);
  write("package.json", '{"name":"timeouts","type":"module"}');
  write("counter.mjs", COUNTER);
  write("timeouts.test.mjs", TIMEOUTS);
  write("passing.test.mjs", PASSING);
  const setupFiles = ["./counter.mjs", NodePath.join(import.meta.dirname, "timeoutReport.ts")];
  write("vite.config.mjs", `export default { test: ${JSON.stringify({ setupFiles })} };`);
  NodeFS.symlinkSync(
    NodePath.join(packageDir, "node_modules"),
    NodePath.join(root, "node_modules"),
    "junction",
  );
  const report = NodePath.join(root, "report.json");
  const run = NodeChildProcess.spawnSync(
    process.execPath,
    [
      NodePath.join(packageDir, "node_modules/vite-plus/bin/vp"),
      "test",
      "run",
      "--reporter=default",
      "--reporter=json",
      `--outputFile=${report}`,
    ],
    { cwd: root, encoding: "utf8", timeout: 50_000, windowsHide: true },
  );
  terminal = NodeUtil.stripVTControlCharacters(`${run.stdout}\n${run.stderr}`);
  if (!NodeFS.existsSync(report)) throw new Error(`The nested run wrote no report:\n${terminal}`);
  const results = JSON.parse(NodeFS.readFileSync(report, "utf8")) as {
    readonly testResults: ReadonlyArray<{
      readonly assertionResults: ReadonlyArray<{
        readonly title: string;
        readonly failureMessages: ReadonlyArray<string>;
      }>;
    }>;
  };
  failures = new Map(
    results.testResults.flatMap(({ assertionResults }) =>
      assertionResults.map(({ title, failureMessages }) => [title, failureMessages.join("\n")]),
    ),
  );
});

afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true }));

const childLine = isWindowsHost
  ? / {2}- node\.exe \(pid \d+\): running for [\d.]+ s, CPU time [\d.]+ s\n/
  : / {2}- node \(pid \d+\): running for \d+ s, CPU time [\d.]+ s, state \S+\n/;

/** The numbers a failure's report gives for the test's own process, in seconds. */
const reported = (failure: string | undefined) => {
  const [, elapsed, late, idle, busy, cpu] =
    /When the limit fired, ([\d.]+) s after the test began \(at most ([\d.]+) s late\):\n- test process: event loop idle ([\d.]+) s, busy ([\d.]+) s, CPU time ([\d.]+) s\n/.exec(
      failure ?? "",
    ) ?? [];
  return {
    elapsed: Number(elapsed),
    late: Number(late),
    idle: Number(idle),
    busy: Number(busy),
    cpu: Number(cpu),
  };
};

it("names the child a timed out test waited for, in the terminal and in a saved report", () => {
  const failure = failures.get("a test waits for a child");
  expect(failure).toContain("Test timed out in 1000ms.");
  expect(failure).toMatch(/- child processes alive: 1 \(listed in [\d.]+ s\)\n/);
  expect(failure).toMatch(childLine);
  expect(terminal).toMatch(childLine);
  expect(terminal).not.toContain(ARGUMENT);
});

it("shows an idle process and no child when a test with a fake clock waited for nothing", () => {
  const failure = failures.get("a test with a fake clock waits for nothing");
  const { elapsed, idle, busy } = reported(failure);
  expect(elapsed).toBeGreaterThanOrEqual(1);
  expect(idle).toBeGreaterThan(busy);
  expect(failure).toMatch(/- child processes: none alive \(listed in [\d.]+ s\)/);
});

it("shows a busy event loop, little CPU time and a late limit when a test blocked its process", () => {
  const { late, idle, busy, cpu } = reported(failures.get("a test blocks its process"));
  expect(late).toBeGreaterThanOrEqual(1);
  expect(busy).toBeGreaterThanOrEqual(2);
  expect(busy).toBeGreaterThan(idle);
  expect(cpu).toBeLessThan(busy / 2);
});

it("reports a beforeEach hook that timed out", () => {
  const failure = failures.get("a hook waits");
  expect(failure).toContain("Hook timed out in 1000ms.");
  expect(failure).toMatch(childLine);
});

it("adds nothing to another failure and starts nothing for a test that passes", () => {
  expect(failures.get("a test fails before its limit")).not.toContain("When the limit fired");
  expect(failures.get("each timeout listed the processes once")).toBe("");
  expect(failures.get("a test passes")).toBe("");
  expect(failures.get("the passing test started no process")).toBe("");
});
