import { describe, expect, it } from "vite-plus/test";
import { ClaudeSegmentUsage, normalizeClaudeTurnTokenUsage } from "./ClaudeTurnTokenUsage.ts";

const usage = {
  input_tokens: 10,
  cache_read_input_tokens: 20,
  cache_creation_input_tokens: 5,
  output_tokens: 4,
  output_tokens_details: { thinking_tokens: 2 },
};

describe("Claude segment usage", () => {
  it("counts each root request once across snapshots and excludes child work", () => {
    const segment = new ClaudeSegmentUsage();
    const frame = { uuid: "a", parent_tool_use_id: null, message: { id: "first", usage } };
    segment.observe(frame);
    segment.observe({
      ...frame,
      uuid: "b",
      message: { id: "first", usage: { input_tokens: 0, output_tokens: 7 } },
    });
    segment.observe({ ...frame, uuid: "c" });
    segment.observe({ ...frame, uuid: "d", message: { id: "second", usage } });
    segment.observe({
      ...frame,
      uuid: "e",
      parent_tool_use_id: "agent",
      message: { id: "child", usage },
    });
    expect(
      normalizeClaudeTurnTokenUsage(undefined, true, "interrupted", [], {
        segment,
        rootModels: new Set(["sonnet"]),
      }),
    ).toEqual({
      usageStatus: "partial",
      usageScope: "main_agent",
      hasSubagents: true,
      models: ["sonnet"],
      inputTokens: 70,
      outputTokens: 11,
      cachedInputTokens: 40,
      cacheCreationTokens: 10,
      reasoningTokens: 4,
    });
  });

  it.each([
    undefined,
    { subtype: "error_during_execution" },
    { subtype: "success", usage: { input_tokens: 0, output_tokens: 0 } },
  ] as const)("combines observations with prior usage after interruption (%j)", (result) => {
    const segment = new ClaudeSegmentUsage();
    segment.record("current", usage);
    expect(
      normalizeClaudeTurnTokenUsage(
        result,
        false,
        "interrupted",
        [{ input_tokens: 5, output_tokens: 1 }],
        { segment, ledger: { inputTokens: 42, outputTokens: 8 } },
      ),
    ).toMatchObject({
      usageStatus: "partial",
      inputTokens: 40,
      outputTokens: 5,
      otherUsage: { inputTokens: 2, outputTokens: 3 },
    });
  });

  it("keeps an interruption without billable work unavailable", () => {
    const segment = new ClaudeSegmentUsage();
    segment.record("empty", { input_tokens: 0, output_tokens: 0 });
    expect(
      normalizeClaudeTurnTokenUsage(undefined, false, "cancelled", [], { segment }).usageStatus,
    ).toBe("unavailable");
  });

  it.each(["completed", "failed"] as const)("prefers a measured %s result", (status) => {
    const segment = new ClaudeSegmentUsage();
    segment.record("current", usage);
    expect(
      normalizeClaudeTurnTokenUsage(
        {
          subtype: status === "completed" ? "success" : "error_during_execution",
          usage: { input_tokens: 2, output_tokens: 3 },
        },
        false,
        status,
        [],
        { segment },
      ),
    ).toEqual({
      usageStatus: status === "completed" ? "complete" : "partial",
      usageScope: "main_agent",
      hasSubagents: false,
      inputTokens: 2,
      outputTokens: 3,
    });
  });
});
