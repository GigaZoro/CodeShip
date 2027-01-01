// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  auditAlerts,
  auditDue,
  auditFile,
  type AuditRun,
  type CacheAudit,
  type CachedClaim,
  contradictedTitle,
  DUE_MS,
  disjointRuns,
  type Found,
  FRESH_MS,
  judgeClaim,
  LOST_FINDINGS_TITLE,
  MISSED_EDITS_TITLE,
  passCounts,
  readCacheAudit,
  rebuildAudit,
  recordComparison,
  SILENT_MS,
  startCacheAudit,
  type UncachedResult,
  type UncachedRun,
  unsettledChecks,
  whyUncached,
  writeCacheAudit,
} from "./cache-audit.ts";
import { ANY_ORDER_FLAG } from "./test-groups.ts";

const NOW = Date.UTC(2026, 11, 31, 12);
const MINUTE = 60_000;
const COMMIT = "0123456789abcdef";
const ago = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - ms));
/** A clone that has expected comparisons for a month. */
const base: CacheAudit = {
  epoch: "one",
  since: ago(30 * 24 * 60 * MINUTE),
  suspended: {},
  unfiled: {},
};
const cleanAgo = (ms: number): CacheAudit => ({ ...base, cleanAt: ago(ms) });
const run = (outcome: AuditRun["outcome"], notes: ReadonlyArray<string> = []): AuditRun => ({
  at: ago(0),
  commit: COMMIT,
  outcome,
  compared: 1,
  notes,
});
const finding = { since: ago(MINUTE), commit: COMMIT };
const suspension = { ...finding, record: "a.test.ts" };
const unfiled = { [contradictedTitle("a.test.ts")]: suspension };

const tempDirectory = () => {
  const path = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cache-audit-"));
  return {
    path,
    [Symbol.dispose]: () => NodeFS.rmSync(path, { recursive: true, force: true }),
  };
};

describe("whyUncached", () => {
  it.each([
    ["a minute old", MINUTE],
    ["exactly 48 hours old", FRESH_MS],
  ])("replays cached passes while the last clean comparison is %s", (_, age) => {
    expect(whyUncached({ audit: cleanAgo(age) }, NOW)).toBeUndefined();
  });

  it.each([
    [
      "the last clean comparison is over 48 hours old",
      { audit: cleanAgo(FRESH_MS + 1) },
      "the last clean uncached comparison is 48h old (limit 48h)",
    ],
    ["there never was one", { audit: base }, "this clone has no clean uncached comparison"],
    ["no check has run yet", {}, "this clone has no clean uncached comparison"],
    [
      "the last one is ahead of the clock",
      { audit: cleanAgo(-MINUTE) },
      "this clone has no clean uncached comparison",
    ],
    [
      "the cache is known to miss edits",
      { audit: { ...cleanAgo(MINUTE), distrusted: finding } },
      "the comparison at 0123456789ab found that the cache misses edits",
    ],
    [
      "the audit cannot be read",
      { unreadable: "it holds no audit" },
      "the cache audit cannot be read (it holds no audit)",
    ],
  ])("replays none when %s, and says why", (_, recorded, why) => {
    const line = whyUncached(recorded, NOW);
    expect(line).toContain(`running every check uncached: ${why}`);
    expect(line).toContain("Run `vp run cache:audit`.");
  });

  it("tells how the last comparison ended when that was not clean", () => {
    const lastRun = run("incomplete", ["the comparison stopped: no space left"]);
    expect(whyUncached({ audit: { ...base, lastRun } }, NOW)).toContain(
      "at 0123456789ab, ended incomplete: the comparison stopped: no space left",
    );
  });

  it("does not depend on suspended checks, which stay out of the cache by themselves", () => {
    const suspended = { "a#t": suspension };
    expect(whyUncached({ audit: { ...cleanAgo(MINUTE), suspended } }, NOW)).toBeUndefined();
  });
});

