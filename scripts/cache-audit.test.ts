// @effect-diagnostics nodeBuiltinImport:off - runs the command as the scheduler does, in a repository of its own.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { auditFile, type CacheAudit, readCacheAudit, writeCacheAudit } from "./lib/cache-audit.ts";
import { cachedOutputs, createViteCacheDb, testGroupKey } from "./lib/vite-task-cache.testkit.ts";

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
  const audit: CacheAudit = { epoch: "one", since: cleanAt, cleanAt, suspended };
  writeCacheAudit(directory, audit);
  return audit;
};
const suspended = () => readCacheAudit(directory).audit?.suspended;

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
    NodeFS.writeFileSync(auditFile(directory), "{");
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
    const { cleanAt } = cleanAgo(49 * HOUR, { "a.test.ts": SUSPENDED });
    const { status, stdout } = run(["status"]);
    expect(status).toBe(0);
    expect(stdout).toContain(`"cleanAt": "${cleanAt}"`);
    expect(stdout).toContain("running every check uncached");
    expect(stdout).toContain("ALERT: no uncached comparison of the check cache has succeeded for");
    expect(stdout).toContain("ALERT: an uncached run contradicted the cached pass of a.test.ts");
  });

  it("says that no check has run in the clone, or why its audit cannot be read", () => {
    expect(run(["status"])).toMatchObject({
      status: 0,
      stdout: expect.stringMatching(/^\{\}\n.*this clone has no clean uncached comparison/),
    });
    NodeFS.mkdirSync(directory, { recursive: true });
    NodeFS.writeFileSync(auditFile(directory), "{");
    expect(run(["status"]).stdout).toContain("the cache audit cannot be read");
  });
});

describe("cache-audit resume", () => {
  const record = () =>
    createViteCacheDb(NodePath.join(directory, "tests", "install.0"), "v23", [
      { key: testGroupKey(["a.test.ts"]), value: "suspended" },
      { key: testGroupKey(["b.test.ts"]), value: "other" },
    ]);

  it("removes what was still recorded before it lifts the suspension of just that check", () => {
    const file = record();
    const audit = cleanAgo(HOUR, { "a.test.ts": SUSPENDED, "b.test.ts": SUSPENDED });
    expect(run(["resume", "a.test.ts"])).toMatchObject({ status: 0, stderr: "" });
    expect(cachedOutputs(file)).toEqual(["other"]);
    expect(readCacheAudit(directory)).toEqual({
      audit: { ...audit, suspended: { "b.test.ts": SUSPENDED } },
    });
  });

  it("keeps a check suspended whose passes it could not remove", () => {
    NodeFS.writeFileSync(record(), "not a database".repeat(99));
    cleanAgo(HOUR, { "a.test.ts": SUSPENDED });
    const { status, stderr } = run(["resume", "a.test.ts"]);
    expect(status).toBe(1);
    expect(stderr).toContain("Still suspended, since passes could not be removed");
    expect(suspended()).toEqual({ "a.test.ts": SUSPENDED });
  });

  it("lifts nothing from an audit it cannot read", () => {
    NodeFS.mkdirSync(directory, { recursive: true });
    NodeFS.writeFileSync(auditFile(directory), "{");
    const { status, stderr } = run(["resume", "a.test.ts"]);
    expect(status).toBe(1);
    expect(stderr).toContain("holds no audit");
    expect(NodeFS.readFileSync(auditFile(directory), "utf8")).toBe("{");
  });

  it("refuses a check that is not suspended, naming those that are", () => {
    cleanAgo(HOUR, { "a.test.ts": SUSPENDED });
    const { status, stderr } = run(["resume", "a.test.ts", "c.test.ts"]);
    expect(status).toBe(1);
    expect(stderr).toContain("Not suspended: c.test.ts. Suspended: a.test.ts.");
    expect(suspended()).toEqual({ "a.test.ts": SUSPENDED });
  });
});
