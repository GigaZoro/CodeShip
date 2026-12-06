import { describe, expect, it } from "vite-plus/test";
import { taskPrompt } from "../../apps/server/src/mcp/delegatedTaskModes.ts";
import { cases } from "./cases.ts";
import { ClaudeUsageStop, readClaudeStream } from "./claude.ts";
import { caseProblems, checkCases } from "./controls.ts";
import { numberedDiff, parseDiff } from "./diff.ts";
import {
  baselineFrom,
  compare,
  hits,
  majority,
  parseFindings,
  report,
  summarize,
  unionSamples,
  wilson,
  type Finding,
  type ReviewCase,
  type ReviewRow,
} from "./grade.ts";
import { mergeLatest } from "./latest.ts";
import { reviewPrompt } from "./prompt.ts";
import { reviewers, routes } from "./routes.ts";

const defect = {
  file: "src/a.ts",
  lines: [10, 12] as const,
  description: "The loop bound is off by one and skips the last element of the list.",
};

const finding = (
  line: number,
  severity = "major",
  file = "src/a.ts",
  summary = "The loop bound is off by one, so the last element of the list is skipped.",
): Finding => ({ file, line, severity, summary });

/** A finding at the right place that does not name the defect. */
const unrelated = (line: number, severity = "major"): Finding =>
  finding(line, severity, "src/a.ts", "Rename this variable to something clearer.");

