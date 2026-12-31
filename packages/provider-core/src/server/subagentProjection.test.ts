import { describe, expect, it } from "vite-plus/test";
import { NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

import {
  makeSubagentChildThread,
  runAbortReport,
  subagentThreadTitle,
} from "./subagentProjection.ts";

it.each([true, false])(
  "distinguishes unconfirmed changes in the owner report (blocked %s)",
  (blocked) => {
    const report = runAbortReport(ThreadId.make("child"), RunId.make("run"), {
      cause: {
        kind: "loop_guard",
        code: "tool_call_cap_exceeded",
        role: "delegated",
        observedCount: 4,
        limit: 3,
      },
      inFlightAtAbort: 1,
      calls: [
        { tool: "file_change", input: "add", status: "completed" },
        { tool: "file_change", input: "update", status: "unknown" },
      ],
      ...(blocked ? { resumeBlocked: true } : {}),
    });
    expect(report).toContain('"status":"unknown"');
    expect(report).toContain("provider reports");
    expect(report.match(/t3_thread_send/g) ?? []).toHaveLength(blocked ? 0 : 1);
    if (!blocked) expect(report).toContain("Never repeat a change");
  },
);

it("does not start a child with its parent's read state", () => {
  const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const id = ThreadId.make("parent");
  const child = makeSubagentChildThread({
    parentThread: {
      id,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
      lastVisitedAt: now,
      unreadResultAt: now,
    } as OrchestrationV2AppThread,
    childThreadId: ThreadId.make("child"),
    parentNodeId: NodeId.make("node"),
    activeProviderThreadId: null,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
    title: "Child",
    now,
    createdBy: "agent",
    creationSource: "provider",
  });
  expect(child).toMatchObject({ lastVisitedAt: null, unreadResultAt: null });
});

describe("subagentThreadTitle", () => {
  it("clips a long prompt without splitting a surrogate pair", () => {
    const title = (prompt: string) =>
      subagentThreadTitle({ parentTitle: "Parent", prompt, ordinal: 1 });

    expect(title(`${"a".repeat(68)}😀 and more work.`)).toBe(`${"a".repeat(68)}...`);
    expect(title(`${"a".repeat(67)}😀 and more work.`)).toBe(`${"a".repeat(67)}😀...`);
  });
});
