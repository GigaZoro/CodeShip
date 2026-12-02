import { ProviderInstanceId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isAllAgentsClear, type AllClearThreadInput } from "./allClear";

const providerInstanceId = ProviderInstanceId.make("codex");

const readyThread: AllClearThreadInput = {
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  runtime: null,
  latestRun: { status: "completed" },
  archivedAt: null,
  deletedAt: null,
};

const runningRuntime = {
  status: "running" as const,
  activeRunId: RunId.make("run-1"),
  providerInstanceId,
  providerName: "Codex",
  lastError: null,
  updatedAt: "2026-12-02T07:00:00.000Z",
};

describe("isAllAgentsClear", () => {
  it("returns false when there are no active threads", () => {
    expect(isAllAgentsClear([])).toBe(false);
    expect(isAllAgentsClear([{ ...readyThread, archivedAt: "2026-12-02T06:00:00.000Z" }])).toBe(
      false,
    );
    expect(isAllAgentsClear([{ ...readyThread, deletedAt: "2026-12-02T06:00:00.000Z" }])).toBe(
      false,
    );
  });

  it("returns true when every non-archived, non-deleted thread is ready", () => {
    expect(isAllAgentsClear([readyThread])).toBe(true);
    expect(
      isAllAgentsClear([
        readyThread,
        { ...readyThread, latestRun: null },
        { ...readyThread, runtime: runningRuntime, archivedAt: "2026-12-02T06:00:00.000Z" },
        { ...readyThread, latestRun: { status: "failed" }, deletedAt: "2026-12-02T06:00:00.000Z" },
      ]),
    ).toBe(true);
  });

  it.each([
    ["working", { ...readyThread, runtime: runningRuntime }],
    ["waiting on thread", { ...readyThread, runtime: runningRuntime, blockedOnThreadWait: true }],
    ["waiting idle", { ...readyThread, runtime: { ...runningRuntime, status: "idle" as const } }],
    ["approval", { ...readyThread, hasPendingApprovals: true }],
    ["subagent approval", { ...readyThread, pendingSubagentRequest: "approval" as const }],
    ["input", { ...readyThread, hasPendingUserInput: true }],
    ["subagent input", { ...readyThread, pendingSubagentRequest: "user_input" as const }],
    ["guest request", { ...readyThread, pendingGuestMessageCount: 1 }],
    [
      "usage limited",
      {
        ...readyThread,
        runtime: {
          ...runningRuntime,
          status: "failed" as const,
          lastErrorClass: "usage_limit" as const,
        },
      },
    ],
    [
      "runtime failed",
      { ...readyThread, runtime: { ...runningRuntime, status: "failed" as const } },
    ],
    ["latest run failed", { ...readyThread, latestRun: { status: "failed" as const } }],
  ] satisfies ReadonlyArray<readonly [string, AllClearThreadInput]>)(
    "returns false when any active thread is %s",
    (_label, nonReady) => {
      expect(isAllAgentsClear([readyThread, nonReady])).toBe(false);
    },
  );
});