describe("grader", () => {
  it("takes a finding in the defect's file whose summary names the defect", () => {
    expect(hits(finding(11, "major", "b/src/a.ts"), defect)).toBe(true);
    expect(hits(finding(11, "major", "a.ts"), defect)).toBe(true);
    expect(hits(finding(11, "major", "src/b.ts"), defect)).toBe(false);
    expect(hits(finding(0), defect)).toBe(true);
  });

  it("does not credit a finding for standing next to the defect", () => {
    expect([10, 11, 12, 8, 17].map((line) => hits(unrelated(line), defect))).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it("asks for more agreement from a finding away from the defect's lines", () => {
    const weak = (line: number) =>
      finding(line, "major", "src/a.ts", "The loop bound looks suspicious.");
    expect([11, 40, 0].map((line) => hits(weak(line), defect))).toEqual([true, false, false]);
  });

  describe("recorded escapes", () => {
    const rail = cases.find(({ id }) => id === "escaped-rail-tab-drops-search")!;
    const railDefect = rail.kind === "control" ? undefined! : rail.defect;

    it("does not credit a rename suggestion inside the line window", () => {
      expect(
        hits(
          {
            file: railDefect.file,
            line: 85,
            severity: "minor",
            summary: "Rename this variable.",
          },
          railDefect,
        ),
      ).toBe(false);
    });

    it("credits the right diagnosis outside the line window", () => {
      expect(
        hits(
          {
            file: railDefect.file,
            line: 30,
            severity: "major",
            summary:
              "Clicking the tab of the current page navigates again and drops the search parameters.",
          },
          railDefect,
        ),
      ).toBe(true);
    });
  });

  it("reads findings from prose and fences, and tells no list from an empty one", () => {
    const reply = [
      "The guard `if (x) { return }` looks wrong.",
      "```json",
      '{"findings":[{"file":"src/a.ts","line":"11-14","severity":"Major","summary":"bad {"}]}',
      "```",
    ].join("\n");
    expect(parseFindings(reply)).toEqual([
      { file: "src/a.ts", line: 11, severity: "major", summary: "bad {" },
    ]);
    expect(parseFindings('{"findings":[]}')).toEqual([]);
    expect(parseFindings("```json\n[]\n```")).toEqual([]);
    expect(parseFindings("I found nothing; the list [] stays empty.")).toBeNull();
    expect(parseFindings("Looks good to me.")).toBeNull();
  });

  it("reads a malformed findings list as unparsed, not as a clean review", () => {
    expect(parseFindings('{"findings":["bug detected"]}')).toBeNull();
    expect(parseFindings('{"findings":[{"file":"src/a.ts"}]}')).toBeNull();
    expect(parseFindings('{"findings":[{"summary":"bad"}]}')).toBeNull();
    expect(parseFindings('{"findings":[null]}')).toBeNull();
    expect(
      parseFindings('{"findings":[{"file":"src/a.ts","line":3,"summary":"ok"},"bug detected"]}'),
    ).toBeNull();
    expect(parseFindings('{"findings":[{"file":"src/a.ts","summary":"ok"}]}')).toHaveLength(1);
  });

  it("computes 95% Wilson intervals", () => {
    const rounded = (successes: number, trials: number) =>
      wilson(successes, trials)?.map((value) => Number(value.toFixed(4)));
    expect(rounded(8, 10)).toEqual([0.4902, 0.9433]);
    expect(rounded(0, 10)).toEqual([0, 0.2775]);
    expect(rounded(10, 10)).toEqual([0.7225, 1]);
    expect(wilson(0, 0)).toBeNull();
  });

  it("counts a case when half or more of its samples hit", () => {
    expect(majority([true, false])).toBe(true);
    expect(majority([true, false, false])).toBe(false);
    expect(majority([])).toBe(false);
  });
});

const fixed: ReadonlyArray<ReviewCase> = [
  { id: "planted", source: "test", kind: "seeded", defect },
  { id: "shipped", source: "test", kind: "escaped", defect },
  { id: "clean", source: "test", kind: "control" },
];

const row = (
  caseId: string,
  reviewer: string,
  sample: number,
  findings: ReadonlyArray<Finding>,
): ReviewRow => ({
  caseId,
  reviewer,
  sample,
  status: "ok",
  findings,
  tokens: reviewer === "one" ? 100 : 10,
});

const rows: ReadonlyArray<ReviewRow> = [
  row("planted", "one", 1, [finding(15)]),
  row("planted", "one", 2, [unrelated(40)]),
  row("planted", "two", 1, []),
  row("planted", "two", 2, [unrelated(42)]),
  row("shipped", "one", 1, []),
  row("shipped", "one", 2, []),
  row("shipped", "two", 1, [finding(10, "nit")]),
  row("shipped", "two", 2, [finding(10, "nit")]),
  row("clean", "one", 1, [unrelated(3)]),
  row("clean", "one", 2, []),
  row("clean", "two", 1, [unrelated(3, "nit")]),
  row("clean", "two", 2, []),
];

const fixedRoutes = [
  { id: "single", reviewers: ["one"] },
  { id: "pair", reviewers: ["one", "two"] },
];

const inputs = { planted: "p1", shipped: "s1", clean: "c1" };

const score = (
  input: {
    rows?: ReadonlyArray<ReviewRow>;
    skipped?: Record<string, string>;
    caseInputs?: Record<string, string>;
  } = {},
) =>
  summarize({
    cases: fixed,
    routes: fixedRoutes,
    rows: input.rows ?? rows,
    samples: 2,
    skipped: input.skipped ?? {},
    caseInputs: input.caseInputs ?? inputs,
  });

describe("summary", () => {
  it("scores recall, noise and tokens per route, unioning a route's reviewers", () => {
    const [single, pair] = score().routes;
    expect(single).toMatchObject({
      status: "run",
      complete: true,
      recall: { found: 1, total: 2, rate: 0.5 },
      seeded: { found: 1, total: 1 },
      escaped: { found: 0, total: 1 },
      misses: ["shipped"],
      noise: { onControls: 0.5, onBugCases: 0.25 },
      controlsBlocked: ["clean"],
      tokensPerCase: 100,
    });
    expect(pair).toMatchObject({
      recall: { found: 2, total: 2, rate: 1 },
      misses: [],
      foundOnlyAsNit: ["shipped"],
      // The two reviewers' wrong findings two lines apart are one.
      noise: { onControls: 0.5, onBugCases: 0.25 },
      tokensPerCase: 110,
    });
  });

  it("reports the bugs both reviewers of a pair miss against independent misses", () => {
    expect(score().overlap).toEqual([
      {
        route: "pair",
        reviewers: ["one", "two"],
        bugCases: 2,
        bothMissed: [],
        onlyFirstMissed: ["shipped"],
        onlySecondMissed: ["planted"],
        expectedBothMissedIfIndependent: 0.5,
      },
    ]);
  });

  it("unions only samples every reviewer answered", () => {
    const partial = rows.map((entry) =>
      entry.caseId === "planted" && entry.reviewer === "two" && entry.sample === 1
        ? { ...entry, status: "error" as const, tokens: null }
        : entry,
    );
    expect(unionSamples(partial, ["one", "two"], "planted").map(([a]) => a!.sample)).toEqual([2]);
    const summary = score({ rows: partial });
    expect(summary.routes[1]).toMatchObject({ complete: false, misses: ["planted"] });
    expect(summary.attempts).toEqual({ ok: 11, unparsed: 0, error: 1 });
  });

  it("marks a route with a skipped reviewer as not run", () => {
    const summary = score({ skipped: { two: "no login" } });
    expect(summary.routes[1]).toEqual({
      id: "pair",
      reviewers: ["one", "two"],
      status: "not-run",
      reason: "no login",
    });
    expect(summary.overlap).toEqual([]);
    expect(report(summary)).toContain("| pair | not run: no login |");
  });

  it("reports recall on blocking findings apart from hits that are only nits", () => {
    const [single, pair] = score().routes;
    expect(single).toMatchObject({
      recallBlocking: { found: 1, total: 2 },
      seededBlocking: { found: 1, total: 1 },
      escapedBlocking: { found: 0, total: 1 },
      foundOnlyAsNit: [],
    });
    expect(pair).toMatchObject({
      recall: { found: 2, total: 2 },
      recallBlocking: { found: 1, total: 2 },
      foundOnlyAsNit: ["shipped"],
    });
    expect(report(score())).toContain("Blocking recall");
  });

  it("does not count a finding next to the defect that names something else", () => {
    const [single] = score({
      rows: rows.map((entry) =>
        entry.caseId === "planted" && entry.reviewer === "one"
          ? { ...entry, findings: [unrelated(11)] }
          : entry,
      ),
    }).routes;
    expect(single).toMatchObject({ misses: expect.arrayContaining(["planted", "shipped"]) });
  });

  it("records each scored case with the hash of its inputs", () => {
    const summary = score();
    expect(summary.caseInputs).toEqual(inputs);
    expect(summary.routes[0]).toMatchObject({
      cases: { planted: { found: true }, shipped: { found: false }, clean: { blocked: true } },
    });
  });

  it("writes the table, misses and baseline changes", () => {
    const current = score();
    const baseline = score({
      rows: rows.map((entry) =>
        entry.caseId === "shipped" && entry.reviewer === "one"
          ? { ...entry, findings: [finding(11)] }
          : entry,
      ),
    });
    const text = report(current, compare(current, baselineFrom(baseline)));
    expect(text).toContain("Cases: 1 seeded, 1 escaped, 1 controls. Samples: 2.");
    expect(text).toContain("| single | 50% (1/2, 9%-91%) |");
    expect(text).toContain("- single: shipped");
    expect(text).toContain(
      "- single: recall 100% to 50% over 2 shared bugs; gained none; lost shipped",
    );
  });

  it("compares only cases whose inputs are unchanged, and says how many it left out", () => {
    const current = score();
    const baseline = score({
      rows: rows.map((entry) =>
        entry.caseId === "shipped" && entry.reviewer === "one"
          ? { ...entry, findings: [finding(11)] }
          : entry,
      ),
      caseInputs: { ...inputs, shipped: "s0" },
    });
    const comparison = compare(current, baselineFrom(baseline));
    expect(comparison[0]).toMatchObject({
      route: "single",
      sharedBugCases: 1,
      excludedChanged: ["shipped"],
      recallBefore: 1,
      recallNow: 1,
      gained: [],
      lost: [],
    });
    expect(report(current, comparison)).toContain("1 case left out: its inputs changed (shipped)");
  });

  it("leaves out every case when the baseline recorded no input hashes", () => {
    const current = score();
    const baseline = { ...score(), caseInputs: undefined };
    expect(compare(current, baselineFrom(baseline as never))[0]).toMatchObject({
      sharedBugCases: 0,
      excludedChanged: ["planted", "shipped", "clean"],
    });
  });
});

describe("cases and inputs", () => {
  it("holds enough cases whose diffs parse and show every defect line", () => {
    checkCases(cases);
    const count = (kind: ReviewCase["kind"]) => cases.filter((entry) => entry.kind === kind).length;
    expect(count("seeded")).toBeGreaterThanOrEqual(25);
    expect(count("escaped")).toBeGreaterThanOrEqual(15);
    expect(count("control")).toBeGreaterThanOrEqual(10);
    expect(new Set(cases.map(({ id }) => id)).size).toBe(cases.length);
  });

  it("names what is wrong with a case", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1,2 @@",
      " const a = 1;",
      '+const home = "/home/someone";',
      "",
    ].join("\n");
    const entry = { ...fixed[0]!, defect: { ...defect, lines: [2, 3] as const } } as ReviewCase;
    expect(caseProblems(entry, diff)).toEqual([
      "holds a home folder or email address: /home/someone",
      "shows no line 3 of src/a.ts after the change",
    ]);
    expect(() => parseDiff(diff.replace("+1,2", "+1,3"))).toThrow("the hunk ends early");
  });

  it("sends the numbered diff in the brief the product gives a delegated reviewer", () => {
    const diff = parseDiff(
      "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n",
    );
    const prompt = reviewPrompt(diff);
    expect(prompt.startsWith(taskPrompt({ role: "review", task: "" }))).toBe(true);
    expect(prompt).toContain(numberedDiff(diff));
  });

  it("offers at least three routes over reviewers that exist", () => {
    expect(routes.length).toBeGreaterThanOrEqual(3);
    const known = reviewers.map(({ id }) => id);
    expect(routes.flatMap((route) => route.reviewers).filter((id) => !known.includes(id))).toEqual(
      [],
    );
  });
});

