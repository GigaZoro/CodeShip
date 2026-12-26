import { describe, expect, it } from "vite-plus/test";

import { launchWork } from "@t3tools/contracts/orchestrationV2";
import { deriveThreadTitleSeed, threadTitleTextFromPrompt } from "./threadTitle.ts";

it("does not mistake the visible prefix of a cut work item for another work item", () => {
  const title = deriveThreadTitleSeed({
    text: "Check why the sidebar grouping loses chats AB#14136 after a restart",
    attachments: [],
  });
  expect(title).toMatch(/AB#1413\.\.\.$/);
  expect(launchWork({ title }).workKey).toBeUndefined();
});

describe("threadTitleTextFromPrompt", () => {
  it("names a mentioned model by its slug, without the reference syntax", () => {
    expect(threadTitleTextFromPrompt("Delegate to model:codex/gpt-6.1-sol and report back")).toBe(
      "Delegate to gpt-6.1-sol and report back",
    );
    expect(
      threadTitleTextFromPrompt("model:opencode/anthropic/opus, then model:codex/gpt-5.4."),
    ).toBe("anthropic/opus, then gpt-5.4.");
  });

  it("composes NFD macOS paths mentioned in the prompt", () => {
    expect(threadTitleTextFromPrompt("Read @\u1109\u1175\u110b\u1161\u11ab/a.txt")).toBe(
      "Read @\uc2dc\uc548/a.txt",
    );
  });
});
