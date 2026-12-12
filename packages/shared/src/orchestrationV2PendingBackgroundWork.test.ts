import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProviderThreadId, ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import {
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
  deriveUndeliveredDelegatedResults,
  isRunningChildThread,
  monitorHoldsWakeCompletion,
  threadWorkMayContinue,
  UNDELIVERED_RESULTS_SAMPLE_LIMIT,
} from "./orchestrationV2PendingBackgroundWork.ts";

describe("backgroundWorkHoldsCompletion", () => {
  it.each([
    ["a dev server", false, [{ taskId: "dev", kind: "command" }]],
    ["a dev server's watchdog monitor", false, [{ taskId: "watch", kind: "monitor" }]],
    ["a command the agent waits on", true, [{ taskId: "tests", kind: "command", awaited: true }]],
    ["a subagent", true, [{ taskId: "review", kind: "subagent" }]],
  ] as const)("with %s pending, holds completion: %s", (_case, holds, tasks) => {
    expect(backgroundWorkHoldsCompletion(tasks)).toBe(holds);
  });
});

describe("derivePendingBackgroundWork", () => {
  const latestRun = { id: RunId.make("last"), ordinal: 1, status: "completed" } as const;

  it("collapses only follow-ups to the same local or remote child even when task IDs collide", () => {
    const childThreadId = ThreadId.make("child");
    const remote = (env: string, taskId: string) => ({
      taskId,
      kind: "subagent" as const,
      childThreadId,
      remoteChild: {
        environmentId: EnvironmentId.make(env),
        threadId: childThreadId,
        label: "Peer",
      },
    });
    const tasks = derivePendingBackgroundWork({
      latestRun,
      turnItems: [],
      providerThreads: [
        {
          id: ProviderThreadId.make("pt"),
          pendingBackgroundTasks: [
            remote("a", "same"),
            remote("b", "same"),
            remote("a", "follow-up"),
            { kind: "subagent", taskId: "same", childThreadId },
          ],
        },
      ],
    });
    expect(
      tasks.map((task) => task.kind === "subagent" && task.remoteChild?.environmentId),
    ).toEqual(["a", "b", undefined]);
  });

  it("enriches only the matching provider alias, leaving same-ID commands on other sources intact", () => {
    const startedAt = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
    const command = (source: string) => ({
      type: "command_execution" as const,
      status: "running" as const,
      threadId: ThreadId.make(source),
      nativeItemRef: { nativeId: "native" },
      id: "item",
      title: "Build",
      startedAt,
    });
    const tasks = derivePendingBackgroundWork({
      latestRun,
      turnItems: [command("a"), command("b")],
      providerThreads: [
        {
          id: ProviderThreadId.make("pt"),
          pendingBackgroundTasks: [
            {
              taskId: "provider",
              description: "Roster",
              kind: "command",
              nativeItemId: "native",
              sourceThreadId: ThreadId.make("b"),
            },
          ],
        },
      ],
    });
    expect(tasks).toMatchObject([
      { taskId: "provider", description: "Roster", itemId: "item", sourceThreadId: "b", startedAt },
      { taskId: "native", description: "Build", itemId: "item", sourceThreadId: "a", startedAt },
    ]);
  });

  it.each(["subagent", "command_execution"] as const)(
    "preserves %s timing and identity in the summary",
    (type) => {
      const startedAt = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
      const tasks = derivePendingBackgroundWork({
        latestRun,
        providerThreads: [],
        turnItems: [
          {
            type,
            id: "item",
            status: "running",
            title: "Work",
            startedAt,
            monitor: true,
            runId: latestRun.id,
          },
        ],
      });
      expect(tasks).toEqual([
        {
          taskId: "item",
          itemId: "item",
          kind: type === "subagent" ? "subagent" : "monitor",
          runId: latestRun.id,
          description: "Work",
          startedAt,
        },
      ]);
    },
  );

  it("takes each subagent item's instance from its joined owner", () => {
    const owner = ProviderInstanceId.make("claude-owner");
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [],
      turnItems: [
        {
          id: "owned-item",
          owningProviderInstanceId: owner,
          type: "subagent",
          status: "running",
          title: null,
        },
        { id: "unknown-item", type: "subagent", status: "running", title: null },
      ],
    });
    expect(tasks).toEqual([
      { taskId: "owned-item", itemId: "owned-item", kind: "subagent", providerInstanceId: owner },
      { taskId: "unknown-item", itemId: "unknown-item", kind: "subagent" },
    ]);
  });

  it("takes a roster subagent's instance from its owning provider thread", () => {
    const owner = ProviderInstanceId.make("claude-owner");
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [
        {
          id: ProviderThreadId.make("pt-owner"),
          providerInstanceId: owner,
          pendingBackgroundTasks: [
            {
              taskId: "roster-item",
              kind: "subagent",
              providerInstanceId: ProviderInstanceId.make("other"),
            },
          ],
        },
      ],
      turnItems: [],
    });
    expect(tasks).toEqual([{ taskId: "roster-item", kind: "subagent", providerInstanceId: owner }]);
  });

  it("returns empty while the latest run is not settled", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "running" },
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [{ taskId: "bg-1", description: "sleep 20", kind: "command" }],
        },
      ],
      turnItems: [
        {
          id: "item-1" as never,
          type: "command_execution",
          status: "running",
          title: "npm test",
          nativeItemRef: null,
          input: "npm test",
        },
      ],
    });
    expect(tasks).toEqual([]);
  });

  it("does not keep a settled parent waiting for an idle child", () => {
    expect(
      derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [{ id: "idle-child", type: "subagent", status: "idle", title: "Review" }],
      }),
    ).toEqual([]);
  });

  it("returns pending work when the latest run is waiting (post-success, pre-checkpoint)", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "waiting" },
      providerThreads: [{ id: "pt-1" as never }],
      turnItems: [
        {
          id: "item-1" as never,
          type: "command_execution",
          status: "running",
          title: "npm test",
          nativeItemRef: { nativeId: "cmd-1" },
          input: "npm test",
        },
      ],
    });
    expect(tasks).toEqual([
      { taskId: "cmd-1", itemId: "item-1", description: "npm test", kind: "command" },
    ]);
  });

  it("excludes rolled_back items when the latest run is waiting", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-2" as never, ordinal: 2, status: "waiting" },
      providerThreads: [{ id: "pt-1" as never }],
      runs: [
        { id: "run-1" as never, ordinal: 1, status: "rolled_back" },
        { id: "run-2" as never, ordinal: 2, status: "waiting" },
      ],
      turnItems: [
        {
          id: "item-old" as never,
          type: "command_execution",
          status: "running",
          title: "from rolled-back run",
          runId: "run-1",
          nativeItemRef: { nativeId: "cmd-old" },
          input: "sleep 99",
        },
        {
          id: "item-new" as never,
          type: "command_execution",
          status: "running",
          title: "still pending",
          runId: "run-2",
          nativeItemRef: { nativeId: "cmd-new" },
          input: "npm test",
        },
      ],
    });
    expect(tasks).toEqual([
      {
        taskId: "cmd-new",
        itemId: "item-new",
        runId: "run-2",
        description: "still pending",
        kind: "command",
      },
    ]);
  });

  it("includes nonterminal turn items and excludes completed ones", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [{ id: "pt-1" as never }],
      turnItems: [
        {
          id: "item-1" as never,
          type: "command_execution",
          status: "running",
          title: "npm test",
          nativeItemRef: { nativeId: "cmd-1" },
          input: "npm test",
        },
        {
          id: "item-2" as never,
          type: "command_execution",
          status: "completed",
          title: "done",
          nativeItemRef: { nativeId: "cmd-2" },
          input: "echo done",
        },
      ],
    });
    expect(tasks).toEqual([
      { taskId: "cmd-1", itemId: "item-1", description: "npm test", kind: "command" },
    ]);
  });

  it("dedupes roster entries against turn items by native task id", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [
            { taskId: "task-9", description: "Agent review", kind: "background_task" },
          ],
        },
      ],
      turnItems: [
        {
          id: "item-sub" as never,
          type: "subagent",
          status: "running",
          title: "Agent review",
          nativeItemRef: { nativeId: "task-9" },
          prompt: "review the plan",
        },
      ],
    });
    expect(tasks).toEqual([
      {
        taskId: "task-9",
        itemId: "item-sub",
        description: "Agent review",
        kind: "background_task",
      },
    ]);
  });

  it("excludes Grok persistent monitors", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [{ id: "pt-1" as never }],
      turnItems: [
        {
          id: "item-1" as never,
          type: "dynamic_tool",
          status: "running",
          title: "monitor logs",
          nativeItemRef: { nativeId: "mon-1" },
          input: { persistent: true, command: "tail -f" },
        },
        {
          id: "item-2" as never,
          type: "dynamic_tool",
          status: "running",
          title: "finite monitor",
          nativeItemRef: { nativeId: "mon-2" },
          input: { persistent: false, command: "sleep 5" },
        },
      ],
    });
    expect(tasks).toEqual([
      { taskId: "mon-2", itemId: "item-2", description: "finite monitor", kind: "background_task" },
    ]);
  });

  it("returns empty when the latest run is rolled_back even with a nonempty roster", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "rolled_back" },
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [{ taskId: "bg-1", description: "sleep 20", kind: "command" }],
        },
      ],
      turnItems: [
        {
          id: "item-1" as never,
          type: "command_execution",
          status: "running",
          title: "abandoned",
          runId: "run-1",
          nativeItemRef: { nativeId: "cmd-1" },
          input: "sleep 99",
        },
      ],
    });
    expect(tasks).toEqual([]);
  });

  it("does not reclassify an older active run as background work", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-2" as never, ordinal: 2, status: "cancelled" },
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [{ taskId: "provider-task", kind: "background_task" }],
        },
      ],
      runs: [
        { id: "run-1" as never, ordinal: 1, status: "running" },
        { id: "run-2" as never, ordinal: 2, status: "cancelled" },
      ],
      turnItems: [
        {
          id: "item-active" as never,
          type: "command_execution",
          status: "running",
          title: "foreground work",
          runId: "run-1",
          nativeItemRef: { nativeId: "cmd-active" },
          input: "vp check",
        },
      ],
    });

    expect(tasks).toEqual([]);
  });

  it("includes items with a null run id even when runs list has rolled_back rows", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [{ id: "pt-1" as never }],
      runs: [{ id: "run-1" as never, ordinal: 1, status: "rolled_back" }],
      turnItems: [
        {
          id: "item-null-run" as never,
          type: "command_execution",
          status: "running",
          title: "orphan item",
          runId: null,
          nativeItemRef: { nativeId: "cmd-null" },
          input: "echo orphan",
        },
      ],
    });
    expect(tasks).toEqual([
      {
        taskId: "cmd-null",
        itemId: "item-null-run",
        description: "orphan item",
        kind: "command",
      },
    ]);
  });
});