describe("Claude replies", () => {
  const stream = (...messages: ReadonlyArray<object>) =>
    messages.map((message) => JSON.stringify(message)).join("\n");
  const answer = {
    type: "result",
    result: '{"findings":[]}',
    usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 3 },
  };

  it("reads the reply and its tokens", () => {
    expect(readClaudeStream(stream(answer), "claude-opus-5-5")).toEqual({
      reply: '{"findings":[]}',
      tokens: 15,
    });
  });

  it("stops on paid extra usage, an empty allowance, another model and a failed turn", () => {
    const limit = (info: object) =>
      stream({ type: "rate_limit_event", rate_limit_info: info }, answer);
    expect(() => readClaudeStream(limit({ isUsingOverage: true }), "claude-opus-5-5")).toThrow(
      ClaudeUsageStop,
    );
    expect(() => readClaudeStream(limit({ status: "rejected" }), "claude-opus-5-5")).toThrow(
      ClaudeUsageStop,
    );
    expect(() =>
      readClaudeStream(
        stream({ type: "assistant", message: { model: "claude-haiku-5-5" } }, answer),
        "claude-opus-5-5",
      ),
    ).toThrow("not claude-opus-5-5");
    expect(() =>
      readClaudeStream(
        stream({ type: "result", is_error: true, result: "Overloaded" }),
        "claude-opus-5-5",
      ),
    ).toThrow("Overloaded");
  });
});

