import { describe, expect, it } from "vite-plus/test";
import { fundingProblem, openClaudeReviewer, type ClaudeRuntime } from "./claude.ts";

const personal = JSON.stringify({
  loggedIn: true,
  apiProvider: "firstParty",
  authMethod: "claude.ai",
  storedClaudeAiLogin: true,
  subscriptionType: "max",
});
const account = { apiProvider: "firstParty", subscriptionType: "max", apiKeySource: "none" };
const usage = (rateLimits: object | null, available = true) => ({
  rate_limits_available: available,
  rate_limits: rateLimits,
});
const safe = usage({ extra_usage: { is_enabled: false } });
const result = JSON.stringify({ type: "result", result: '{"findings":[]}' });

function runtime(facts: () => Promise<{ account: unknown; usage: unknown }>) {
  const calls: string[][] = [];
  const claude: ClaudeRuntime = {
    run: async (args) => {
      calls.push([...args]);
      return args[0] === "auth"
        ? { stdout: personal, error: undefined }
        : { stdout: result, error: undefined };
    },
    readFunding: facts,
  };
  return { claude, reviews: () => calls.filter((args) => args[0] === "-p").length, calls };
}

const input = {
  model: "claude-opus-5-5",
  effort: "high",
  prompt: "diff",
  timeoutSeconds: 5,
};

describe("Claude funding gate", () => {
  it("accepts a plan whose extra usage is off", () => {
    expect(fundingProblem({ account, usage: safe })).toBeUndefined();
  });

  it.each([
    ["extra usage on", { account, usage: usage({ extra_usage: { is_enabled: true } }) }],
    [
      "spend budget on",
      { account, usage: usage({ extra_usage: { is_enabled: false }, spend: { enabled: true } }) },
    ],
    ["no extra-usage report", { account, usage: usage({}) }],
    ["no rate limits", { account, usage: usage(null, false) }],
    ["an API key", { account: { ...account, apiKeySource: "ANTHROPIC_API_KEY" }, usage: safe }],
    ["a third-party provider", { account: { ...account, apiProvider: "bedrock" }, usage: safe }],
    ["a team plan", { account: { ...account, subscriptionType: "team" }, usage: safe }],
    ["nothing readable", { account: undefined, usage: undefined }],
  ])("refuses %s", (_name, facts) => {
    expect(fundingProblem(facts)).toMatch(/paid|extra usage|personal|funding/i);
  });

  it("starts zero review processes when extra usage is on", async () => {
    const { claude, reviews, calls } = runtime(async () => ({
      account,
      usage: usage({ extra_usage: { is_enabled: true } }),
    }));
    const opened = await openClaudeReviewer("/cfg", "/work", claude);
    expect(opened).toMatchObject({ problem: expect.stringContaining("extra usage") });
    expect(reviews()).toBe(0);
    expect(calls.every((args) => args[0] === "auth")).toBe(true);
  });

  it("starts zero review processes when the probe fails", async () => {
    const { claude, reviews } = runtime(async () => {
      throw new Error("usage endpoint down");
    });
    const opened = await openClaudeReviewer("/cfg", "/work", claude);
    expect(opened).toMatchObject({ problem: expect.stringContaining("usage endpoint down") });
    expect(reviews()).toBe(0);
  });

  it("does not probe funding for a login that is not personal", async () => {
    let probed = 0;
    const { claude, reviews } = runtime(async () => {
      probed += 1;
      return { account, usage: safe };
    });
    const opened = await openClaudeReviewer("/cfg", "/work", {
      ...claude,
      run: async () => ({ stdout: "{}", error: undefined }),
    });
    expect(opened).toHaveProperty("problem");
    expect([probed, reviews()]).toEqual([0, 0]);
  });

  it("reviews only after the gate passed", async () => {
    const { claude, reviews } = runtime(async () => ({ account, usage: safe }));
    const opened = await openClaudeReviewer("/cfg", "/work", claude);
    if ("problem" in opened) throw new Error(opened.problem);
    expect(reviews()).toBe(0);
    await expect(opened.review(input)).resolves.toMatchObject({ reply: '{"findings":[]}' });
    expect(reviews()).toBe(1);
  });
});
