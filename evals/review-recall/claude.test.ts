import { describe, expect, it } from "vite-plus/test";
import {
  fundingProblem,
  isClaudeUsageStop,
  openClaudeReviewer,
  type ClaudeRuntime,
} from "./claude.ts";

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

  describe("before every review", () => {
    const flipping = (safeReads: number) => {
      let reads = 0;
      return {
        reads: () => reads,
        facts: async () => {
          reads += 1;
          return {
            account,
            usage: reads <= safeReads ? safe : usage({ extra_usage: { is_enabled: true } }),
          };
        },
      };
    };

    it("reads the funding again, and starts no later review once extra usage is on", async () => {
      // One read opens the reviewer and one precedes the first review; the third finds extra usage.
      const funding = flipping(2);
      const { claude, reviews } = runtime(funding.facts);
      const opened = await openClaudeReviewer("/cfg", "/work", claude);
      if ("problem" in opened) throw new Error(opened.problem);
      await expect(opened.review(input)).resolves.toMatchObject({ reply: '{"findings":[]}' });
      expect(reviews()).toBe(1);
      const refusal = await opened.review(input).catch((cause: unknown) => cause);
      expect(isClaudeUsageStop(refusal)).toBe(true);
      expect(refusal).toMatchObject({ message: expect.stringContaining("extra usage") });
      expect(reviews()).toBe(1);
    });

    it("stops every later call after a refusal, without reading the funding again", async () => {
      const funding = flipping(1);
      const { claude, reviews } = runtime(funding.facts);
      const opened = await openClaudeReviewer("/cfg", "/work", claude);
      if ("problem" in opened) throw new Error(opened.problem);
      const refused = await opened.review(input).catch((cause: unknown) => cause);
      expect(isClaudeUsageStop(refused)).toBe(true);
      const reads = funding.reads();
      // Even if the account looks fine again, a refusal holds for the rest of the run.
      const again = await opened.review(input).catch((cause: unknown) => cause);
      expect(isClaudeUsageStop(again)).toBe(true);
      expect([funding.reads(), reviews()]).toEqual([reads, 0]);
    });

    it("refuses when the funding cannot be read between reviews", async () => {
      let reads = 0;
      const { claude, reviews } = runtime(async () => {
        reads += 1;
        if (reads > 2) throw new Error("usage endpoint down");
        return { account, usage: safe };
      });
      const opened = await openClaudeReviewer("/cfg", "/work", claude);
      if ("problem" in opened) throw new Error(opened.problem);
      await opened.review(input);
      const refusal = await opened.review(input).catch((cause: unknown) => cause);
      expect(isClaudeUsageStop(refusal)).toBe(true);
      expect(refusal).toMatchObject({ message: expect.stringContaining("usage endpoint down") });
      expect(reviews()).toBe(1);
    });
  });

  it("never runs two Claude reviews at once, whoever asks", async () => {
    let running = 0;
    let most = 0;
    let started = 0;
    const claude: ClaudeRuntime = {
      run: async (args) => {
        if (args[0] === "auth") return { stdout: personal, error: undefined };
        started += 1;
        running += 1;
        most = Math.max(most, running);
        // Enough turns for a second review to start, were it allowed to.
        for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
        running -= 1;
        return { stdout: result, error: undefined };
      },
      readFunding: async () => ({ account, usage: safe }),
    };
    const opened = await openClaudeReviewer("/cfg", "/work", claude);
    if ("problem" in opened) throw new Error(opened.problem);
    await Promise.all([1, 2, 3, 4].map(() => opened.review(input)));
    expect([started, most]).toEqual([4, 1]);
  });

  it("refuses queued reviews as soon as one is refused", async () => {
    let reads = 0;
    let started = 0;
    const claude: ClaudeRuntime = {
      run: async (args) => {
        if (args[0] === "auth") return { stdout: personal, error: undefined };
        started += 1;
        return { stdout: result, error: undefined };
      },
      readFunding: async () => {
        reads += 1;
        return { account, usage: reads <= 2 ? safe : usage({ extra_usage: { is_enabled: true } }) };
      },
    };
    const opened = await openClaudeReviewer("/cfg", "/work", claude);
    if ("problem" in opened) throw new Error(opened.problem);
    const outcomes = await Promise.allSettled([1, 2, 3].map(() => opened.review(input)));
    expect(outcomes.map(({ status }) => status)).toEqual(["fulfilled", "rejected", "rejected"]);
    expect(started).toBe(1);
  });
});