describe("auditAlerts", () => {
  it("alerts after 36 hours without a clean comparison, while passes still count", () => {
    expect(auditAlerts({ audit: cleanAgo(SILENT_MS) }, NOW)).toEqual([]);
    const lastRun = run("incomplete", ["the comparison stopped: no space left"]);
    const silent = { audit: { ...cleanAgo(SILENT_MS + MINUTE), lastRun } };
    expect(whyUncached(silent, NOW)).toBeUndefined();
    const alerts = auditAlerts(silent, NOW);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatch(/^ALERT: no uncached comparison .* for 36h \(limit 36h\)/);
    expect(alerts[0]).toContain(
      "at 0123456789ab, ended incomplete: the comparison stopped: no space left",
    );
  });

  it("alerts in a clone that waited 36 hours for its first comparison, and not before", () => {
    const alerts = (waited: number) => auditAlerts({ audit: { ...base, since: ago(waited) } }, NOW);
    expect(alerts(SILENT_MS)).toEqual([]);
    expect(alerts(SILENT_MS + MINUTE)).toEqual([expect.stringContaining("for 36h (limit 36h)")]);
  });

  it("names each suspended check", () => {
    const suspended = { "b.test.ts": suspension, "a#t": suspension };
    expect(auditAlerts({ audit: { ...cleanAgo(MINUTE), suspended } }, NOW)).toEqual([
      expect.stringMatching(/^ALERT: .* cached pass of a#t, b\.test\.ts,/),
    ]);
  });

  it("says nothing in a clone where no check has run, and alerts where the audit cannot tell", () => {
    expect(auditAlerts({}, NOW)).toEqual([]);
    expect(auditAlerts({ unreadable: "it holds no audit" }, NOW)).toEqual([
      expect.stringMatching(/^ALERT: the cache audit cannot be read \(it holds no audit\)/),
    ]);
  });
});

describe("auditDue", () => {
  it.each([
    ["never compared", {}, true],
    ["compared 20 hours ago", { audit: cleanAgo(DUE_MS) }, false],
    ["compared longer ago", { audit: cleanAgo(DUE_MS + 1) }, true],
    ["found to miss edits since", { audit: { ...cleanAgo(MINUTE), distrusted: finding } }, true],
    ["whose finding nobody filed", { audit: { ...cleanAgo(MINUTE), unfiled } }, true],
    ["unreadable", { unreadable: "it holds no audit" }, true],
  ])("answers for a cache %s", (_, recorded, due) => {
    expect(auditDue(recorded, NOW)).toBe(due);
  });
});

describe("the recorded audit", () => {
  it("reads back what was written", () => {
    using directory = tempDirectory();
    const clone = NodePath.join(directory.path, "t3-check-changed");
    expect(readCacheAudit(clone)).toEqual({});
    const audit: CacheAudit = {
      ...cleanAgo(0),
      lastRun: run("contradiction", ["note"]),
      distrusted: finding,
      suspended: { "a.test.ts": suspension },
      unfiled,
    };
    writeCacheAudit(clone, audit);
    expect(readCacheAudit(clone)).toEqual({ audit });
    expect(NodeFS.readdirSync(clone)).toEqual(["cache-audit.json"]);
  });

  const { suspended: _, ...unsuspended } = base;
  const { unfiled: __, ...untold } = base;
  it.each<[string, unknown]>([
    ["that is no object", null],
    ["without an epoch", { ...base, epoch: undefined }],
    ["without its start", { ...base, since: undefined }],
    ["whose start is no time", { ...base, since: "yesterday" }],
    ["whose clean time is a number", { ...base, cleanAt: 1 }],
    ["whose clean time is no time", { ...base, cleanAt: "yesterday" }],
    ["whose clean time is on no calendar", { ...base, cleanAt: "2026-02-30T12:00:00.000Z" }],
    ["whose clean time is written otherwise", { ...base, cleanAt: "2026-12-31T11:00:00Z" }],
    ["whose epoch leads out of its folder", { ...base, epoch: "../one" }],
    ["without its suspensions", unsuspended],
    ["that does not tell what is unfiled", untold],
    ["with an empty unfiled finding", { ...base, unfiled: { title: null } }],
    ["whose suspensions are a list", { ...base, suspended: [] }],
    ["with an empty suspension", { ...base, suspended: { "a.test.ts": null } }],
    ["with a suspension that names no record", { ...base, suspended: { "a.test.ts": finding } }],
    ["whose cache misses edits since no time", { ...base, distrusted: { commit: COMMIT } }],
    ["whose last run has no notes", { ...base, lastRun: { ...run("clean"), notes: undefined } }],
    ["whose last run ended otherwise", { ...base, lastRun: { ...run("clean"), outcome: "ok" } }],
  ])("trusts no file %s", (_, content) => {
    using directory = tempDirectory();
    NodeFS.writeFileSync(auditFile(directory.path), JSON.stringify(content));
    const recorded = readCacheAudit(directory.path);
    expect(recorded.audit).toBeUndefined();
    expect(recorded.unreadable).toContain("cache-audit.json holds no audit");
    expect(whyUncached(recorded, NOW)).toContain("the cache audit cannot be read");
  });

  it("trusts no file cut short", () => {
    using directory = tempDirectory();
    NodeFS.writeFileSync(auditFile(directory.path), JSON.stringify(base).slice(0, 20));
    expect(readCacheAudit(directory.path).unreadable).toContain("holds no audit");
  });

  it("is started once, and never in the place of another file", () => {
    using directory = tempDirectory();
    const clone = NodePath.join(directory.path, "t3-check-changed");
    startCacheAudit(clone, ago(MINUTE));
    const { audit } = readCacheAudit(clone);
    expect(audit).toEqual({
      epoch: expect.any(String),
      since: ago(MINUTE),
      suspended: {},
      unfiled: {},
    });
    startCacheAudit(clone, ago(0));
    expect(readCacheAudit(clone)).toEqual({ audit });
    NodeFS.writeFileSync(auditFile(clone), "{");
    startCacheAudit(clone, ago(0));
    expect(NodeFS.readFileSync(auditFile(clone), "utf8")).toBe("{");
    expect(NodeFS.readdirSync(clone)).toEqual(["cache-audit.json"]);
  });
});

describe("rebuildAudit", () => {
  const unknown = (check: string) => ({ since: ago(0), commit: "unknown", record: check });
  const lostFindings = { [LOST_FINDINGS_TITLE]: unknown("unknown findings") };

  it.each<[string, string | undefined, ReadonlyArray<string> | undefined, object | undefined]>([
    ["nothing from a file cut short", '{"suspended":{"a.test.ts":', undefined, undefined],
    ["nothing from a file no one may read", undefined, undefined, undefined],
    ["nothing from a file of another shape", '{"suspended":[]}', undefined, undefined],
    [
      "what the file still names, whatever else in it is broken",
      JSON.stringify({ epoch: 1, suspended: { "a.test.ts": suspension, "p#t": null } }),
      undefined,
      { "a.test.ts": suspension, "p#t": unknown("p#t") },
    ],
    [
      "what the caller names beside it, without replacing what the file knows",
      JSON.stringify({ suspended: { "a.test.ts": suspension } }),
      ["a.test.ts", "b.test.ts"],
      { "a.test.ts": suspension, "b.test.ts": unknown("b.test.ts") },
    ],
    ["that nothing was suspended", "{", [], {}],
  ])("keeps %s", (_, text, named, suspended) => {
    expect(rebuildAudit(text, named, ago(0))).toEqual(
      suspended && {
        epoch: expect.not.stringMatching(/^one$/),
        since: ago(0),
        suspended,
        unfiled: {
          ...lostFindings,
          ...Object.fromEntries(
            Object.entries(suspended).map(([check, found]) => [contradictedTitle(check), found]),
          ),
        },
      },
    );
  });

  it.each<[string, unknown, object]>([
    ["with what it says", finding, finding],
    ["whose own words are broken", { since: "yesterday" }, { since: ago(0), commit: "unknown" }],
    ["that is null", null, { since: ago(0), commit: "unknown" }],
  ])("keeps a finding that the cache misses edits %s, and files it", (_, left, distrusted) => {
    const missedEdit = { [MISSED_EDITS_TITLE]: { ...distrusted, record: "unknown inputs" } };
    for (const [unfiled, lost] of [
      [{}, {}],
      [undefined, lostFindings],
      [null, lostFindings],
    ]) {
      const text = JSON.stringify({ distrusted: left, suspended: {}, unfiled });
      const rebuilt = rebuildAudit(text, undefined, ago(0));
      expect(rebuilt?.distrusted).toEqual(distrusted);
      expect(rebuilt?.unfiled).toEqual({ ...missedEdit, ...lost });
      expect(whyUncached({ audit: rebuilt! }, NOW)).toContain("the cache misses edits");
    }
  });

  it("files the missed edit under what the file still says of it", () => {
    const filed = { [MISSED_EDITS_TITLE]: { ...finding, record: "child" } };
    const text = JSON.stringify({ distrusted: finding, suspended: {}, unfiled: filed });
    expect(rebuildAudit(text, undefined, ago(0))?.unfiled).toEqual(filed);
  });

  it("keeps a finding whose check is no longer suspended", () => {
    const text = JSON.stringify({ suspended: {}, unfiled: { ...unfiled, other: null } });
    expect(rebuildAudit(text, undefined, ago(0))?.unfiled).toEqual({
      ...unfiled,
      other: unknown("other"),
    });
  });
});

describe("passCounts", () => {
  it("counts a pass only in the epoch it replayed others from", () => {
    using directory = tempDirectory();
    expect(passCounts(directory.path, "one")).toBe(false);
    writeCacheAudit(directory.path, base);
    expect(passCounts(directory.path, "one")).toBe(true);
    expect(passCounts(directory.path, "two")).toBe(false);
    expect(passCounts(directory.path, undefined)).toBe(false);
    NodeFS.writeFileSync(auditFile(directory.path), "{");
    expect(passCounts(directory.path, "one")).toBe(false);
  });

  it("counts one that replayed nothing, whatever the audit says", () => {
    using directory = tempDirectory();
    expect(passCounts(directory.path, null)).toBe(true);
    NodeFS.writeFileSync(auditFile(directory.path), "{");
    expect(passCounts(directory.path, null)).toBe(true);
  });
});

const group = (...items: Array<string>): CachedClaim => ({ kind: "tests", group: items });
const typecheck: CachedClaim = { kind: "task", check: "p#typecheck" };
const passed = (...checks: Array<string>): UncachedResult => ({
  checks,
  outcome: "passed",
  failing: [],
  interrupted: [],
});
const failed = (checks: Array<string>, ...failing: Array<string>): UncachedResult => ({
  checks,
  outcome: "failed",
  failing,
  interrupted: [],
});
const unsettled = (...checks: Array<string>): UncachedResult => ({
  checks,
  outcome: "unsettled",
  failing: [],
  interrupted: [],
});

describe("judgeClaim", () => {
  const pair = group("a", "b");
  it.each<[string, CachedClaim, ReadonlyArray<UncachedRun>, ReturnType<typeof judgeClaim>]>([
    [
      "confirms a group whose files passed, however the first run grouped them",
      pair,
      [[passed("a", "c"), passed("b")]],
      { verdict: "confirmed" },
    ],
    ["confirms a task that passed", typecheck, [[passed("p#typecheck")]], { verdict: "confirmed" }],
    [
      "leaves a group undecided when one of its files did not run to its end",
      pair,
      [[passed("a"), unsettled("b")]],
      { verdict: "undecided" },
    ],
    ["leaves a check undecided that no run named", pair, [[passed("c")]], { verdict: "undecided" }],
    [
      "suspects a pass after a first failure",
      pair,
      [[passed("a"), failed(["b"], "b")]],
      { verdict: "suspected" },
    ],
    [
      "blames no file of a group for another one's failure",
      group("a"),
      [[failed(["a", "c"], "c")]],
      { verdict: "undecided" },
    ],
    [
      "contradicts only the file that failed twice",
      pair,
      [[passed("a"), failed(["b"], "b")], [failed(["a", "b"], "b")]],
      { verdict: "contradicted", checks: ["b"] },
    ],
    [
      "still suspects one whose failures are of different files",
      pair,
      [[passed("a"), failed(["b"], "b")], [failed(["a", "b"], "a")]],
      { verdict: "suspected" },
    ],
    [
      "contradicts a file whose second failure is in the third run",
      pair,
      [[passed("a"), failed(["b"], "b")], [failed(["a", "b"], "a")], [failed(["a", "b"], "b")]],
      { verdict: "contradicted", checks: ["b"] },
    ],
    [
      "calls a failure flaky once the group passes as recorded",
      pair,
      [[passed("a"), failed(["b"], "b")], [passed("a", "b")]],
      { verdict: "flaky" },
    ],
    [
      "takes no pass of another group for the recorded one's",
      pair,
      [[failed(["a", "b"], "b")], [passed("a"), passed("b")]],
      { verdict: "suspected" },
    ],
    [
      "contradicts a whole group that twice failed without naming a file",
      pair,
      [[failed(["a", "b"])], [failed(["a", "b"])]],
      { verdict: "contradicted", checks: ["a", "b"] },
    ],
    [
      "blames no recorded group for a nameless failure of a larger one",
      group("a"),
      [[failed(["a", "c"])], [failed(["a"])]],
      { verdict: "suspected" },
    ],
    [
      "contradicts a task that failed twice",
      typecheck,
      [[failed(["p#typecheck"])], [failed(["p#typecheck"])]],
      { verdict: "contradicted", checks: ["p#typecheck"] },
    ],
    [
      "takes a file's pass in its own order for none in random order",
      group(ANY_ORDER_FLAG, "a"),
      [[passed("a")], [passed("a")]],
      { verdict: "undecided" },
    ],
    [
      "confirms a pass in random order by that order alone",
      group(ANY_ORDER_FLAG, "a"),
      [[failed(["a"], "a")], [passed(ANY_ORDER_FLAG, "a")]],
      { verdict: "confirmed" },
    ],
    [
      "counts no failure in random order against the file's own order",
      group("a"),
      [[failed(["a"], "a")], [failed([ANY_ORDER_FLAG, "a"], "a")]],
      { verdict: "suspected" },
    ],
    [
      "contradicts the file whose random order twice failed",
      group(ANY_ORDER_FLAG, "a"),
      [[passed("a")], [failed([ANY_ORDER_FLAG, "a"], "a")], [failed([ANY_ORDER_FLAG, "a"], "a")]],
      { verdict: "contradicted", checks: ["a"] },
    ],
    [
      "contradicts the file whose random order twice failed without naming it",
      group(ANY_ORDER_FLAG, "a"),
      [[passed("a")], [failed([ANY_ORDER_FLAG, "a"])], [failed([ANY_ORDER_FLAG, "a"])]],
      { verdict: "contradicted", checks: ["a"] },
    ],
    [
      "contradicts the file whose random order failed once by name and once without one",
      group(ANY_ORDER_FLAG, "a"),
      [[passed("a")], [failed([ANY_ORDER_FLAG, "a"], "a")], [failed([ANY_ORDER_FLAG, "a"])]],
      { verdict: "contradicted", checks: ["a"] },
    ],
    [
      "still suspects a group whose nameless failure may be another file's than the one it named",
      pair,
      [[passed("a"), failed(["b"], "b")], [failed(["a", "b"])]],
      { verdict: "suspected" },
    ],
    [
      "counts no run that was stopped as a failure",
      typecheck,
      [[failed(["p#typecheck"])], [unsettled("p#typecheck")]],
      { verdict: "suspected" },
    ],
  ])("%s", (_, claim, runs, verdict) => {
    expect(judgeClaim(claim, runs)).toEqual(verdict);
  });
});

describe("disjointRuns", () => {
  it("puts two passes that share a file in different runs, and all others together", () => {
    const [ab, bc, c, d] = [group("a", "b"), group("b", "c"), group("c"), group("d")];
    expect(disjointRuns([ab, bc, c, d, typecheck])).toEqual([[ab, c, d, typecheck], [bc]]);
    expect(disjointRuns([])).toEqual([]);
  });

  it("keeps a file's random order apart from its own order, and from nothing else", () => {
    const [a, b] = [group(ANY_ORDER_FLAG, "a"), group(ANY_ORDER_FLAG, "b")];
    expect(disjointRuns([group("a", "c"), a, b])).toEqual([[group("a", "c"), b], [a]]);
  });
});

describe("unsettledChecks", () => {
  it("names what no run brought to its end", () => {
    const first = [passed("a"), unsettled("b", "c"), unsettled("d"), failed(["e"])];
    expect(unsettledChecks([first])).toEqual([unsettled("b", "c"), unsettled("d")]);
    expect(unsettledChecks([first, [passed("d", "b")]])).toEqual([unsettled("b", "c")]);
    expect(unsettledChecks([first, [failed(["b", "c"], "c")], [passed("d")]])).toEqual([]);
  });

  it("lets a pass in random order settle nothing that a file's own order left open", () => {
    expect(unsettledChecks([[unsettled("a")], [passed(ANY_ORDER_FLAG, "a")]])).toEqual([
      unsettled("a"),
    ]);
  });

  it("names what was stopped after a failure, whichever run it was in and whatever another says", () => {
    const stopped = { ...unsettled("a"), interrupted: ["a"] };
    expect(unsettledChecks([[stopped], [passed("a")]])).toEqual([stopped]);
    expect(unsettledChecks([[failed(["a"], "a")], [stopped], [passed("a")]])).toEqual([stopped]);
  });

  it("names one whose stopped attempt a completed failure followed in the same run", () => {
    const both = { ...failed(["a"], "a"), interrupted: ["a"] };
    expect(unsettledChecks([[both], [passed("a")]])).toEqual([both]);
  });
});

describe("recordComparison", () => {
  const before = cleanAgo(30 * MINUTE);
  const found = (over: Partial<Found> = {}): Found => ({
    epoch: "one",
    contradictions: [],
    missedEdits: [],
    ...over,
  });

  it("renews trust only after a clean comparison", () => {
    expect(recordComparison(before, run("clean"), found())).toEqual({
      ...before,
      cleanAt: ago(0),
      lastRun: run("clean"),
    });
    expect(recordComparison(before, run("incomplete"), found())).toEqual({
      ...before,
      lastRun: run("incomplete"),
    });
  });

  it("ends trust when the cache missed an edit, until a comparison is clean again", () => {
    const broken = recordComparison(
      before,
      run("contradiction"),
      found({ missedEdits: ["direct"] }),
    );
    expect(whyUncached({ audit: broken }, NOW)).toContain("the cache misses edits");
    expect(broken.epoch).not.toBe("one");
    const { epoch } = broken;
    const still = recordComparison(broken, run("incomplete"), found({ epoch }));
    expect(whyUncached({ audit: still }, NOW)).toContain("the cache misses edits");
    const clean = recordComparison(still, run("clean"), found({ epoch }));
    expect(whyUncached({ audit: clean }, NOW)).toBeUndefined();
  });

  it("suspends each contradicted check, and a later clean comparison lifts none", () => {
    const contradictions = [{ claim: group("a", "b"), checks: ["b"] }];
    const wrong = recordComparison(before, run("contradiction"), found({ contradictions }));
    expect(wrong.suspended).toEqual({ b: { since: ago(0), commit: COMMIT, record: "a, b" } });
    expect(wrong.cleanAt).toBe(before.cleanAt);
    expect(wrong.unfiled).toEqual({ [contradictedTitle("b")]: wrong.suspended.b });
    expect(wrong.epoch).not.toBe("one");
    const clean = recordComparison(wrong, run("clean"), found({ epoch: wrong.epoch }));
    expect(clean.suspended).toEqual(wrong.suspended);
    expect(clean.epoch).toBe(wrong.epoch);
    expect(clean.unfiled).toEqual(wrong.unfiled);
  });

  it("renews nothing when another comparison found wrong passes meanwhile", () => {
    const other = recordComparison(
      before,
      run("contradiction"),
      found({ missedEdits: ["direct"] }),
    );
    const after = recordComparison(other, run("clean", ["note"]), found());
    expect(after.cleanAt).toBe(before.cleanAt);
    expect(after.distrusted).toEqual(other.distrusted);
    expect(after.lastRun).toEqual(
      run("incomplete", ["another comparison found wrong passes while this one ran", "note"]),
    );
  });
});
