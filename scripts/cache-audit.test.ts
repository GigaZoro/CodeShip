// @effect-diagnostics nodeBuiltinImport:off - runs the command as the scheduler does, in a repository of its own.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { type CacheAudit, readCacheAudit, updateCacheAudit } from "./lib/cache-audit.ts";
import { TEST_FILES_MARKER } from "./lib/cached-tests.ts";
import { createViteCacheDb, readViteCacheDb } from "./lib/vite-task-cache.testkit.ts";

const HOUR = 60 * 60 * 1000;
const SUSPENDED = { since: "2026-12-30T00:00:00.000Z", commit: "0123456", record: "a.test.ts" };

let root: string;
let directory: string;

beforeEach(() => {
  root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cache-audit-")));
  NodeChildProcess.execFileSync("git", ["init", "-q", root]);
  directory = NodePath.join(root, ".git", "t3-check-changed");
});
afterEach(() => NodeFS.rmSync(root, { recursive: true, force: true }));

const run = (args: ReadonlyArray<string>, scripts = import.meta.dirname) =>
  NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(scripts, "cache-audit.ts"), ...args],
    { cwd: root, encoding: "utf8" },
  );

/** Records a clean comparison that started this long before the repository was made. */
const cleanAgo = (ms: number, suspended: CacheAudit["suspended"] = {}) => {
  const cleanAt = DateTime.formatIso(DateTime.makeUnsafe(NodeFS.statSync(root).mtimeMs - ms));
  updateCacheAudit(directory, () => ({ cleanAt, suspended }));
  return cleanAt;
};

describe("cache-audit due", () => {
  it("starts a run without a clean comparison, and skips it while one is recent", () => {
    expect(run(["due"])).toMatchObject({ status: 0, stderr: "" });
    cleanAgo(19 * HOUR);
    expect(run(["due"])).toMatchObject({ status: 10, stderr: "" });
    cleanAgo(20 * HOUR);
    expect(run(["due"])).toMatchObject({ status: 0, stderr: "" });
  });

  it("starts a run when the recorded comparison cannot be read", () => {
    NodeFS.mkdirSync(directory, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(directory, "cache-audit.json"), "{");
    expect(run(["due"])).toMatchObject({ status: 0, stderr: "" });
  });

  it("answers in a checkout without an install", () => {
    for (const file of [
      "scripts/cache-audit.ts",
      "scripts/lib/cache-audit.ts",
      "scripts/lib/command-line.ts",
      ".github/scripts/git-limits.cjs",
    ]) {
      NodeFS.cpSync(NodePath.join(import.meta.dirname, "..", file), NodePath.join(root, file));
    }
    cleanAgo(HOUR);
    expect(run(["due"], NodePath.join(root, "scripts"))).toMatchObject({ status: 10, stderr: "" });
  });
});

describe("cache-audit status", () => {
  it("prints the recorded comparison with what stops cached passes", () => {
    const cleanAt = cleanAgo(49 * HOUR, { "a.test.ts": SUSPENDED });
    const { status, stdout } = run(["status"]);
    expect(status).toBe(0);
    expect(stdout).toContain(`"cleanAt": "${cleanAt}"`);
    expect(stdout).toContain("running every check uncached");
    expect(stdout).toContain("ALERT: an uncached run contradicted the cached pass of a.test.ts");
  });
});

describe("cache-audit resume", () => {
  const record = () =>
    createViteCacheDb(NodePath.join(directory, "tests", "install.0"), "v23", [
      { key: "suspended", value: `${TEST_FILES_MARKER}{"a.test.ts":"passed"}\n` },
      { key: "other", value: `${TEST_FILES_MARKER}{"b.test.ts":"passed"}\n` },
    ]);

  it("removes what was still recorded before it lifts the suspension of just that check", () => {
    const file = record();
    const cleanAt = cleanAgo(HOUR, { "a.test.ts": SUSPENDED, "b.test.ts": SUSPENDED });
    expect(run(["resume", "a.test.ts"])).toMatchObject({ status: 0, stderr: "" });
    expect(readViteCacheDb(file).entries.map(({ key }) => key)).toEqual(["other"]);
    expect(readCacheAudit(directory)).toEqual({ cleanAt, suspended: { "b.test.ts": SUSPENDED } });
  });

  it("keeps a check suspended whose passes it could not remove", () => {
    NodeFS.writeFileSync(record(), "not a database".repeat(99));
    cleanAgo(HOUR, { "a.test.ts": SUSPENDED });
    const { status, stderr } = run(["resume", "a.test.ts"]);
    expect(status).toBe(1);
    expect(stderr).toContain("Still suspended, since passes could not be removed");
    expect(readCacheAudit(directory).suspended).toEqual({ "a.test.ts": SUSPENDED });
  });

  it("refuses a check that is not suspended, naming those that are", () => {
    cleanAgo(HOUR, { "a.test.ts": SUSPENDED });
    const { status, stderr } = run(["resume", "a.test.ts", "c.test.ts"]);
    expect(status).toBe(1);
    expect(stderr).toContain("Not suspended: c.test.ts. Suspended: a.test.ts.");
    expect(readCacheAudit(directory).suspended).toEqual({ "a.test.ts": SUSPENDED });
  });
});
