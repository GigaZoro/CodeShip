import { RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "@effect/vitest";

import { autoOwnerSelection } from "./autoRouteProof.ts";

describe("autoOwnerSelection", () => {
  const owner = RunId.make("run:owner");
  const chat = { instanceId: ProviderInstanceId.make("codex_work"), model: "gpt-6.2-astra" };
  const other = { ...chat, instanceId: ProviderInstanceId.make("codex_spare") };
  const thread = {
    modelSelection: { ...chat, quotaAwareAuto: true },
    autoRouteOwnerRunId: owner,
    latestRunId: owner,
    latestRunModelSelection: other,
  };

  it.each([
    { name: "the owner's own run while it is the latest", thread, expected: other },
    {
      name: "the chat's pick once a wake on another account ran after the owner",
      thread: { ...thread, latestRunId: RunId.make("run:wake") },
      expected: chat,
    },
    {
      name: "the chat's pick before Auto has decided",
      thread: { ...thread, autoRouteOwnerRunId: undefined },
      expected: chat,
    },
    {
      name: "the chat's pick when its owner's selection is unknown",
      thread: { ...thread, latestRunModelSelection: null },
      expected: chat,
    },
  ])("reads $name", ({ thread: shell, expected }) => {
    expect(autoOwnerSelection(shell)).toEqual(expected);
  });
});
