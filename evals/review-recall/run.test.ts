import { describe, expect, it } from "vite-plus/test";
import { taskPrompt } from "../../apps/server/src/mcp/delegatedTaskModes.ts";
import { cases } from "./cases.ts";
import { ClaudeUsageStop, readClaudeStream } from "./claude.ts";
import { caseProblems, checkCases } from "./controls.ts";
import { numberedDiff, parseDiff } from "./diff.ts";
import {
  baselineFrom,
  compare,
  judgeFindings,
  majority,
  parseFindings,
  report,
  shortlisted,
  summarize,
  unionSamples,
  wilson,
  type Finding,
  type Judge,
  type ReviewCase,
  type ReviewRow,
} from "./grade.ts";
import { mergeLatest, readLatest } from "./latest.ts";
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

/** Answers per recorded failure: what a judge shown the defect would say of each summary. */
const judgeByRecordedFailure =
  (answers: Readonly<Record<string, boolean>>, asked: string[] = []): Judge =>
  async ({ finding }) => {
    asked.push(finding.summary);
    const hit = answers[finding.summary];
    if (hit === undefined) throw new Error(`the test judge has no answer for: ${finding.summary}`);
    return { hit, reason: "test judge" };
  };

const LOOP_BOUND = "The loop bound is off by one, so the last element of the list is skipped.";
const RENAME = "Rename this variable to something clearer.";
const loopJudge = (asked: string[] = []) =>
  judgeByRecordedFailure({ [LOOP_BOUND]: true, [RENAME]: false }, asked);

