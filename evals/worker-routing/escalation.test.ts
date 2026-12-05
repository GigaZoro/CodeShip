import { describe, expect, it } from "vite-plus/test";
import type { RequestAttempt } from "./accounting.ts";
import { cases, fixtureFiles } from "./cases.ts";
import {
  acceptance,
  cleanSlateHandoff,
  nextAction,
  parseTierFlags,
  routingReport,
  scarceTokens,
  summarizeArmTasks,
  type AttemptRecord,
  type Tier,
} from "./escalation.ts";

const fail = (tier: Tier) => ({ tier, passed: false });

describe("nextAction", () => {
  it("starts ordinary work on standard and risk-floor work on deep", () => {
    expect(nextAction("ordinary", [])).toEqual({ done: false, tier: "standard", handoff: false });
    expect(nextAction("multi-file", [])).toEqual({ done: false, tier: "standard", handoff: false });
    expect(nextAction("risk-floor", [])).toEqual({ done: false, tier: "deep", handoff: false });
  });

  it("stops at the first pass", () => {
    expect(nextAction("ordinary", [{ tier: "standard", passed: true }])).toEqual({ done: true });
    expect(nextAction("ordinary", [fail("standard"), { tier: "standard", passed: true }])).toEqual({
      done: true,
    });
  });

  it("retries once on the same tier, then escalates exactly one tier with a handoff", () => {
    expect(nextAction("ordinary", [fail("standard")])).toEqual({
      done: false,
      tier: "standard",
      handoff: true,
    });
    expect(nextAction("ordinary", [fail("standard"), fail("standard")])).toEqual({
      done: false,
      tier: "deep",
      handoff: true,
    });
    expect(
      nextAction("ordinary", [fail("standard"), fail("standard"), fail("deep")]),
    ).toMatchObject({ tier: "deep" });
  });

  it("stops after two failures at the frontier", () => {
    const chain = [fail("deep"), fail("deep"), fail("frontier"), fail("frontier")];
    expect(nextAction("risk-floor", chain.slice(0, 3))).toMatchObject({ tier: "frontier" });
    expect(nextAction("risk-floor", chain)).toEqual({ done: true });
  });
});

describe("cleanSlateHandoff", () => {
  it("carries the spec, diff, failing output and blockers and nothing else", () => {
    const text = cleanSlateHandoff({
      brief: "Fix the thing.",
      diff: "diff --git a/index.mjs b/index.mjs",
      failure: "AssertionError: expected 1",
      blockers: null,
    });
    expect(text).toContain("Fix the thing.");
    expect(text).toContain("diff --git a/index.mjs");
    expect(text).toContain("AssertionError: expected 1");
    expect(text).toContain("Blockers: none reported");
    expect(text).not.toMatch(/transcript:/i);
  });

  it("bounds a long diff", () => {
    const text = cleanSlateHandoff({
      brief: "b",
      diff: "x".repeat(20_000),
      failure: "f",
      blockers: "b",
    });
    expect(text.length).toBeLessThan(10_000);
    expect(text).toContain("[diff truncated]");
  });
});

describe("parseTierFlags", () => {
  it("reads model and effort and requires the tiers the chain climbs", () => {
    expect(
      parseTierFlags(["standard=gpt-a:medium", "deep=gpt-b:high", "frontier=gpt-b:xhigh"]),
    ).toMatchObject({ deep: { model: "gpt-b", effort: "high" } });
    expect(() => parseTierFlags(["standard=gpt-a:medium"])).toThrow("--tier deep");
    expect(() => parseTierFlags(["huge=gpt-a:low"])).toThrow("--tier needs");
    expect(() => parseTierFlags(["standard=gpt-a"])).toThrow("--tier needs");
  });
});

const usage = (tokens: number, models?: string[], extra: object = {}): RequestAttempt => ({
  attemptId: `a-${tokens}-${models?.join("") ?? "none"}`,
  kind: "native",
  status: "completed",
  usage: {
    usageStatus: "complete",
    usageScope: "main_agent",
    inputTokens: tokens,
    outputTokens: 0,
    hasSubagents: false,
    ...(models === undefined ? {} : { models }),
    ...extra,
  },
});

describe("scarceTokens", () => {
  const scarce = new Set(["astra"]);
  const complete = { tokenCoverage: "complete" };

  it("counts only attempts on scarce models", () => {
    expect(
      scarceTokens(
        { resources: complete, attempts: [usage(100, ["astra"]), usage(40, ["sol"])] },
        scarce,
      ),
    ).toBe(100);
  });

  it("stays unknown when coverage or attribution is incomplete", () => {
    expect(
      scarceTokens({ resources: { tokenCoverage: "partial" }, attempts: [] }, scarce),
    ).toBeNull();
    expect(scarceTokens({ resources: complete, attempts: [usage(5)] }, scarce)).toBeNull();
    expect(
      scarceTokens(
        {
          resources: complete,
          attempts: [usage(5, ["astra"], { otherUsage: { inputTokens: 9, outputTokens: 1 } })],
        },
        scarce,
      ),
    ).toBeNull();
  });
});

