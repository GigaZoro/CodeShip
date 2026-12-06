// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { JudgeQuestion } from "./grade.ts";
import { cachedJudge, judgeIdentity, judgePrompt, modelJudge, readVerdict } from "./judge.ts";

const question: JudgeQuestion = {
  caseId: "escaped-rail-tab-drops-search",
  caseInput: "hash-1",
  defect: {
    file: "apps/web/src/components/sidebar/RailGroupTabs.tsx",
    lines: [85, 87],
    description:
      "Clicking the current page's tab navigates to it again and drops that page's search parameters.",
  },
  finding: {
    file: "RailGroupTabs.tsx",
    line: 85,
    severity: "major",
    summary: "Reselecting the active view wipes the query string",
  },
};

describe("judge prompt", () => {
  it("shows the recorded failure and the finding's own words, and nothing of who raised it", () => {
    const prompt = judgePrompt(question);
    expect(prompt).toContain(question.defect.description);
    expect(prompt).toContain(question.finding.summary);
    expect(prompt).toContain("lines 85-87");
    expect(prompt).not.toContain("major");
  });
});

describe("judge replies", () => {
  it.each([
    ['{"verdict":"yes","reason":"same failure"}', { hit: true, reason: "same failure" }],
    [
      '```json\n{"verdict":"no","reason":"names contrast"}\n```',
      { hit: false, reason: "names contrast" },
    ],
    ['{"verdict":"yes"}', { hit: true, reason: "" }],
  ])("reads %s", (reply, verdict) => {
    expect(readVerdict(reply)).toEqual(verdict);
  });

  it.each([
    "yes",
    '{"verdict":"maybe"}',
    '{"verdict":true}',
    '{"verdict":"yes","reason":1}',
    "{broken",
    "[]",
    "",
    'I cannot decide. Example output: {"verdict":"yes"}',
    'Answer: {"verdict":"no","reason":"r"}',
  ])("reads %j as no verdict", (reply) => {
    expect(readVerdict(reply)).toBeNull();
  });

  it("asks again once, then fails instead of guessing", async () => {
    const replies = ["I think so", '{"verdict":"yes","reason":"r"}'];
    expect(await modelJudge(async () => replies.shift()!)(question)).toEqual({
      hit: true,
      reason: "r",
    });
    let asked = 0;
    await expect(
      modelJudge(async () => {
        asked += 1;
        return "no idea";
      })(question),
    ).rejects.toThrow("no yes or no");
    expect(asked).toBe(2);
  });
});

describe("judge cache", () => {
  let directory: string;
  beforeEach(() => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "judge-cache-"));
  });
  afterEach(() => NodeFS.rmSync(directory, { recursive: true, force: true }));

  const counting = () => {
    const asked: string[] = [];
    return {
      asked,
      judge: async ({ finding }: JudgeQuestion) => {
        asked.push(finding.summary);
        return { hit: true, reason: "asked" };
      },
    };
  };

  it("answers a finding it has seen without asking, also in a later grading", async () => {
    const file = NodePath.join(directory, "judgements.ndjson");
    const first = counting();
    const identity = judgeIdentity("m", "medium");
    await cachedJudge(first.judge, identity, file)(question);
    await cachedJudge(first.judge, identity, file)(question);
    expect(first.asked).toEqual([question.finding.summary]);
    expect(NodeFS.readFileSync(file, "utf8").trim().split("\n")).toHaveLength(1);
    const later = counting();
    expect(await cachedJudge(later.judge, identity, file)(question)).toEqual({
      hit: true,
      reason: "asked",
    });
    expect(later.asked).toEqual([]);
  });

  it("asks again when the case's inputs, the finding's text or the judge differ", async () => {
    const file = NodePath.join(directory, "judgements.ndjson");
    const spy = counting();
    const identity = judgeIdentity("m", "medium");
    const judge = cachedJudge(spy.judge, identity, file);
    await judge(question);
    await judge({ ...question, caseInput: "hash-2" });
    await judge({ ...question, finding: { ...question.finding, summary: "another" } });
    await cachedJudge(spy.judge, judgeIdentity("other", "medium"), file)(question);
    expect(spy.asked).toHaveLength(4);
  });

  it("asks again about a cached entry whose verdict is not a boolean", async () => {
    const file = NodePath.join(directory, "judgements.ndjson");
    const identity = judgeIdentity("m", "medium");
    const first = counting();
    await cachedJudge(first.judge, identity, file)(question);
    const entry = JSON.parse(NodeFS.readFileSync(file, "utf8"));
    NodeFS.writeFileSync(file, `${JSON.stringify({ ...entry, hit: "false" })}\n`);
    const later = counting();
    expect(await cachedJudge(later.judge, identity, file)(question)).toEqual({
      hit: true,
      reason: "asked",
    });
    expect(later.asked).toEqual([question.finding.summary]);
  });

  it("names the judge model and the question it was asked", () => {
    expect(judgeIdentity("m", "medium")).toMatch(/^m medium [0-9a-f]{8}$/);
  });
});