describe("grader", () => {
  it("shortlists findings by the defect's file alone, whatever line they name", async () => {
    expect(shortlisted(finding(11, "major", "b/src/a.ts"), defect)).toBe(true);
    expect(shortlisted(finding(11, "major", "a.ts"), defect)).toBe(true);
    expect(shortlisted(finding(0), defect)).toBe(true);
    expect(shortlisted(finding(400), defect)).toBe(true);
    expect(shortlisted(finding(11, "major", "src/b.ts"), defect)).toBe(false);
    expect(shortlisted(finding(11, "major", ""), defect)).toBe(false);
  });

  describe("judge", () => {
    const rail = cases.find(({ id }) => id === "escaped-rail-tab-drops-search")!;
    const railDefect = rail.kind === "control" ? undefined! : rail.defect;
    const railFinding = (summary: string, line = 85): Finding => ({
      file: railDefect.file,
      line,
      severity: "major",
      summary,
    });
    const CONTRAST = "The current tab has insufficient contrast";
    const WIPES = "Reselecting the active view wipes the query string";
    const answers = { [CONTRAST]: false, [WIPES]: true, [RENAME]: false };

    const graded = async (summary: string, line: number, asked: string[] = []) => {
      const row: ReviewRow = {
        caseId: rail.id,
        reviewer: "one",
        sample: 1,
        status: "ok",
        findings: [railFinding(summary, line)],
        tokens: 1,
      };
      const verdicts = await judgeFindings({
        cases: [rail],
        rows: [row],
        caseInputs: { [rail.id]: "r1" },
        judge: judgeByRecordedFailure(answers, asked),
      });
      return summarize({
        cases: [rail],
        routes: [{ id: "single", reviewers: ["one"] }],
        rows: [row],
        samples: 1,
        skipped: {},
        caseInputs: { [rail.id]: "r1" },
        verdicts,
        judge: "test",
      }).routes[0]!;
    };

    it("does not credit a finding that only shares words with the recorded failure", async () => {
      expect(await graded(CONTRAST, 85)).toMatchObject({ found: [], misses: [rail.id] });
    });

    it("credits the same failure in other words, at the lines or away from them", async () => {
      expect(await graded(WIPES, 85)).toMatchObject({ found: [rail.id], misses: [] });
      expect(await graded(WIPES, 30)).toMatchObject({ found: [rail.id] });
      expect(await graded(WIPES, 0)).toMatchObject({ found: [rail.id] });
    });

    it("does not credit a rename suggestion at the defect's line", async () => {
      expect(await graded(RENAME, 85)).toMatchObject({ found: [], misses: [rail.id] });
    });

    it("sends the judge the recorded failure and the finding's own words", async () => {
      const questions: Array<{ description: string; summary: string; line: number }> = [];
      await judgeFindings({
        cases: [rail],
        rows: [
          {
            caseId: rail.id,
            reviewer: "one",
            sample: 1,
            status: "ok",
            findings: [railFinding(WIPES, 31)],
            tokens: null,
          },
        ],
        caseInputs: { [rail.id]: "r1" },
        judge: async ({ defect: recorded, finding: raised }) => {
          questions.push({
            description: recorded.description,
            summary: raised.summary,
            line: raised.line,
          });
          return { hit: true, reason: "x" };
        },
      });
      expect(questions).toEqual([
        { description: railDefect.description, summary: WIPES, line: 31 },
      ]);
    });
  });

  it("never sends a finding from another file to the judge", async () => {
    const asked: string[] = [];
    const elsewhere = row("planted", "one", 1, [
      finding(11, "major", "src/other.ts", LOOP_BOUND),
      finding(11, "major", "src/a.ts", RENAME),
    ]);
    const verdicts = await judgeFindings({
      cases: fixed,
      rows: [elsewhere],
      caseInputs: inputs,
      judge: loopJudge(asked),
    });
    expect(asked).toEqual([RENAME]);
    const [single] = summarize({
      cases: fixed,
      routes: [{ id: "single", reviewers: ["one"] }],
      rows: [elsewhere],
      samples: 1,
      skipped: {},
      caseInputs: inputs,
      verdicts,
      judge: "test",
    }).routes;
    expect(single).toMatchObject({ found: [], misses: ["planted"] });
  });

  it("asks once about a finding raised twice, and never about a control's or a failed reply's", async () => {
    const asked: string[] = [];
    await judgeFindings({
      cases: fixed,
      rows: [
        row("planted", "one", 1, [finding(11)]),
        row("planted", "two", 1, [finding(11)]),
        row("clean", "one", 1, [finding(3, "major", "src/a.ts", RENAME)]),
        { ...row("shipped", "one", 1, [finding(11)]), status: "unparsed" },
      ],
      caseInputs: inputs,
      judge: loopJudge(asked),
    });
    expect(asked).toEqual([LOOP_BOUND]);
  });

  it("fails the grading when the judge fails, rather than guessing a verdict", async () => {
    await expect(
      judgeFindings({
        cases: fixed,
        rows: [row("planted", "one", 1, [finding(11)])],
        caseInputs: inputs,
        judge: async () => {
          throw new Error("judge unavailable");
        },
      }),
    ).rejects.toThrow("judge unavailable");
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
    expect(
      parseFindings('{"findings":[{"file":"src/a.ts","severity":"minor","summary":"ok"}]}'),
    ).toHaveLength(1);
  });

  it.each([
    ["blank file and summary", '{"findings":[{"file":"","summary":""}]}'],
    ["blank file", '{"findings":[{"file":" ","severity":"major","summary":"bad"}]}'],
    ["blank summary", '{"findings":[{"file":"src/a.ts","severity":"major","summary":"  "}]}'],
    ["no severity", '{"findings":[{"file":"src/a.ts","summary":"bad"}]}'],
    [
      "a severity outside the set",
      '{"findings":[{"file":"src/a.ts","severity":"high","summary":"bad"}]}',
    ],
    ["a non-text severity", '{"findings":[{"file":"src/a.ts","severity":3,"summary":"bad"}]}'],
    [
      "one invalid member among valid ones",
      '{"findings":[{"file":"src/a.ts","severity":"major","summary":"bad"},{"file":"","summary":""}]}',
    ],
  ])("reads %s as unparsed", (_name, reply) => {
    expect(parseFindings(reply)).toBeNull();
  });

  it("accepts each severity the prompt names, in any case", () => {
    for (const severity of ["critical", "Major", " MINOR ", "nit"]) {
      expect(
        parseFindings(
          `{"findings":[{"file":"src/a.ts","severity":"${severity}","summary":"bad"}]}`,
        ),
      ).toEqual([
        { file: "src/a.ts", line: 0, severity: severity.trim().toLowerCase(), summary: "bad" },
      ]);
    }
  });

  it("computes 95% Wilson intervals", () => {
    const rounded = (successes: number, trials: number) =>
      wilson(successes, trials)?.map((value) => Number(value.toFixed(4)));
    expect(rounded(8, 10)).toEqual([0.4902, 0.9433]);
    expect(rounded(0, 10)).toEqual([0, 0.2775]);
    expect(rounded(10, 10)).toEqual([0.7225, 1]);
    expect(wilson(0, 0)).toBeNull();
  });

  it("counts a case when half or more of its samples hit", async () => {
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

/** The whole summary of the fixed cases, graded by a judge that knows the recorded failure. */
const score = async (
  input: {
    rows?: ReadonlyArray<ReviewRow>;
    skipped?: Record<string, string>;
    caseInputs?: Record<string, string>;
    samples?: number;
  } = {},
) => {
  const graded = input.rows ?? rows;
  const caseInputs = input.caseInputs ?? inputs;
  return summarize({
    cases: fixed,
    routes: fixedRoutes,
    rows: graded,
    samples: input.samples ?? 2,
    skipped: input.skipped ?? {},
    caseInputs,
    verdicts: await judgeFindings({ cases: fixed, rows: graded, caseInputs, judge: loopJudge() }),
    judge: "test",
  });
};

describe("summary", () => {
  it("scores recall, noise and tokens per route, unioning a route's reviewers", async () => {
    const [single, pair] = (await score()).routes;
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

  it("reports the bugs both reviewers of a pair miss against independent misses", async () => {
    expect((await score()).overlap).toEqual([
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

  it("unions only samples every reviewer answered", async () => {
    const partial = rows.map((entry) =>
      entry.caseId === "planted" && entry.reviewer === "two" && entry.sample === 1
        ? { ...entry, status: "error" as const, tokens: null }
        : entry,
    );
    expect(unionSamples(partial, ["one", "two"], "planted").map(([a]) => a!.sample)).toEqual([2]);
    const summary = await score({ rows: partial });
    expect(summary.routes[1]).toMatchObject({ complete: false, misses: ["planted"] });
    expect(summary.attempts).toEqual({ ok: 11, unparsed: 0, error: 1 });
  });

  it("marks a route with a skipped reviewer as not run", async () => {
    const summary = await score({ skipped: { two: "no login" } });
    expect(summary.routes[1]).toEqual({
      id: "pair",
      reviewers: ["one", "two"],
      status: "not-run",
      reason: "no login",
    });
    expect(summary.overlap).toEqual([]);
    expect(report(summary)).toContain("| pair | not run: no login |");
  });

  it("reports recall on blocking findings apart from hits that are only nits", async () => {
    const [single, pair] = (await score()).routes;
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
    expect(report(await score())).toContain("Blocking recall");
  });

  it("does not count a finding next to the defect that names something else", async () => {
    const [single] = (
      await score({
        rows: rows.map((entry) =>
          entry.caseId === "planted" && entry.reviewer === "one"
            ? { ...entry, findings: [unrelated(11)] }
            : entry,
        ),
      })
    ).routes;
    expect(single).toMatchObject({ misses: expect.arrayContaining(["planted", "shipped"]) });
  });

  it("records each scored case with the hash of its inputs", async () => {
    const summary = await score();
    expect(summary.caseInputs).toEqual(inputs);
    expect(summary.routes[0]).toMatchObject({
      cases: { planted: { found: true }, shipped: { found: false }, clean: { blocked: true } },
    });
  });

  it("writes the table, misses and baseline changes", async () => {
    const current = await score();
    const baseline = await score({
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

  it("compares only cases whose inputs are unchanged, and says how many it left out", async () => {
    const current = await score();
    const baseline = await score({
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

  it("leaves out every case when the baseline recorded no input hashes", async () => {
    const current = await score();
    const baseline = { ...(await score()), caseInputs: undefined };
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

  it("stops on paid extra usage, an empty allowance, another model and a failed turn", async () => {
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
  const stamped = (summary: Awaited<ReturnType<typeof score>>, at: string, head: string) => ({
    ...summary,
    generatedAt: at,
    repoHead: head,
  });
  const full = async (routeRows = rows) =>
    stamped(await score({ rows: routeRows }), "2026-12-07T00:00:00Z", "abc");
  const later = async (route: string) => {
    const summary = await score();
    return stamped(
      { ...summary, routes: summary.routes.filter(({ id }) => id === route) },
      "2026-12-14T00:00:00Z",
      "def",
    );
  };

  it("keeps the last qualifying result of each route with its timestamp", async () => {
    const first = mergeLatest(undefined, await full());
    expect(Object.keys(first.routes).toSorted()).toEqual(["pair", "single"]);
    const next = mergeLatest(first, await later("single"));
    expect(next.routes.single).toMatchObject({
      recordedAt: "2026-12-14T00:00:00Z",
      repoHead: "def",
    });
    expect(next.routes.pair).toMatchObject({ recordedAt: "2026-12-07T00:00:00Z", repoHead: "abc" });
  });

  it("does not replace a route with a run that skipped it, left it unscored or halted it", async () => {
    const first = mergeLatest(undefined, await full());
    const skipped = stamped(
      await score({ skipped: { two: "no login" } }),
      "2026-12-14T00:00:00Z",
      "def",
    );
    expect(mergeLatest(first, skipped).routes.pair).toEqual(first.routes.pair);
    const unscored = stamped(
      await score({ rows: rows.filter(({ caseId }) => caseId === "clean") }),
      "2026-12-14T00:00:00Z",
      "def",
    );
    const merged = mergeLatest(first, unscored, { maxUnscored: 1 });
    expect(merged.routes.single).toEqual(first.routes.single);
  });

  describe("cases with fewer valid samples than requested", () => {
    const withoutSecondSample = (...ids: string[]) =>
      rows.filter(({ caseId, sample }) => !(ids.includes(caseId) && sample === 2));
    const run = async (ids: string[]) =>
      stamped(await score({ rows: withoutSecondSample(...ids) }), "2026-12-14T00:00:00Z", "def");

    it("lists them apart from the cases nothing scored", async () => {
      const [single] = (await run(["planted"])).routes;
      expect(single).toMatchObject({
        complete: false,
        unscored: [],
        undersampled: ["planted"],
        cases: { planted: { samples: 1 }, shipped: { samples: 2 } },
      });
    });

    it("counts them toward the unscored threshold", async () => {
      const summary = await run(["planted", "shipped"]);
      expect(mergeLatest(undefined, summary, { maxUnscored: 1 }).routes).toEqual({});
      expect(Object.keys(mergeLatest(undefined, summary, { maxUnscored: 2 }).routes)).toEqual([
        "single",
        "pair",
      ]);
    });

    it("counts them together with the unscored cases", async () => {
      const summary = stamped(
        await score({
          rows: withoutSecondSample("planted").filter(({ caseId }) => caseId !== "clean"),
        }),
        "2026-12-14T00:00:00Z",
        "def",
      );
      expect(mergeLatest(undefined, summary, { maxUnscored: 1 }).routes).toEqual({});
      expect(Object.keys(mergeLatest(undefined, summary, { maxUnscored: 2 }).routes)).toHaveLength(
        2,
      );
    });

    it("records the samples every case was scored over, not the number requested", async () => {
      const latest = mergeLatest(undefined, await run(["planted"]));
      expect(latest.routes.single).toMatchObject({ samples: 1, samplesRequested: 2 });
      expect(mergeLatest(undefined, await full()).routes.single).toMatchObject({
        samples: 2,
        samplesRequested: 2,
      });
    });
  });

  it("serves a route's record as a baseline", async () => {
    const latest = mergeLatest(undefined, await full());
    const current = await score();
    expect(compare(current, baselineFrom(latest)).map(({ route }) => route)).toEqual([
      "single",
      "pair",
    ]);
    expect(baselineFrom(latest).single?.recordedAt).toBe("2026-12-07T00:00:00Z");
  });
});

describe("reading the record the publisher keeps", () => {
  it("reads what the publisher wrote", async () => {
    const latest = mergeLatest(undefined, {
      ...(await score()),
      generatedAt: "2026-12-07T00:00:00Z",
      repoHead: "abc",
    });
    expect(readLatest(JSON.stringify(latest), "latest.json")).toEqual(latest);
  });

  it.each([
    ["a per-run summary", JSON.stringify({ routes: [], samples: 1 })],
    ["a version 0 file", JSON.stringify({ version: 0, routes: {} })],
    ["routes held as a list", JSON.stringify({ version: 1, routes: [] })],
    ["no routes", JSON.stringify({ version: 1 })],
    ["a list", "[]"],
    ["text that is not JSON", "not json"],
  ])("refuses %s and names the expected format", (_name, text) => {
    expect(() => readLatest(text, "/state/latest.json")).toThrow(
      /\/state\/latest\.json.*\{"version":1,"routes":\{"<route id>"/s,
    );
  });
});
