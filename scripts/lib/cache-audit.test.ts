// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  type AuditRun,
  type CacheAudit,
  type CachedClaim,
  cacheTrust,
  FRESH_MS,
  judgeClaims,
  readCacheAudit,
  recordComparison,
  SILENT_MS,
  unconfirmedClaims,
  updateCacheAudit,
} from "./cache-audit.ts";

const NOW = Date.UTC(2026, 11, 31, 12);
const MINUTE = 60_000;
const ago = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - ms));
const cleanAgo = (ms: number): CacheAudit => ({ cleanAt: ago(ms), suspended: {} });
const run = (outcome: AuditRun["outcome"], notes: ReadonlyArray<string> = []): AuditRun => ({
  at: ago(0),
  commit: "0123456789abcdef",
  outcome,
  compared: 1,
  notes,
});
const suspension = { since: ago(MINUTE), commit: "0123456789abcdef", record: "a.test.ts" };

const tempDirectory = () => {
  const path = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cache-audit-"));
  return {
    path,
    [Symbol.dispose]: () => NodeFS.rmSync(path, { recursive: true, force: true }),
  };
};

describe("cacheTrust", () => {
  it.each([
    ["a minute old", MINUTE],
    ["exactly 48 hours old", FRESH_MS],
  ])("replays cached passes while the last clean comparison is %s", (_, age) => {
    expect(cacheTrust(cleanAgo(age), NOW).trusted).toBe(true);
  });

  it.each([
    [
      "over 48 hours old",
      cleanAgo(FRESH_MS + 1),
      "the last clean uncached comparison is 48h old (limit 48h)",
    ],
    ["missing", { suspended: {} }, "this clone has no clean uncached comparison"],
    ["ahead of the clock", cleanAgo(-MINUTE), "this clone has no clean uncached comparison"],
    [
      "no time",
      { cleanAt: "yesterday", suspended: {} },
      "this clone has no clean uncached comparison",
    ],
    [
      "unreadable",
      { ...cleanAgo(MINUTE), unreadable: "it holds no audit" },
      "the cache audit cannot be read (it holds no audit)",
    ],
  ])("replays none once it is %s, and says why", (_, audit, why) => {
    const { trusted, lines } = cacheTrust(audit, NOW);
    expect(trusted).toBe(false);
    expect(lines[0]).toContain(`running every check uncached: ${why}`);
    expect(lines[0]).toContain("Run `vp run cache:audit`.");
  });

  it("alerts after 36 hours without a clean comparison, while passes still count", () => {
    expect(cacheTrust(cleanAgo(SILENT_MS), NOW)).toEqual({ trusted: true, lines: [] });
    const { trusted, lines } = cacheTrust(
      {
        ...cleanAgo(SILENT_MS + MINUTE),
        lastRun: run("incomplete", ["the comparison stopped: no space left"]),
      },
      NOW,
    );
    expect(trusted).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^ALERT: no uncached comparison .* for 36h \(limit 36h\)/);
    expect(lines[0]).toContain(
      "at 0123456789ab, ended incomplete: the comparison stopped: no space left",
    );
  });

  it("names each suspended check, and keeps the others replaying", () => {
    const audit = {
      ...cleanAgo(MINUTE),
      suspended: { "b.test.ts": suspension, "a#t": suspension },
    };
    const { trusted, lines } = cacheTrust(audit, NOW);
    expect(trusted).toBe(true);
    expect(lines).toEqual([expect.stringMatching(/^ALERT: .* cached pass of a#t, b\.test\.ts,/)]);
  });
});

describe("the recorded audit", () => {
  it("reads back what a comparison recorded", () => {
    using directory = tempDirectory();
    const clone = NodePath.join(directory.path, "t3-check-changed");
    expect(readCacheAudit(clone)).toEqual({ suspended: {} });
    updateCacheAudit(clone, () => cleanAgo(0));
    updateCacheAudit(clone, (audit) => ({ ...audit, suspended: { "a.test.ts": suspension } }));
    expect(readCacheAudit(clone)).toEqual({
      cleanAt: ago(0),
      suspended: { "a.test.ts": suspension },
    });
    expect(NodeFS.readdirSync(clone)).toEqual(["cache-audit.json"]);
  });

  it.each([
    ["cut short", '{"cleanAt":"2026-'],
    ["of another shape", '{"cleanAt":1,"suspended":{}}'],
    ["without its suspensions", '{"cleanAt":"2026-12-31T00:00:00.000Z"}'],
  ])("trusts no file %s", (_, text) => {
    using directory = tempDirectory();
    NodeFS.writeFileSync(NodePath.join(directory.path, "cache-audit.json"), text);
    const audit = readCacheAudit(directory.path);
    expect(audit.unreadable).toContain("cache-audit.json holds no audit");
    expect(cacheTrust(audit, NOW).trusted).toBe(false);
  });
});

const group = (...files: Array<string>): CachedClaim => ({ kind: "tests", files });
const task = (check: string): CachedClaim => ({ kind: "task", check });
const outcomes = (passed: Array<string>, failed: Array<string> = []) => ({
  passed: new Set(passed),
  failed: new Set(failed),
});

describe("judging cached passes", () => {
  it("runs again every pass the uncached run did not repeat in full", () => {
    const claims = [group("a", "b"), group("c", "d"), group("e"), task("p#typecheck"), task("q")];
    expect(
      unconfirmedClaims(claims, outcomes(["a", "b", "c", "p#typecheck"], ["d"])).map((claim) =>
        claims.indexOf(claim),
      ),
    ).toEqual([1, 2, 4]);
  });

  it("holds a pass contradicted only by a second failure of exactly what was recorded", () => {
    const twice = group("a", "b");
    const once = task("p#typecheck");
    const never = group("c");
    expect(judgeClaims([twice, once, never], outcomes(["a", "p#typecheck"], ["b"]))).toEqual({
      contradictions: [{ claim: twice, checks: ["b"] }],
      flaky: [once],
      unsettled: [never],
    });
  });
});

describe("recordComparison", () => {
  const before = cleanAgo(30 * MINUTE);
  const none = { contradictions: [], trackerBroken: false };

  it("renews trust only after a clean comparison", () => {
    expect(recordComparison(before, run("clean"), none).cleanAt).toBe(ago(0));
    expect(recordComparison(before, run("incomplete"), none).cleanAt).toBe(before.cleanAt);
  });

  it("ends trust at once when the cache missed an edit", () => {
    const after = recordComparison(before, run("contradiction"), {
      contradictions: [],
      trackerBroken: true,
    });
    expect(cacheTrust(after, NOW).trusted).toBe(false);
  });

  it("suspends each contradicted check, and a later clean comparison lifts none", () => {
    const contradictions = [{ claim: group("a", "b"), checks: ["b"] }];
    const found = recordComparison(before, run("contradiction"), {
      contradictions,
      trackerBroken: false,
    });
    expect(found.suspended).toEqual({
      b: { since: ago(0), commit: "0123456789abcdef", record: "a, b" },
    });
    expect(found.cleanAt).toBe(before.cleanAt);
    expect(recordComparison(found, run("clean"), none).suspended).toEqual(found.suspended);
  });
});