describe("latest results per route", () => {
  const full = (routeRows = rows) => ({
    ...score({ rows: routeRows }),
    generatedAt: "2026-12-07T00:00:00Z",
    repoHead: "abc",
  });
  const later = (route: string) => ({
    ...score(),
    routes: score().routes.filter(({ id }) => id === route),
    generatedAt: "2026-12-14T00:00:00Z",
    repoHead: "def",
  });

  it("keeps the last qualifying result of each route with its timestamp", () => {
    const first = mergeLatest(undefined, full());
    expect(Object.keys(first.routes).toSorted()).toEqual(["pair", "single"]);
    const next = mergeLatest(first, later("single"));
    expect(next.routes.single).toMatchObject({
      recordedAt: "2026-12-14T00:00:00Z",
      repoHead: "def",
    });
    expect(next.routes.pair).toMatchObject({ recordedAt: "2026-12-07T00:00:00Z", repoHead: "abc" });
  });

  it("does not replace a route with a run that skipped it, left it unscored or halted it", () => {
    const first = mergeLatest(undefined, full());
    const skipped = {
      ...score({ skipped: { two: "no login" } }),
      generatedAt: "2026-12-14T00:00:00Z",
      repoHead: "def",
    };
    expect(mergeLatest(first, skipped).routes.pair).toEqual(first.routes.pair);
    const unscored = {
      ...score({ rows: rows.filter(({ caseId }) => caseId === "clean") }),
      generatedAt: "2026-12-14T00:00:00Z",
      repoHead: "def",
    };
    const merged = mergeLatest(first, unscored, { maxUnscored: 1 });
    expect(merged.routes.single).toEqual(first.routes.single);
  });

  it("serves a route's record as a baseline", () => {
    const latest = mergeLatest(undefined, full());
    const current = score();
    expect(compare(current, baselineFrom(latest)).map(({ route }) => route)).toEqual([
      "single",
      "pair",
    ]);
    expect(baselineFrom(latest).single?.recordedAt).toBe("2026-12-07T00:00:00Z");
  });
});
