import { ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { chatOriginText, chatParentThreadId, deriveChatOrigin } from "./chatOrigin.ts";

const thread = (overrides: Partial<Parameters<typeof deriveChatOrigin>[0]> = {}) => ({
  id: ThreadId.make("child"),
  launchedFrom: null,
  forkedFrom: null,
  scheduledTaskId: null,
  ...overrides,
});

describe("deriveChatOrigin", () => {
  it("names the launcher, a forked-from run's thread, then the schedule, in that order", () => {
    const launcher = ThreadId.make("launcher");
    const source = ThreadId.make("source");
    const task = ScheduledTaskId.make("task");
    expect(deriveChatOrigin(thread())).toBeNull();
    expect(deriveChatOrigin(thread({ scheduledTaskId: task }))).toEqual({
      kind: "scheduled",
      scheduledTaskId: task,
    });
    const forkedFrom = { type: "run" as const, threadId: source, runId: "run" } as never;
    expect(deriveChatOrigin(thread({ forkedFrom, scheduledTaskId: task }))).toEqual({
      kind: "parent",
      parentThreadId: source,
    });
    expect(chatParentThreadId(thread({ forkedFrom, launchedFrom: { threadId: launcher } }))).toBe(
      launcher,
    );
  });

  it("ignores a node fork and a self reference", () => {
    const forkedFrom = { type: "node" as const, nodeId: "node" } as never;
    expect(chatParentThreadId(thread({ forkedFrom }))).toBeNull();
    expect(
      chatParentThreadId(thread({ launchedFrom: { threadId: ThreadId.make("child") } })),
    ).toBeNull();
  });
});

describe("chatOriginText", () => {
  it("waits for the parent title and falls back to a bare label for an unnamed task", () => {
    const parent = { kind: "parent", parentThreadId: ThreadId.make("p") } as const;
    expect(chatOriginText(parent, { parentTitle: null, taskTitle: null })).toBeNull();
    expect(chatOriginText(parent, { parentTitle: "Fix login", taskTitle: null })).toBe(
      "from Fix login",
    );
    const scheduled = { kind: "scheduled", scheduledTaskId: null } as const;
    expect(chatOriginText(scheduled, { parentTitle: null, taskTitle: null })).toBe("Scheduled run");
    expect(chatOriginText(scheduled, { parentTitle: null, taskTitle: "Nightly" })).toBe(
      "scheduled: Nightly",
    );
  });
});
