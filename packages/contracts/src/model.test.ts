import { describe, expect, it } from "@effect/vitest";

import { isReasoningEffortOption, type ProviderOptionDescriptor } from "./model.ts";

const levels = [
  { id: "low", label: "Low" },
  { id: "high", label: "High" },
];

describe("isReasoningEffortOption", () => {
  it.each<[string, ProviderOptionDescriptor, boolean]>([
    [
      "a select marked reasoning under any id",
      { id: "depth", label: "Depth", type: "select", role: "reasoning", options: levels },
      true,
    ],
    [
      "an unmarked select under a listed effort id",
      { id: "effort", label: "Effort", type: "select", options: levels },
      true,
    ],
    [
      "a listed id the agent uses as its session mode",
      { id: "variant", label: "Variant", type: "select", role: "mode", options: levels },
      false,
    ],
    [
      "an unmarked select under an unlisted id",
      { id: "depth", label: "Depth", type: "select", options: levels },
      false,
    ],
    [
      "a boolean under a listed effort id",
      { id: "thinking_level", label: "Thinking", type: "boolean" },
      false,
    ],
  ])("%s", (_name, descriptor, expected) => {
    expect(isReasoningEffortOption(descriptor)).toBe(expected);
  });
});
