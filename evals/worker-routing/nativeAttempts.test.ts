import { expect, it } from "vite-plus/test";
import { accountRequest } from "./accounting.ts";
import { makeNativeAttempts, matchNativeBrief } from "./nativeAttempts.ts";

const breakdown = (inputTokens: number, outputTokens: number) => ({
  inputTokens,
  outputTokens,
  totalTokens: inputTokens + outputTokens,
  cachedInputTokens: 0,
  reasoningOutputTokens: 0,
});

it("retains a rejected spawn and both turns of its successful retry under the launching turn", () => {
  const ledger = makeNativeAttempts();
  ledger.startTurn("parent", "launching-turn", 100);
  ledger.requestSpawn("rejected", "parent", "launching-turn", 110);
  ledger.observeSpawnOutput(
    "rejected",
    [{ type: "input_text", text: '{"error":"unavailable"}' }],
    120,
  );
  ledger.requestSpawn("retry", "parent", "launching-turn", 130);
  ledger.launchWorker("retry", "parent", "launching-turn", "child");
  ledger.launchWorker("retry", "parent", "launching-turn", "child");
  ledger.startTurn("child", "child-first", 140);
  ledger.observeUsage("child", "child-first", {
    total: breakdown(25, 5),
    last: breakdown(25, 5),
    modelContextWindow: 100,
  });
  ledger.completeTurn("child", "child-first", "completed", 150);
  ledger.completeTurn("parent", "launching-turn", "completed", 160);
  ledger.startTurn("parent", "later-turn", 170);
  ledger.startTurn("child", "child-second", 180);
  ledger.startTurn("child", "child-first", 140);
  ledger.observeUsage("child", "child-second", {
    total: breakdown(36, 7),
    last: breakdown(11, 2),
    modelContextWindow: 100,
  });
  ledger.completeTurn("child", "child-second", "completed", 190);
  ledger.completeTurn("parent", "later-turn", "completed", 200);

  const captured = ledger.collect("parent", [{ threadId: "child", status: "completed" }]);
  expect(captured.spawnObservations).toMatchObject([
    { callId: "rejected", parentAttemptId: "launching-turn", outcome: "rejected" },
    { callId: "retry", outcome: "launched", receiverThreadIds: ["child"] },
  ]);
  expect(captured.attempts).toHaveLength(5);
  expect(captured.attempts).toEqual(
    expect.arrayContaining([
      {
        attemptId: "spawn:rejected",
        parentAttemptId: "launching-turn",
        kind: "native",
        status: "failed",
        startedAtMs: 110,
        endedAtMs: 120,
        usage: {
          usageStatus: "complete",
          usageScope: "main_agent",
          inputTokens: 0,
          outputTokens: 0,
          hasSubagents: false,
        },
      },
      expect.objectContaining({
        attemptId: "child-first",
        parentAttemptId: "launching-turn",
        usage: expect.objectContaining({ inputTokens: 25, outputTokens: 5 }),
      }),
      expect.objectContaining({
        attemptId: "child-second",
        parentAttemptId: "launching-turn",
        usage: expect.objectContaining({ inputTokens: 11, outputTokens: 2 }),
      }),
    ]),
  );
  expect(
    accountRequest({
      ...captured,
      demandId: "request",
      startedAtMs: 100,
      endedAtMs: 200,
      verified: true,
    }).resources,
  ).toMatchObject({ totalTokens: 43, tokenCoverage: "partial" });
});

it("keeps complete token and attempt-time coverage when a rejected spawn recovers on retry", () => {
  const ledger = makeNativeAttempts();
  ledger.startTurn("parent", "turn-1", 100);
  ledger.requestSpawn("rejected", "parent", "turn-1");
  ledger.rejectSpawn("rejected", 120);
  ledger.observeUsage("parent", "turn-1", {
    total: breakdown(60, 15),
    last: breakdown(60, 15),
    modelContextWindow: 100,
  });
  ledger.completeTurn("parent", "turn-1", "completed", 150);

  const captured = ledger.collect("parent", []);
  expect(
    accountRequest({
      ...captured,
      demandId: "recovered",
      startedAtMs: 100,
      endedAtMs: 150,
      verified: true,
    }).resources,
  ).toMatchObject({
    totalTokens: 75,
    tokenCoverage: "complete",
    attemptTimeCoverage: "complete",
  });
});

it("leaves a spawn request without a witnessed result or receiver unknown", () => {
  const ledger = makeNativeAttempts();
  ledger.startTurn("parent", "turn", 100);
  ledger.requestSpawn("call", "parent", "turn", 110);
  ledger.observeSpawnOutput("another-call", "Error: unavailable", 120);
  ledger.completeTurn("parent", "turn", "completed", 130);

  expect(ledger.collect("parent", [])).toMatchObject({
    lifecycleObserved: false,
    spawnObservations: [{ callId: "call", outcome: "unknown" }],
    attempts: [
      { attemptId: "turn" },
      { attemptId: "spawn:call", parentAttemptId: "turn", status: "running" },
    ],
  });
});

it("grades the first observed worker turn's delivered brief before other evidence", () => {
  const ledger = makeNativeAttempts();
  const expected = "Edit index.mjs.";
  ledger.observeUserMessage("parent", "launching-turn", expected);
  ledger.startTurn("child", "first-child-turn", 100);
  ledger.observeUserMessage("child", "first-child-turn", expected);
  ledger.observeUserMessage("child", "later-child-turn", "Inspect the diff.");

  const first = ledger.firstObservedTurn("child");
  expect(first?.turnId).toBe("first-child-turn");
  expect(
    matchNativeBrief(expected, first?.deliveredBrief, "Other history.", "Other spawn text."),
  ).toEqual({ briefMatched: true, briefSource: "child-event" });
  expect(matchNativeBrief(expected, undefined, expected, "Other spawn text.")).toEqual({
    briefMatched: true,
    briefSource: "child-history",
  });
  expect(matchNativeBrief(expected, "A different delivered task.", undefined, expected)).toEqual({
    briefMatched: false,
    briefSource: "child-event",
  });
  expect(matchNativeBrief(expected, undefined, undefined, undefined)).toEqual({
    briefMatched: null,
    briefSource: null,
  });
});