describe("derivePendingBackgroundWork kinds", () => {
  const runStartedAt = DateTime.makeUnsafe("2026-11-14T10:00:00.000Z");

  it("keeps the roster's kinds and names turn items by their type", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [
            { taskId: "bash", kind: "command" },
            { taskId: "tests", kind: "command", awaited: true },
            { taskId: "watch", kind: "monitor" },
            { taskId: "workflow", kind: "background_task" },
            {
              taskId: "followup",
              kind: "subagent",
              description: "Review src/math.ts",
              childThreadId: "thread:child" as never,
            },
          ],
        },
      ],
      turnItems: [
        {
          id: "item-sub" as never,
          type: "subagent",
          status: "running",
          title: "Review src/math.ts",
          nativeItemRef: { nativeId: "sub" },
          childThreadId: "thread:child" as never,
        },
        {
          id: "item-sub-followup" as never,
          type: "subagent",
          status: "waiting",
          title: "Review src/math.ts",
          childThreadId: "thread:child" as never,
        },
        {
          id: "item-sub-other" as never,
          type: "subagent",
          status: "running",
          title: "Review src/math.ts",
          childThreadId: "thread:other" as never,
        },
        {
          id: "item-cmd" as never,
          type: "command_execution",
          status: "running",
          title: null,
          nativeItemRef: { nativeId: "cmd" },
          input: "npm test",
        },
        {
          id: "item-run" as never,
          type: "subagent",
          status: "running",
          title: "vp run check:changed",
          nativeItemRef: null,
          childThreadId: null,
          command: {
            command: "vp run check:changed",
            cwd: "/repo",
            logPath: "/repo/.t3/commands/run.log",
            timeoutMinutes: 30,
          },
          startedAt: runStartedAt,
        },
      ],
    });
    expect(tasks).toEqual([
      { taskId: "bash", kind: "command" },
      { taskId: "tests", kind: "command", awaited: true },
      { taskId: "watch", kind: "monitor" },
      { taskId: "workflow", kind: "background_task" },
      {
        taskId: "followup",
        description: "Review src/math.ts",
        kind: "subagent",
        childThreadId: "thread:child",
      },
      {
        taskId: "item-sub-other",
        itemId: "item-sub-other",
        description: "Review src/math.ts",
        kind: "subagent",
        childThreadId: "thread:other",
      },
      { taskId: "cmd", itemId: "item-cmd", description: "npm test", kind: "command" },
      {
        taskId: "item-run",
        itemId: "item-run",
        description: "vp run check:changed",
        kind: "command",
        awaited: true,
        startedAt: runStartedAt,
      },
    ]);
  });

  it("names the linked environment a delegated task runs in", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [],
      turnItems: [
        {
          id: "item-remote" as never,
          type: "subagent",
          status: "running",
          title: "Build on the Mac",
          nativeItemRef: { nativeId: "remote" },
          childThreadId: null,
          remoteChild: {
            environmentId: "env-mac" as never,
            threadId: "thread-there" as never,
            label: "Mac mini",
          },
        },
      ],
    });
    expect(tasks).toEqual([
      {
        taskId: "remote",
        itemId: "item-remote",
        description: "Build on the Mac",
        kind: "subagent",
        remoteChild: { environmentId: "env-mac", threadId: "thread-there", label: "Mac mini" },
      },
    ]);
  });

  describe("pull request watches", () => {
    const watch = {
      startedAt: "2026-10-05T00:00:00.000Z",
      headSha: null,
      failedChecks: [],
      passed: false,
      passedChecks: [],
      remarksThrough: "2026-10-05T00:00:00.000Z",
      remarkIds: [],
      conflicting: false,
      wakes: 0,
    };
    const link = (
      number: number,
      extra: {
        source?: "agent" | "stack-dismissed";
        watched?: boolean;
        state?: "open" | "closed" | "merged";
      },
    ) => ({
      host: "github.com",
      repository: "acme/app",
      number,
      url: `https://github.com/acme/app/pull/${number}`,
      source: extra.source ?? "agent",
      snapshot: extra.state === undefined ? null : { state: extra.state },
      ...(extra.watched === false ? {} : { watch }),
    });
    const pullRequests = [
      link(1, {}),
      link(2, { watched: false }),
      link(3, { source: "stack-dismissed" }),
      link(4, { state: "merged" }),
      link(5, { state: "closed" }),
    ];

    it("keeps a settled run waiting on each visible watch, as an awaited monitor", () => {
      const tasks = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests,
      });
      expect(tasks).toEqual([
        {
          taskId: "pull-request-watch:github.com/acme/app#1",
          description: "Watching pull request #1",
          kind: "monitor",
          awaited: true,
        },
        {
          taskId: "pull-request-watch:github.com/acme/app#4",
          description: "Watching pull request #4",
          kind: "monitor",
          awaited: true,
        },
        {
          taskId: "pull-request-watch:github.com/acme/app#5",
          description: "Watching pull request #5",
          kind: "monitor",
          awaited: true,
        },
      ]);
      expect(backgroundWorkHoldsCompletion(tasks)).toBe(true);
    });

    it("keeps a thread that never ran waiting on its watch", () => {
      expect(
        derivePendingBackgroundWork({
          latestRun: null,
          providerThreads: [],
          turnItems: [],
          pullRequests,
        }).map((task) => task.taskId),
      ).toEqual([
        "pull-request-watch:github.com/acme/app#1",
        "pull-request-watch:github.com/acme/app#4",
        "pull-request-watch:github.com/acme/app#5",
      ]);
    });

    it("stops a watch whose checks all finished from holding the thread, while still listing it", () => {
      const tasks = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests: [{ ...link(1, {}), watch: { ...watch, passed: true, checksPending: false } }],
      });
      expect(tasks).toEqual([
        {
          taskId: "pull-request-watch:github.com/acme/app#1",
          description: "Watching pull request #1",
          kind: "monitor",
        },
      ]);
      expect(backgroundWorkHoldsCompletion(tasks)).toBe(false);
      // Unlike a monitor that wakes per line, it lets a comment wake's run complete too.
      expect(
        monitorHoldsWakeCompletion({
          latestRunBackgroundWake: true,
          pendingBackgroundTasks: tasks,
        }),
      ).toBe(false);
      expect(
        monitorHoldsWakeCompletion({
          latestRunBackgroundWake: true,
          pendingBackgroundTasks: [...tasks, { taskId: "tail", kind: "monitor" }],
        }),
      ).toBe(true);

      const running = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests: [{ ...link(1, {}), watch: { ...watch, checksPending: true } }],
      });
      expect(backgroundWorkHoldsCompletion(running)).toBe(true);

      // Its watch has yet to wake the agent with the merge, so settling on merge waits for it.
      const merged = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests: [
          {
            ...link(1, { state: "merged" }),
            watch: { ...watch, passed: true, checksPending: false },
          },
        ],
      });
      expect(backgroundWorkHoldsCompletion(merged)).toBe(true);

      const untilMerged = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests: [
          {
            ...link(1, { state: "open" }),
            watch: { ...watch, passed: true, checksPending: false, until: "merged" as const },
          },
        ],
      });
      expect(backgroundWorkHoldsCompletion(untilMerged)).toBe(true);
    });

    it("lists no watch while a run is active", () => {
      expect(
        derivePendingBackgroundWork({
          latestRun: { id: "run-1" as never, ordinal: 1, status: "running" },
          providerThreads: [],
          turnItems: [],
          pullRequests,
        }),
      ).toEqual([]);
    });
  });

  it("derives compact undelivered delegated results separately from executing background work", () => {
    const startedAt = DateTime.makeUnsafe("2026-12-20T12:18:18.201Z");
    const completedFirst = DateTime.makeUnsafe("2026-12-20T12:26:51.210Z");
    const completedSecond = DateTime.makeUnsafe("2026-12-20T12:30:16.500Z");
    const wakeMessageId = "message:wake" as never;
    const subagents = [
      {
        id: "node:rethink" as never,
        runId: "run-1" as never,
        origin: "app_owned" as const,
        status: "completed" as const,
        title: "Worktree queue · first principles",
        childThreadId: "thread:rethink" as never,
        completionDelivery: { state: "claimed" as const, observedByRunId: null },
        completedAt: completedFirst,
        updatedAt: completedFirst,
      },
      {
        id: "node:cmd" as never,
        runId: "run-1" as never,
        origin: "app_owned" as const,
        status: "completed" as const,
        title: "check:changed",
        childThreadId: null,
        command: { command: "vp run check:changed" },
        completionDelivery: { state: "pending" as const, observedByRunId: null },
        completedAt: completedSecond,
        updatedAt: completedSecond,
      },
      {
        id: "node:delivered" as never,
        runId: "run-1" as never,
        origin: "app_owned" as const,
        status: "completed" as const,
        title: "Worktree queue · builder",
        childThreadId: "thread:builder" as never,
        completionDelivery: { state: "delivered" as const, observedByRunId: null },
        completedAt: startedAt,
        updatedAt: startedAt,
      },
      {
        id: "node:native" as never,
        runId: "run-1" as never,
        origin: "provider_native" as const,
        status: "completed" as const,
        title: "Native agent",
        childThreadId: null,
        completionDelivery: { state: "claimed" as const, observedByRunId: null },
        completedAt: startedAt,
        updatedAt: startedAt,
      },
    ];
    const openOwner = {
      id: "run-1" as never,
      status: "completed" as const,
      delegatedCompletion: {
        disposition: "open" as const,
        delivery: { generation: 1, messageId: wakeMessageId, taskIds: ["node:rethink" as never] },
      },
    };

    const summary = deriveUndeliveredDelegatedResults({
      runs: [openOwner, { id: "run-2" as never, status: "completed" }],
      subagents,
    });

    expect(summary).toEqual({
      count: 2,
      counts: { subagent: 1, command: 1 },
      oldestCompletedAt: completedFirst,
      items: [
        {
          taskId: "node:rethink",
          kind: "subagent",
          label: "Worktree queue · first principles",
          childThreadId: "thread:rethink",
          completedAt: completedFirst,
        },
        {
          taskId: "node:cmd",
          kind: "command",
          label: "check:changed",
          completedAt: completedSecond,
        },
      ],
    });
    expect(
      isRunningChildThread({
        archivedAt: null,
        deletedAt: null,
        status: "completed",
        pendingRuntimeRequest: null,
        pendingBackgroundTasks: [],
        undeliveredResults: summary,
      }),
    ).toBe(true);

    // Still retained when a later run is queued (update drain) or rolled back.
    for (const laterStatus of ["queued", "rolled_back"] as const) {
      expect(
        deriveUndeliveredDelegatedResults({
          runs: [openOwner, { id: "run-2" as never, status: laterStatus }],
          subagents,
        }),
      ).toEqual(summary);
    }

    // Once a live wake run is actively delivering the claimed task, only the unreserved pending task remains.
    expect(
      deriveUndeliveredDelegatedResults({
        runs: [
          openOwner,
          { id: "run-3" as never, status: "running", userMessageId: wakeMessageId },
        ],
        subagents,
      }),
    ).toEqual({
      count: 1,
      counts: { subagent: 0, command: 1 },
      oldestCompletedAt: completedSecond,
      items: [
        {
          taskId: "node:cmd",
          kind: "command",
          label: "check:changed",
          completedAt: completedSecond,
        },
      ],
    });

    // Caps the sample while preserving exact per-kind totals and capping remoteChild labels.
    const many = [
      ...Array.from({ length: UNDELIVERED_RESULTS_SAMPLE_LIMIT }, (_, index) => ({
        id: `node:many-${index}` as never,
        runId: "run-1" as never,
        origin: "app_owned" as const,
        status: "completed" as const,
        title: `Task ${index}`,
        childThreadId: `thread:many-${index}` as never,
        ...(index === 0
          ? {
              remoteChild: {
                environmentId: "env:remote" as never,
                threadId: "thread:remote" as never,
                label: "r".repeat(20_000),
              },
            }
          : {}),
        completionDelivery: { state: "pending" as const, observedByRunId: null },
        completedAt: DateTime.add(completedFirst, { seconds: index }),
        updatedAt: DateTime.add(completedFirst, { seconds: index }),
      })),
      {
        id: "node:many-cmd" as never,
        runId: "run-1" as never,
        origin: "app_owned" as const,
        status: "completed" as const,
        title: "vp test",
        childThreadId: null,
        command: { command: "vp test" },
        completionDelivery: { state: "pending" as const, observedByRunId: null },
        completedAt: DateTime.add(completedFirst, { seconds: UNDELIVERED_RESULTS_SAMPLE_LIMIT }),
        updatedAt: DateTime.add(completedFirst, { seconds: UNDELIVERED_RESULTS_SAMPLE_LIMIT }),
      },
    ];
    const capped = deriveUndeliveredDelegatedResults({ runs: [openOwner], subagents: many });
    expect(capped?.count).toBe(UNDELIVERED_RESULTS_SAMPLE_LIMIT + 1);
    expect(capped?.counts).toEqual({ subagent: UNDELIVERED_RESULTS_SAMPLE_LIMIT, command: 1 });
    expect(capped?.items).toHaveLength(UNDELIVERED_RESULTS_SAMPLE_LIMIT);
    expect(capped?.items[0]?.remoteChild?.label.length).toBe(200);

    // Excluded once the owning run's cohort is stopped or disposed, or the owner run rolled back.
    for (const owner of [
      {
        id: "run-1" as never,
        status: "completed" as const,
        delegatedCompletion: { disposition: "stopped" as const },
      },
      {
        id: "run-1" as never,
        status: "completed" as const,
        delegatedCompletion: { disposition: "disposed" as const },
      },
      { id: "run-1" as never, status: "rolled_back" as const },
    ]) {
      expect(
        deriveUndeliveredDelegatedResults({
          runs: [owner, { id: "run-2" as never, status: "completed" }],
          subagents,
        }),
      ).toBeUndefined();
    }
  });
});

