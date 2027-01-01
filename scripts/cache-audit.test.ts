// @effect-diagnostics nodeBuiltinImport:off - runs the command as the scheduler does, in a repository of its own.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { GIT_OUTPUT_MAX_BYTES } from "../.github/scripts/git-limits.cjs";
import {
  auditFile,
  type CacheAudit,
  contradictedTitle,
  LOST_FINDINGS_TITLE,
  readCacheAudit,
  writeCacheAudit,
} from "./lib/cache-audit.ts";

const HOUR = 60 * 60 * 1000;
const SUSPENDED = { since: "2026-12-30T00:00:00.000Z", commit: "0123456", record: "a.test.ts" };
const TITLE = contradictedTitle("a.test.ts");

let root: string;
let directory: string;

beforeEach(() => {
  root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cache-audit-")));
  NodeChildProcess.execFileSync("git", ["init", "-q", root], { maxBuffer: GIT_OUTPUT_MAX_BYTES });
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
const cleanAgo = (
  ms: number,
  suspended: CacheAudit["suspended"] = {},
  unfiled: CacheAudit["unfiled"] = {},
) => {
  const cleanAt = DateTime.formatIso(DateTime.makeUnsafe(NodeFS.statSync(root).mtimeMs - ms));
  const audit: CacheAudit = { epoch: "one", since: cleanAt, cleanAt, suspended, unfiled };
  writeCacheAudit(directory, audit);
  return audit;
};
const suspended = () => readCacheAudit(directory).audit?.suspended;
const writeAuditFile = (content: string) => {
  NodeFS.mkdirSync(directory, { recursive: true });
  NodeFS.writeFileSync(auditFile(directory), content);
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
    writeAuditFile("{");
    expect(run(["due"])).toMatchObject({ status: 0, stderr: "" });
  });

  it("starts the count of a silence that no comparison may ever end", () => {
    const before = NodeFS.statSync(root).mtimeMs;
    run(["due"]);
    const { audit } = readCacheAudit(directory);
    expect(Date.parse(audit!.since)).toBeGreaterThanOrEqual(Math.floor(before));
    run(["due"]);
    expect(readCacheAudit(directory)).toEqual({ audit });
  });

  it("starts a run also where it cannot start that count", () => {
    NodeFS.writeFileSync(directory, "a file where the folder goes");
    const { status, stdout, stderr } = run(["due"]);
    expect({ status, stdout }).toEqual({
      status: 0,
      stdout: "An uncached comparison is due.\n",
    });
    expect(stderr).toContain("The silence of the comparison is not counted yet");
  });

  it("answers in a checkout without an install", () => {
    for (const file of [
      "scripts/cache-audit.ts",
      "scripts/lib/cache-audit.ts",
      "scripts/lib/command-line.ts",
      "scripts/lib/test-groups.ts",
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

  it("names each finding that has no work item yet", () => {
    cleanAgo(HOUR, {}, { [TITLE]: SUSPENDED });
    expect(run(["status"]).stdout).toContain(
      `TO FILE: ${TITLE} (found at 0123456, 2026-12-30T00:00:00.000Z; recorded as: a.test.ts)`,
    );
  });

  it("says that no check has run in the clone, or why its audit cannot be read", () => {
    expect(run(["status"])).toMatchObject({
      status: 0,
      stdout: expect.stringMatching(/^\{\}\n.*this clone has no clean uncached comparison/),
    });
    writeAuditFile("{");
    expect(run(["status"]).stdout).toContain("the cache audit cannot be read");
  });
});

describe("cache-audit filed", () => {
  it("takes just that finding off the list, and no longer starts a run for it", () => {
    const audit = cleanAgo(HOUR, { "a.test.ts": SUSPENDED }, { [TITLE]: SUSPENDED });
    expect(run(["due"])).toMatchObject({ status: 0, stderr: "" });
    expect(run(["filed", TITLE])).toMatchObject({ status: 0, stderr: "" });
    expect(readCacheAudit(directory)).toEqual({ audit: { ...audit, unfiled: {} } });
    expect(run(["due"])).toMatchObject({ status: 10, stderr: "" });
  });

  it("refuses a title it does not list, and takes none of the others off", () => {
    const audit = cleanAgo(HOUR, {}, { [TITLE]: SUSPENDED });
    const { status, stderr } = run(["filed", TITLE, "another"]);
    expect(status).toBe(1);
    expect(stderr).toContain(`Not unfiled: another. What is unfiled: ${TITLE}.`);
    expect(readCacheAudit(directory)).toEqual({ audit });
  });
});

describe("cache-audit resume", () => {
  it("lifts the suspension of just that check", () => {
    const audit = cleanAgo(HOUR, { "a.test.ts": SUSPENDED, "b.test.ts": SUSPENDED });
    expect(run(["resume", "a.test.ts"])).toMatchObject({ status: 0, stderr: "" });
    expect(readCacheAudit(directory)).toEqual({
      audit: { ...audit, suspended: { "b.test.ts": SUSPENDED } },
    });
  });

  it("lifts nothing from an audit it cannot read", () => {
    writeAuditFile("{");
    const { status, stderr } = run(["resume", "a.test.ts"]);
    expect(status).toBe(1);
    expect(stderr).toContain("holds no audit");
    expect(NodeFS.readFileSync(auditFile(directory), "utf8")).toBe("{");
  });

  it("refuses a check that is not suspended, naming those that are", () => {
    cleanAgo(HOUR, { "a.test.ts": SUSPENDED });
    const { status, stderr } = run(["resume", "a.test.ts", "c.test.ts"]);
    expect(status).toBe(1);
    expect(stderr).toContain("Not suspended: c.test.ts. What is suspended: a.test.ts.");
    expect(suspended()).toEqual({ "a.test.ts": SUSPENDED });
  });
});

describe("cache-audit recover", () => {
  it("keeps the suspensions a broken audit names, and trusts nothing recorded before", () => {
    writeAuditFile(
      JSON.stringify({ epoch: "one", since: 1, suspended: { "a.test.ts": SUSPENDED } }),
    );
    const { status, stdout, stderr } = run(["recover"]);
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    expect(stdout).toContain("Suspended: a.test.ts.");
    expect(stdout.match(/^TO FILE: .*(?= \(found at )/gm)).toEqual([
      `TO FILE: ${LOST_FINDINGS_TITLE}`,
      `TO FILE: ${TITLE}`,
    ]);
    const { audit } = readCacheAudit(directory);
    expect(audit).toMatchObject({ suspended: { "a.test.ts": SUSPENDED } });
    expect(audit?.epoch).not.toBe("one");
    expect(run(["due"])).toMatchObject({ status: 0, stderr: "" });
  });

  it("asks which checks were suspended when the file does not tell", () => {
    writeAuditFile("{");
    const refused = run(["recover"]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("does not tell which checks are suspended");
    expect(NodeFS.readFileSync(auditFile(directory), "utf8")).toBe("{");
    expect(run(["recover", "b.test.ts"])).toMatchObject({ status: 0, stderr: "" });
    expect(Object.keys(suspended()!)).toEqual(["b.test.ts"]);
  });

  it("takes the word that none was, and replaces no audit it can read", () => {
    writeAuditFile("{");
    expect(run(["recover", "none"])).toMatchObject({ status: 0, stderr: "" });
    expect(suspended()).toEqual({});
    const { status, stderr } = run(["recover", "none"]);
    expect(status).toBe(1);
    expect(stderr).toContain("nothing to recover");
  });
});
