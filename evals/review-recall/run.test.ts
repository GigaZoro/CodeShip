import { describe, expect, it } from "vite-plus/test";
import { taskPrompt } from "../../apps/server/src/mcp/delegatedTaskModes.ts";
import { cases } from "./cases.ts";
import { ClaudeUsageStop, readClaudeStream } from "./claude.ts";
import { caseProblems, checkCases } from "./controls.ts";
import { numberedDiff, parseDiff } from "./diff.ts";
import {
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
import { reviewPrompt } from "./prompt.ts";
import { reviewers, routes } from "./routes.ts";

const defect = { file: "src/a.ts", lines: [10, 12] as const, description: "off by one" };

const finding = (line: number, severity = "major", file = "src/a.ts"): Finding => ({
  file,
  line,
  severity,
  summary: "something",
});

describe("grader", () => {
  it("takes a finding in the defect's file within five lines of its range", () => {
    expect([4, 5, 17, 18].map((line) => hits(finding(line), defect))).toEqual([
      false,
      true,
      true,
      false,
    ]);
    expect(hits(finding(11, "major", "b/src/a.ts"), defect)).toBe(true);
    expect(hits(finding(11, "major", "a.ts"), defect)).toBe(true);
    expect(hits(finding(11, "major", "src/b.ts"), defect)).toBe(false);
    expect(hits(finding(0), defect)).toBe(false);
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
  row("planted", "one", 2, [finding(40)]),
  row("planted", "two", 1, []),
  row("planted", "two", 2, [finding(42)]),
  row("shipped", "one", 1, []),
  row("shipped", "one", 2, []),
  row("shipped", "two", 1, [finding(10, "nit")]),
  row("shipped", "two", 2, [finding(10, "nit")]),
  row("clean", "one", 1, [finding(3)]),
  row("clean", "one", 2, []),
  row("clean", "two", 1, [finding(3, "nit")]),
  row("clean", "two", 2, []),
];

const fixedRoutes = [
  { id: "single", reviewers: ["one"] },
  { id: "pair", reviewers: ["one", "two"] },
];

const score = (input: { rows?: ReadonlyArray<ReviewRow>; skipped?: Record<string, string> } = {}) =>
  summarize({
    cases: fixed,
    routes: fixedRoutes,
    rows: input.rows ?? rows,
    samples: 2,
    skipped: input.skipped ?? {},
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

  it("writes the table, misses and baseline changes", () => {
    const current = score();
    const baseline = score({
      rows: rows.map((entry) =>
        entry.caseId === "shipped" && entry.reviewer === "one"
          ? { ...entry, findings: [finding(11)] }
          : entry,
      ),
    });
    const text = report(current, compare(current, baseline));
    expect(text).toContain("Cases: 1 seeded, 1 escaped, 1 controls. Samples: 2.");
    expect(text).toContain("| single | 50% (1/2, 9%-91%) |");
    expect(text).toContain("- single: shipped");
    expect(text).toContain(
      "- single: recall 100% to 50% over 2 shared bugs; gained none; lost shipped",
    );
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