describe("threadWorkMayContinue", () => {
  const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
  const ended = {
    archivedAt: null,
    deletedAt: null,
    status: "completed",
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
  } as const;
  const failed = { ...ended, status: "failed" } as const;
  const running = {
    origin: "app_owned",
    status: "running",
    updatedAt: DateTime.makeUnsafe(nowMs - 60 * 60 * 1_000),
  } as const;
  const landed = (minutesAgo: number) =>
    ({
      ...running,
      status: "completed",
      completionDelivery: { state: "pending", observedByRunId: null },
      updatedAt: DateTime.makeUnsafe(nowMs - minutesAgo * 60 * 1_000),
    }) as const;

  it.each([
    ["an ended run", ended, [], false],
    ["a running run", { ...ended, status: "running" }, [], true],
    ["an ended run with a running task", ended, [running], true],
    ["a failed run with a running task", failed, [running], true],
    [
      "a failed run with a subagent inside its provider's session",
      { ...failed, pendingBackgroundTasks: [{ kind: "subagent" }] },
      [{ ...running, origin: "provider_native" }],
      false,
    ],
    [
      "an ended run with a subagent inside its provider's session",
      { ...ended, pendingBackgroundTasks: [{ kind: "subagent" }] },
      [{ ...running, origin: "provider_native" }],
      true,
    ],
    ["an ended run whose result is on its way", ended, [landed(1)], true],
    ["a failed run whose result is on its way", failed, [landed(1)], true],
    ["a result that never arrived", ended, [landed(11)], false],
    [
      "a card left for the user",
      { ...ended, pendingRuntimeRequest: { kind: "user_input", blocking: true } },
      [],
      false,
    ],
    [
      "a pull request watch",
      { ...ended, pendingBackgroundTasks: [{ kind: "monitor", awaited: true }] },
      [],
      false,
    ],
    [
      "an archived chat with a running task",
      { ...ended, archivedAt: "2026-12-22T00:00:00.000Z" },
      [running],
      false,
    ],
  ] as const)("%s", (_name, thread, tasks, expected) => {
    expect(threadWorkMayContinue(thread, tasks, nowMs)).toBe(expected);
  });
});