const record = (
  caseId: string,
  category: AttemptRecord["category"],
  verified: boolean,
  scarceTokens: number | null,
  extra: Partial<AttemptRecord> = {},
): AttemptRecord => ({
  caseId,
  category,
  sample: 1,
  step: 1,
  tier: null,
  verified,
  scarceTokens,
  ...extra,
});

describe("acceptance", () => {
  const baseline = [
    record("o1", "ordinary", true, 1000),
    record("o2", "ordinary", true, 1000),
    record("r1", "risk-floor", true, 1000),
  ];
  const candidate = [
    record("o1", "ordinary", true, 300, { tier: "standard" }),
    record("o2", "ordinary", true, 500, { tier: "standard" }),
    record("r1", "risk-floor", true, 600, { tier: "deep" }),
  ];

  it("passes when scarce tokens per pass drop enough without regressions", () => {
    const report = routingReport(candidate, baseline);
    expect(report.acceptance.reductionPct).toBeCloseTo(1 - 1400 / 3 / 1000);
    expect(report.acceptance).toMatchObject({
      reductionOk: true,
      riskFloorNoRegression: true,
      escalationRateOk: true,
      passed: true,
    });
  });

  it("fails on a risk-floor regression, on too much escalation and on too little savings", () => {
    const lostFloor = candidate.map((row) =>
      row.caseId === "r1" ? { ...row, verified: false } : row,
    );
    expect(routingReport(lostFloor, baseline).acceptance).toMatchObject({
      riskFloorNoRegression: false,
      passed: false,
    });
    const escalated = candidate.flatMap((row) =>
      row.caseId === "o1" ? [row, { ...row, step: 2, tier: "deep" as const }] : [row],
    );
    expect(routingReport(escalated, baseline).acceptance.escalationRateOk).toBe(false);
    const costly = candidate.map((row) => ({ ...row, scarceTokens: 900 }));
    expect(routingReport(costly, baseline).acceptance).toMatchObject({
      reductionOk: false,
      passed: false,
    });
  });

  it("is not passed when any token count is unknown", () => {
    const unknown = candidate.map((row) =>
      row.caseId === "o2" ? { ...row, scarceTokens: null } : row,
    );
    expect(routingReport(unknown, baseline).acceptance).toMatchObject({
      reductionPct: null,
      reductionOk: false,
      passed: false,
    });
    const unknownBaseline = baseline.map((row) => ({ ...row, scarceTokens: null }));
    expect(routingReport(candidate, unknownBaseline).acceptance.passed).toBe(false);
  });

  it("charges every chain attempt to its task and judges risk-floor cases by sample majority", () => {
    const chain = [
      record("o1", "ordinary", false, 200, { step: 1, tier: "standard" }),
      record("o1", "ordinary", true, 300, { step: 2, tier: "deep" }),
    ];
    const summary = summarizeArmTasks(chain);
    expect(summary.overall).toMatchObject({
      tasks: 1,
      passed: 1,
      scarceTokens: 500,
      escalationRate: 1,
    });
    const samples = [1, 2, 3].map((sample) =>
      record("r1", "risk-floor", sample !== 1, 1, { sample }),
    );
    expect(summarizeArmTasks(samples).riskFloorCasesPassed).toBe(1);
    expect(
      acceptance(summarizeArmTasks(samples), summarizeArmTasks(samples)).riskFloorNoRegression,
    ).toBe(true);
  });
});

describe("fixture files", () => {
  it("covers 25 cases in the 15/5/5 mix with unique ids", () => {
    const count = (category: string) => cases.filter((entry) => entry.category === category).length;
    expect([count("ordinary"), count("multi-file"), count("risk-floor")]).toEqual([15, 5, 5]);
    expect(new Set(cases.map(({ id }) => id)).size).toBe(25);
  });

  it("writes extra files and lets a variant override one of them", () => {
    const entry = cases.find(({ id }) => id === "multi-file-config-timeout")!;
    expect(Object.keys(fixtureFiles(entry, "initial")).sort()).toEqual([
      "defaults.mjs",
      "index.mjs",
      "validate.mjs",
    ]);
    const wrong = fixtureFiles(entry, "wrong");
    expect(wrong["defaults.mjs"]).toContain("timeoutMs");
    expect(wrong["validate.mjs"]).toBe(entry.extraFiles!.initial["validate.mjs"]);
    expect(fixtureFiles(entry, "good")["validate.mjs"]).toContain("timeoutMs");
  });

  it("gives single-file cases only index.mjs", () => {
    const entry = cases.find(({ id }) => id === "slugify")!;
    expect(Object.keys(fixtureFiles(entry, "good"))).toEqual(["index.mjs"]);
  });
});
