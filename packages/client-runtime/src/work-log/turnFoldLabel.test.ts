import { describe, expect, it } from "vite-plus/test";

import { ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { WorkLogPresentationEntry } from "./presentation.ts";
import { tallyTurnFoldWork, turnFoldLabel } from "./turnFoldLabel.ts";

function entry(fields: Partial<WorkLogPresentationEntry> = {}): WorkLogPresentationEntry {
  return {
    id: "entry",
    createdAt: "2026-01-01T00:00:00Z",
    label: "Ran command",
    tone: "tool",
    ...fields,
  };
}

describe("tallyTurnFoldWork", () => {
  it.each([
    ["a completed tool", entry({ toolLifecycleStatus: "completed" }), { tools: 1, failed: 0 }],
    ["a failed tool", entry({ toolLifecycleStatus: "failed" }), { tools: 1, failed: 1 }],
    ["a declined approval", entry({ toolLifecycleStatus: "declined" }), { tools: 1, failed: 0 }],
    ["thinking", entry({ tone: "thinking" }), { tools: 0, failed: 0 }],
    ["reasoning", entry({ tone: "info", itemType: "reasoning" }), { tools: 0, failed: 0 }],
    ["an info note", entry({ tone: "info" }), { tools: 0, failed: 0 }],
    ["an approval prompt", entry({ itemType: "approval_request" }), { tools: 0, failed: 0 }],
    ["an input prompt", entry({ itemType: "user_input_request" }), { tools: 0, failed: 0 }],
  ])("counts %s", (_name, work, expected) => {
    expect(tallyTurnFoldWork([work])).toEqual({ ...expected, files: 0, commandMs: 0 });
  });

  it("counts each changed file once across the turn", () => {
    expect(
      tallyTurnFoldWork([
        entry({ id: "a", changedFiles: ["src/a.ts", "src/b.ts"] }),
        entry({ id: "b", changedFiles: ["src/b.ts", "src/c.ts"] }),
      ]),
    ).toEqual({ tools: 2, files: 3, failed: 0, commandMs: 0 });
  });

  it.each(["failed", "declined", "stopped"] as const)(
    "leaves out the files of a %s edit",
    (toolLifecycleStatus) => {
      const refused = entry({ toolLifecycleStatus, changedFiles: ["src/a.ts", "src/b.ts"] });
      const applied = entry({ toolLifecycleStatus: "completed", changedFiles: ["src/b.ts"] });
      expect(tallyTurnFoldWork([refused]).files).toBe(0);
      expect(tallyTurnFoldWork([refused, applied]).files).toBe(1);
    },
  );

  it("sums the command time adapters reported, skipping unreported spans and monitors", () => {
    const command = (id: string, startedAt: string, completedAt: string, monitor?: true) =>
      entry({
        id,
        itemType: "command_execution",
        structuredPayload: {
          id: TurnItemId.make(id),
          threadId: ThreadId.make("thread"),
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: DateTime.makeUnsafe(startedAt),
          completedAt: DateTime.makeUnsafe(completedAt),
          updatedAt: DateTime.makeUnsafe(completedAt),
          type: "command_execution",
          input: "vp test run",
          ...(monitor ? { monitor } : {}),
        },
      });
    expect(
      tallyTurnFoldWork([
        command("a", "2026-01-01T00:00:00Z", "2026-01-01T00:01:00Z"),
        command("b", "2026-01-01T00:02:00Z", "2026-01-01T00:02:30Z"),
        // Stamped when the result arrived, so it has no span to add.
        command("c", "2026-01-01T00:03:00Z", "2026-01-01T00:03:00Z"),
        // A monitor can outlive the turn, so its span is not command time.
        command("d", "2026-01-01T00:00:00Z", "2026-01-01T01:00:00Z", true),
      ]).commandMs,
    ).toBe(90_000);
  });

  it("does not count benign rg no-match exit 1 or search queries as failed tools", () => {
    const rgNoMatch = entry({
      id: "rg",
      itemType: "command_execution",
      toolLifecycleStatus: "completed",
      structuredPayload: {
        id: TurnItemId.make("rg"),
        threadId: ThreadId.make("thread"),
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: null,
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
        type: "command_execution",
        input: 'rg -n "missing" src/',
        exitCode: 1,
        output: "Command exited with code 1.\n\nNo output from the command.",
      },
    });
    const searchQuery = entry({
      id: "search",
      itemType: "file_search",
      toolLifecycleStatus: "completed",
      detail: "ENOENT",
      structuredPayload: {
        id: TurnItemId.make("search"),
        threadId: ThreadId.make("thread"),
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: null,
        startedAt: null,
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
        type: "file_search",
        pattern: "ENOENT",
      },
    });
    const realFailure = entry({
      id: "real-fail",
      itemType: "command_execution",
      toolLifecycleStatus: "completed",
      structuredPayload: {
        id: TurnItemId.make("real-fail"),
        threadId: ThreadId.make("thread"),
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 3,
        status: "completed",
        title: null,
        startedAt: null,
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
        type: "command_execution",
        input: "vp test run",
        exitCode: 1,
        output: "FAIL src/a.test.ts",
      },
    });
    expect(tallyTurnFoldWork([rgNoMatch, searchQuery])).toEqual({
      tools: 2,
      files: 0,
      failed: 0,
      commandMs: 0,
    });
    expect(tallyTurnFoldWork([rgNoMatch, searchQuery, realFailure]).failed).toBe(1);
  });
});

describe("turnFoldLabel", () => {
  it.each([
    ["worked", "8m", "Worked for 8m · 14 tools · 6 files"],
    ["worked", null, "Worked · 14 tools · 6 files"],
    ["continued", "2m", "Continued for 2m · 14 tools · 6 files"],
    ["stopped", "40s", "You stopped after 40s · 14 tools · 6 files"],
    ["stopped", null, "You stopped this response · 14 tools · 6 files"],
  ] as const)("leads a %s turn with its duration (%s)", (outcome, duration, text) => {
    expect(
      turnFoldLabel(outcome, duration, { tools: 14, files: 6, failed: 2, commandMs: 0 }),
    ).toEqual({
      text,
      failed: "2 failed",
    });
  });

  it("drops zero counts and uses the singular form", () => {
    expect(turnFoldLabel("worked", "5s", { tools: 1, files: 1, failed: 0, commandMs: 0 })).toEqual({
      text: "Worked for 5s · 1 tool · 1 file",
      failed: null,
    });
    expect(
      turnFoldLabel("worked", "5s", { tools: 0, files: 0, failed: 0, commandMs: 0 }).text,
    ).toBe("Worked for 5s");
  });

  it("adds the reported command time", () => {
    expect(
      turnFoldLabel("worked", "8m", { tools: 3, files: 0, failed: 1, commandMs: 150_000 }),
    ).toEqual({ text: "Worked for 8m · 3 tools · 2m 30s in commands", failed: "1 failed" });
  });
});
