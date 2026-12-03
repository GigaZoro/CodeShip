import { assert, describe, it } from "@effect/vitest";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Notification,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

import { isNoOpRun, isPollWake, noOpStreakRunIds } from "./NoOpTurns.ts";

const item = (value: object) => value as unknown as OrchestrationV2TurnItem;
const tool = (toolName: string) => item({ type: "dynamic_tool", toolName });
const notification = (source: object) =>
  ({ source, outcome: "updated", summary: "s" }) as unknown as OrchestrationV2Notification;

const run = (ordinal: number, createdBy: "user" | "agent", status = "completed") => ({
  id: `run-${ordinal}`,
  ordinal,
  status,
  userMessageId: `message-${ordinal}`,
  createdBy,
});
const projectionOf = (runs: ReadonlyArray<ReturnType<typeof run>>) =>
  ({
    runs,
    messages: runs.map((entry) => ({ id: entry.userMessageId, createdBy: entry.createdBy })),
  }) as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">;

describe("isNoOpRun", () => {
  it("treats status reads and text as no-op", () => {
    assert.isTrue(isNoOpRun([]));
    assert.isTrue(
      isNoOpRun([
        item({ type: "assistant_message" }),
        tool("mcp__t3-code__task_status"),
        tool("ScheduleWakeup"),
      ]),
    );
  });

  it.each([
    item({ type: "file_change" }),
    item({ type: "command_execution" }),
    item({ type: "subagent" }),
    tool("mcp__t3-code__t3_command_run"),
    tool("Edit"),
    item({ type: "dynamic_tool", toolName: null }),
  ])("counts %j as progress", (progress) => {
    assert.isFalse(isNoOpRun([tool("task_status"), progress]));
  });
});

describe("isPollWake", () => {
  it("separates timer wakes from events", () => {
    assert.isTrue(isPollWake(undefined));
    assert.isTrue(isPollWake(notification({ kind: "background_task" })));
    assert.isTrue(isPollWake(notification({ kind: "monitor" })));
    assert.isFalse(isPollWake(notification({ kind: "monitor", pullRequest: { headSha: null } })));
    assert.isFalse(isPollWake(notification({ kind: "delegated_task", taskIds: ["a"] })));
    assert.isFalse(isPollWake(notification({ kind: "subagent" })));
  });
});

describe("noOpStreakRunIds", () => {
  const allNoOp = () => true;

  it("needs two consecutive agent-started no-op runs", () => {
    const two = projectionOf([run(1, "user"), run(2, "agent"), run(3, "agent")]);
    assert.deepEqual(noOpStreakRunIds(two, allNoOp), ["run-3" as RunId, "run-2" as RunId]);
    assert.isNull(noOpStreakRunIds(projectionOf([run(1, "agent")]), allNoOp));
  });

  it("is ended by a run that made progress or a person's message", () => {
    const projection = projectionOf([run(1, "agent"), run(2, "agent"), run(3, "agent")]);
    assert.isNull(noOpStreakRunIds(projection, (id) => id !== "run-3"));
    assert.isNull(noOpStreakRunIds(projection, (id) => id !== "run-2"));
    assert.isNull(noOpStreakRunIds(projectionOf([run(1, "agent"), run(2, "user")]), allNoOp));
  });

  it("ignores runs that did not complete", () => {
    const projection = projectionOf([run(1, "agent"), run(2, "agent", "failed")]);
    assert.isNull(noOpStreakRunIds(projection, allNoOp));
  });
});
