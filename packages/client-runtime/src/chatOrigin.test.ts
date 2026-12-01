import { EnvironmentId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { chatParentRef, deriveChatOrigin, resolveChatOriginView } from "./chatOrigin.ts";

const env = EnvironmentId.make("env");
const thread = (overrides: Partial<Parameters<typeof deriveChatOrigin>[0]> = {}) => ({
  environmentId: env,
  id: ThreadId.make("child"),
  delegatedFrom: null,
  launchedFrom: null,
  forkedFrom: null,
  scheduledTaskId: null,
  ...overrides,
});
const ref = (threadId: string, environmentId = env) => ({
  environmentId,
  threadId: ThreadId.make(threadId),
});

describe("chatParentRef", () => {
  it("prefers the delegator (with its own environment), then the launcher, then a forked run", () => {
    const forkedFrom = { type: "run" as const, threadId: ThreadId.make("source"), runId: "run" };
    const launchedFrom = { threadId: ThreadId.make("launcher") };
    const delegatedFrom = {
      environmentId: EnvironmentId.make("other"),
      threadId: ThreadId.make("delegator"),
      title: "Delegator",
    };
    const all = thread({ forkedFrom: forkedFrom as never, launchedFrom, delegatedFrom });
    expect(chatParentRef(all)).toEqual(ref("delegator", EnvironmentId.make("other")));
    expect(chatParentRef({ ...all, delegatedFrom: null })).toEqual(ref("launcher"));
    expect(chatParentRef({ ...all, delegatedFrom: null, launchedFrom: null })).toEqual(
      ref("source"),
    );
    expect(chatParentRef(thread())).toBeNull();
  });

  it("ignores a node fork and a self reference", () => {
    expect(
      chatParentRef(thread({ forkedFrom: { type: "node", nodeId: "node" } as never })),
    ).toBeNull();
    expect(
      chatParentRef(thread({ launchedFrom: { threadId: ThreadId.make("child") } })),
    ).toBeNull();
    expect(
      chatParentRef(
        thread({
          delegatedFrom: { environmentId: env, threadId: ThreadId.make("child"), title: "" },
        }),
      ),
    ).toBeNull();
  });
});

describe("resolveChatOriginView", () => {
  it("puts a parent before a schedule and waits for the parent's title", () => {
    const task = ScheduledTaskId.make("task");
    const both = deriveChatOrigin(
      thread({ launchedFrom: { threadId: ThreadId.make("p") }, scheduledTaskId: task }),
    );
    expect(both?.kind).toBe("parent");
    expect(resolveChatOriginView(both, { parentTitle: null, taskTitle: null })).toEqual({
      kind: "parent",
      parentRef: null,
      text: null,
    });
    expect(resolveChatOriginView(both, { parentTitle: "Fix login", taskTitle: null })).toEqual({
      kind: "parent",
      parentRef: ref("p"),
      text: "from Fix login",
    });
  });

  it("names the task, or falls back to a bare label when it is not loaded", () => {
    const origin = deriveChatOrigin(thread({ scheduledTaskId: ScheduledTaskId.make("task") }));
    expect(resolveChatOriginView(origin, { parentTitle: null, taskTitle: null }).text).toBe(
      "Scheduled run",
    );
    expect(resolveChatOriginView(origin, { parentTitle: null, taskTitle: "Nightly" }).text).toBe(
      "scheduled: Nightly",
    );
    expect(resolveChatOriginView(null, { parentTitle: null, taskTitle: null }).kind).toBeNull();
  });
});
