import type { TurnTokenUsage } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { accountRequest, accountRequests, type RequestAccountingInput } from "./accounting.ts";

function usage(inputTokens: number, outputTokens: number): TurnTokenUsage {
  return {
    usageStatus: "complete",
    usageScope: "main_agent",
    inputTokens,
    outputTokens,
    cachedInputTokens: inputTokens / 2,
    reasoningTokens: outputTokens / 2,
    hasSubagents: false,
  };
}

const request = {
  demandId: "request-one",
  startedAtMs: 100,
  endedAtMs: 500,
  firstPassVerified: false,
  verified: true,
} satisfies Omit<RequestAccountingInput, "attempts">;

describe("accountRequest", () => {
  it("includes failed work, repairs, and a review once despite replayed records", () => {
    const failed = {
      attemptId: "initial",
      kind: "managed",
      startedAtMs: 110,
      endedAtMs: 220,
      status: "failed",
      usage: { ...usage(100, 20), usageStatus: "partial" },
    } as const;
    const result = accountRequest({
      ...request,
      attempts: [
        failed,
        {
          attemptId: "repair",
          parentAttemptId: failed.attemptId,
          kind: "repair",
          status: "completed",
          startedAtMs: 230,
          endedAtMs: 350,
          usage: usage(40, 20),
          costUsd: 0.08,
        },
        {
          attemptId: "review",
          parentAttemptId: "repair",
          kind: "review",
          status: "completed",
          startedAtMs: 360,
          endedAtMs: 420,
          usage: usage(20, 10),
          costUsd: 0.02,
        },
        failed,
      ],
    });

    expect(result).toMatchObject({
      attempts: [
        { attemptId: "initial", status: "failed" },
        { attemptId: "repair", status: "completed" },
        { attemptId: "review", status: "completed" },
      ],
      elapsedMs: 400,
      firstPassVerified: false,
      verified: true,
      resources: {
        inputTokens: 160,
        outputTokens: 50,
        totalTokens: 210,
        tokenCoverage: "partial",
        attemptMs: 290,
        attemptTimeCoverage: "complete",
        costUsd: 0.1,
        costCoverage: "partial",
      },
    });
  });

  it("keeps provider ledger usage without adding the contained native child a second time", () => {
    const result = accountRequest({
      ...request,
      attempts: [
        {
          attemptId: "coordinator",
          kind: "native",
          status: "completed",
          usage: {
            ...usage(100, 20),
            hasSubagents: true,
            otherUsage: { inputTokens: 60, outputTokens: 14 },
          },
        },
        {
          attemptId: "native-child",
          parentAttemptId: "coordinator",
          usageIncludedInAttemptId: "coordinator",
          kind: "native",
          status: "completed",
          usage: usage(50, 12),
        },
      ],
    });

    expect(result.resources).toMatchObject({
      inputTokens: 160,
      outputTokens: 34,
      totalTokens: 194,
      tokenCoverage: "complete",
    });
  });

  it("returns a known lower bound when reported native descendants have no usage", () => {
    const result = accountRequest({
      ...request,
      endedAtMs: null,
      verified: false,
      attempts: [
        {
          attemptId: "coordinator",
          kind: "native",
          status: "timedOut",
          usage: { ...usage(100, 20), usageStatus: "partial", hasSubagents: true },
        },
        {
          attemptId: "child",
          parentAttemptId: "coordinator",
          kind: "native",
          status: "abandoned",
        },
      ],
    });

    expect(result).toMatchObject({
      elapsedMs: null,
      resources: {
        totalTokens: 120,
        tokenCoverage: "partial",
        attemptMs: null,
        attemptTimeCoverage: "unavailable",
        costUsd: null,
        costCoverage: "unavailable",
      },
    });
  });

  it("reconciles late records by revision while keeping distinct attempts after restart", () => {
    const started = { attemptId: "before-restart", kind: "managed", status: "running" } as const;
    const ended = {
      ...started,
      revision: 2,
      status: "abandoned",
      usage: { ...usage(8, 4), usageStatus: "partial" },
    } as const;
    const result = accountRequest({
      ...request,
      lifecycleObserved: false,
      attempts: [
        started,
        {
          attemptId: "continuation",
          parentAttemptId: started.attemptId,
          kind: "managed",
          status: "completed",
          usage: usage(20, 10),
        },
        ended,
        { ...started, revision: 1 },
        ended,
      ],
    });

    expect(result).toMatchObject({
      attempts: [
        { attemptId: started.attemptId, status: "abandoned" },
        { attemptId: "continuation", status: "completed" },
      ],
      resources: { totalTokens: 42, tokenCoverage: "partial" },
    });
  });
});

describe("accountRequests", () => {
  it("keeps original requests with unknown provenance or failed verification in the denominator", () => {
    const result = accountRequests([
      {
        ...request,
        firstPassVerified: true,
        attempts: [
          { attemptId: "verified", kind: "managed", status: "completed", usage: usage(80, 20) },
        ],
      },
      {
        demandId: null,
        startedAtMs: 0,
        endedAtMs: 300,
        firstPassVerified: null,
        verified: false,
        attempts: [
          { attemptId: "failed", kind: "managed", status: "failed", usage: usage(40, 10) },
        ],
      },
      {
        ...request,
        demandId: "request-three",
        firstPassVerified: null,
        endedAtMs: 700,
        attempts: [{ attemptId: "unmeasured", kind: "managed", status: "completed" }],
      },
    ]);

    expect(result).toMatchObject({
      totals: {
        originalRequests: 3,
        firstPassVerified: 1,
        firstPassUnknown: 2,
        verified: 2,
        unknownDemands: 1,
        elapsedMs: 1_300,
        resources: { totalTokens: 150, tokenCoverage: "partial" },
      },
      perVerifiedCompletion: {
        elapsedMs: 650,
        resources: { totalTokens: 75, tokenCoverage: "partial" },
      },
    });
  });

  it("has no per-completion ratio when every original request failed verification", () => {
    const result = accountRequests([{ ...request, verified: false, attempts: [] }]);

    expect(result.perVerifiedCompletion).toBeNull();
  });

  it("rejects an attempt claimed by two requests", () => {
    const attempts = [
      { attemptId: "shared", kind: "review", status: "completed", usage: usage(20, 10) },
    ] as const;

    expect(() =>
      accountRequests([
        { ...request, attempts },
        { ...request, demandId: null, attempts },
      ]),
    ).toThrow('Attempt "shared" belongs to more than one request.');
  });

  it("counts a complete local command as zero tokens, whatever its counters say", () => {
    const localCommand = accountRequest({
      ...request,
      attempts: [
        {
          attemptId: "cmd",
          kind: "native",
          status: "completed",
          usage: {
            usageStatus: "complete",
            usageScope: "main_agent",
            inputTokens: 7,
            outputTokens: 3,
            localCommand: true,
            hasSubagents: false,
          },
        },
      ],
    });
    expect(localCommand.resources).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      tokenCoverage: "complete",
    });
  });
});
