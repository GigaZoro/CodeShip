import { EnvironmentId, type ScheduledTask } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyHeldPinOrder,
  collectPinnedTasks,
  failedScheduledTaskCount,
  formatLastRunAgo,
  formatNextRunCountdown,
  formatNextRunIn,
  formatScheduledTaskRunTime,
  groupPinnedTasks,
  pinnedTaskGroupPrimary,
  holdPinOrder,
  intervalWaitProgress,
  pinnedTaskGroupLead,
  pinnedTaskGroupRowStatus,
  pinnedTaskRowStatus,
  planPinnedTaskGroupMove,
  pinnedTaskStatusLabel,
  resolvePinnedTaskStatus,
  resolveScheduledTaskPlacement,
  sharedScheduledTaskPlacement,
  scheduledTaskHiddenThreadKeys,
  scheduledTasksForThread,
  type HeldPinOrder,
  type PinnedTaskCopyState,
  type PinnedTaskEntry,
} from "./scheduledTaskPins.ts";

describe("resolvePinnedTaskStatus", () => {
  it.each([
    {
      name: "a dispatch in flight beats the previous run's thread",
      task: { enabled: true, lastRunStatus: "running" as const },
      thread: { status: "failed" as const, runtimeStatus: "failed" },
      expected: "starting",
    },
    {
      name: "a run thread still working",
      task: { enabled: true, lastRunStatus: "succeeded" as const },
      thread: { status: "working" as const, runtimeStatus: "running" },
      expected: "working",
    },
    {
      name: "a run blocked on another thread is still working",
      task: { enabled: true, lastRunStatus: "succeeded" as const },
      thread: { status: "waiting" as const, runtimeStatus: "running" },
      expected: "working",
    },
    {
      name: "a finished turn whose session idles",
      task: { enabled: true, lastRunStatus: "succeeded" as const },
      thread: { status: "waiting" as const, runtimeStatus: "idle" },
      expected: "idle",
    },
    {
      name: "a run waiting on approval",
      task: { enabled: false, lastRunStatus: "succeeded" as const },
      thread: { status: "approval" as const, runtimeStatus: "running" },
      expected: "approval",
    },
    {
      name: "a failed dispatch with no thread",
      task: { enabled: true, lastRunStatus: "failed" as const },
      thread: null,
      expected: "failed",
    },
    {
      name: "a failed run thread",
      task: { enabled: true, lastRunStatus: "succeeded" as const },
      thread: { status: "failed" as const, runtimeStatus: "failed" },
      expected: "failed",
    },
    {
      name: "a run stopped on a usage limit reads Limited, as its thread row does",
      task: { enabled: true, lastRunStatus: "succeeded" as const },
      thread: { status: "limited" as const, runtimeStatus: "failed" },
      expected: "limited",
    },
    {
      name: "a guest waiting on the run thread",
      task: { enabled: true, lastRunStatus: "succeeded" as const },
      thread: { status: "request" as const, runtimeStatus: "completed" },
      expected: "request",
    },
    {
      name: "a paused task between runs",
      task: { enabled: false, lastRunStatus: "succeeded" as const },
      thread: null,
      expected: "paused",
    },
    {
      name: "a task a policy refuses never reads as healthy",
      task: { enabled: true, lastRunStatus: "never" as const, blockedByPolicy: "No webhooks" },
      thread: null,
      expected: "blocked",
    },
    {
      name: "a task whose run condition keeps failing",
      task: {
        enabled: true,
        lastRunStatus: "succeeded" as const,
        failingCheck: { at: "2026-11-02T10:00:00.000Z" } as never,
      },
      thread: null,
      expected: "check",
    },
    {
      name: "pausing a failing check counts as dealing with it",
      task: {
        enabled: false,
        lastRunStatus: "succeeded" as const,
        failingCheck: { at: "2026-11-02T10:00:00.000Z" } as never,
      },
      thread: null,
      expected: "paused",
    },
  ])("$name", ({ task, thread, expected }) => {
    expect(resolvePinnedTaskStatus(task, thread)).toBe(expected);
  });
});

describe("formatNextRunCountdown and formatNextRunIn", () => {
  const now = Date.parse("2026-11-02T10:00:00.000Z");
  it.each([
    { at: "2026-11-02T09:59:00.000Z", expected: "due now", short: "due now" },
    { at: "2026-11-02T10:00:00.400Z", expected: "next in 0:01", short: "in 0:01" },
    { at: "2026-11-02T10:04:05.000Z", expected: "next in 4:05", short: "in 4:05" },
    { at: "2026-11-02T11:00:00.000Z", expected: "next in 1h", short: "in 1h" },
    { at: "2026-11-02T12:30:00.000Z", expected: "next in 2h 30m", short: "in 2h 30m" },
    { at: "2026-11-05T10:00:00.000Z", expected: "next in 3d", short: "in 3d" },
    { at: "not a date", expected: "", short: "" },
  ])("$at reads $expected", ({ at, expected, short }) => {
    expect([formatNextRunCountdown(at, now), formatNextRunIn(at, now)]).toEqual([expected, short]);
  });
});

describe("formatLastRunAgo", () => {
  const now = Date.parse("2026-11-02T10:00:00.000Z");
  it.each([
    { at: "2026-11-02T10:00:30.000Z", expected: "last run just now" },
    { at: "2026-11-02T09:59:30.000Z", expected: "last run just now" },
    { at: "2026-11-02T09:48:00.000Z", expected: "last run 12m ago" },
    { at: "2026-11-02T06:30:00.000Z", expected: "last run 3h ago" },
    { at: "2026-10-31T09:00:00.000Z", expected: "last run 2d ago" },
    { at: "not a date", expected: "" },
  ])("$at reads $expected", ({ at, expected }) => {
    expect(formatLastRunAgo(at, now)).toBe(expected);
  });
});

describe("intervalWaitProgress", () => {
  const now = Date.parse("2026-11-02T10:00:00.000Z");
  const every5Min = { type: "interval" as const, everyMs: 300_000 };
  it.each([
    { nextRunAt: "2026-11-02T10:05:00.000Z", expected: 0 },
    { nextRunAt: "2026-11-02T10:01:00.000Z", expected: 0.8 },
    { nextRunAt: "2026-11-02T09:59:00.000Z", expected: 1 },
    // A client clock behind the server's must not draw a negative bar.
    { nextRunAt: "2026-11-02T10:20:00.000Z", expected: 0 },
  ])("is $expected when the next run is at $nextRunAt", ({ nextRunAt, expected }) => {
    expect(intervalWaitProgress({ schedule: every5Min, nextRunAt }, now)).toBeCloseTo(expected);
  });

  it("has no bar for schedules without a fixed interval", () => {
    expect(
      intervalWaitProgress(
        {
          schedule: { type: "fixed_time", timeOfDay: "09:00" },
          nextRunAt: "2026-11-03T09:00:00.000Z",
        },
        now,
      ),
    ).toBeNull();
  });
});

describe("pinnedTaskStatusLabel", () => {
  const next = "2026-11-13T15:00:00.000Z";
  const last = "2026-11-13T09:00:00.000Z";
  const skippedAt = "2026-11-13T12:00:00.000Z";
  const at = formatScheduledTaskRunTime;
  it.each([
    {
      name: "a working task speaks its run, next run and skip reason",
      status: "working" as const,
      task: {
        enabled: true,
        nextRunAt: next,
        lastRunAt: last,
        lastNoWorkSkip: { at: skippedAt, scheduledFor: null, reason: "No open PRs" },
      },
      expected: `Working, Next run ${at(next)}, Skipped ${at(skippedAt)}: No open PRs`,
    },
    {
      name: "an idle task speaks a skip without a reason",
      status: "idle" as const,
      task: {
        enabled: true,
        nextRunAt: next,
        lastRunAt: last,
        lastNoWorkSkip: { at: skippedAt, scheduledFor: null, reason: null },
      },
      expected: `Next run ${at(next)}, Skipped ${at(skippedAt)}`,
    },
    {
      name: "a paused task speaks its last run, not the next one",
      status: "paused" as const,
      task: { enabled: false, nextRunAt: next, lastRunAt: last, lastNoWorkSkip: null },
      expected: `Paused, Last run ${at(last)}`,
    },
    {
      name: "a skip the last run came after is not spoken",
      status: "failed" as const,
      task: {
        enabled: true,
        nextRunAt: null,
        lastRunAt: last,
        lastNoWorkSkip: { at: "2026-11-13T08:00:00.000Z", scheduledFor: null, reason: "Quiet" },
      },
      expected: `Failed, Last run ${at(last)}`,
    },
    {
      name: "an idle task that never ran and has no next run speaks nothing",
      status: "idle" as const,
      task: { enabled: true, nextRunAt: null, lastRunAt: null, lastNoWorkSkip: null },
      expected: null,
    },
  ])("$name", ({ status, task, expected }) => {
    expect(pinnedTaskStatusLabel(pinnedTaskRowStatus(task, status))).toBe(expected);
  });
});

describe("resolveScheduledTaskPlacement", () => {
  it.each([
    {
      name: "a stored placement",
      task: { placement: "none" as const, pinnedAt: "x" },
      expected: "none",
    },
    {
      name: "a pinned task from a server without placements",
      task: { pinnedAt: "x" },
      expected: "pinned",
    },
    {
      name: "an unpinned task from a server without placements",
      task: { pinnedAt: null },
      expected: "chat",
    },
    { name: "a task from a server without pinning", task: {}, expected: "chat" },
  ])("$name resolves to $expected", ({ task, expected }) => {
    expect(resolveScheduledTaskPlacement(task)).toBe(expected);
  });

  it("reports one placement for copies that agree and none for copies that differ", () => {
    expect(sharedScheduledTaskPlacement([{ placement: "pinned" }, { pinnedAt: "x" }])).toBe(
      "pinned",
    );
    expect(sharedScheduledTaskPlacement([{ placement: "pinned" }, { placement: "none" }])).toBe(
      null,
    );
  });
});

const placedTask = (
  id: string,
  fields: {
    placement?: string;
    pinnedAt?: string | null;
    threadId?: string | null;
    lastRunThreadId?: string | null;
  },
) => ({ id, ...fields }) as unknown as ScheduledTask;

describe("collectPinnedTasks", () => {
  it("lists only pinned tasks across environments, oldest pin first", () => {
    const laptop = EnvironmentId.make("laptop");
    const server = EnvironmentId.make("server");
    const tasks = new Map([
      [
        laptop,
        [
          placedTask("deploy", { placement: "pinned", pinnedAt: "2026-11-02T10:05:00.000Z" }),
          placedTask("lint", { placement: "chat", pinnedAt: null }),
          placedTask("quiet", { placement: "none", pinnedAt: null }),
        ],
      ],
      [
        server,
        [
          placedTask("ci", { placement: "pinned", pinnedAt: "2026-11-02T10:00:00.000Z" }),
          placedTask("old", { pinnedAt: "2026-11-02T10:10:00.000Z" }),
          placedTask("legacy", {}),
        ],
      ],
    ]);

    const pinned = groupPinnedTasks(
      collectPinnedTasks([laptop, server], (id) => tasks.get(id) ?? []),
    );

    expect(pinned.map((group) => group.key)).toEqual(["server:ci", "laptop:deploy", "server:old"]);
  });

  it("puts tasks moved by hand first, in their order, then the rest by pin time", () => {
    const task = (id: string, pinnedAt: string, pinOrderKey: string | null) =>
      ({ id, pinnedAt, pinOrderKey }) as unknown as ScheduledTask;
    const laptop = EnvironmentId.make("laptop");
    const server = EnvironmentId.make("server");
    const tasks = new Map([
      [
        laptop,
        [
          task("deploy", "2026-11-02T10:00:00.000Z", "t"),
          task("new", "2026-11-02T09:00:00.000Z", null),
        ],
      ],
      [
        server,
        [
          task("ci", "2026-11-02T11:00:00.000Z", "m"),
          task("old", "2026-11-02T08:00:00.000Z", null),
        ],
      ],
    ]);

    const pinned = groupPinnedTasks(
      collectPinnedTasks([laptop, server], (id) => tasks.get(id) ?? []),
    );

    expect(pinned.map((group) => group.key)).toEqual([
      "server:ci",
      "laptop:deploy",
      "server:old",
      "laptop:new",
    ]);
  });
});

describe("applyHeldPinOrder", () => {
  const environmentId = EnvironmentId.make("laptop");
  const entry = (
    id: string,
    pinOrderKey: string | null,
    pinnedAt = "2026-11-02T10:00:00.000Z",
  ) => ({
    environmentId,
    task: { id, pinnedAt, pinOrderKey } as unknown as ScheduledTask,
  });
  const order = (pinned: ReadonlyArray<ReturnType<typeof entry>>, held: HeldPinOrder) =>
    groupPinnedTasks(applyHeldPinOrder(pinned, held)).map(({ copies }) => copies[0]!.task.id);
  const sent = [entry("a", "c"), entry("b", "m")];
  const at = "2026-11-02T11:00:00.000Z";
  // The client moved b above a.
  const held = holdPinOrder(
    sent,
    null,
    [{ environmentId, id: sent[1]!.task.id, orderKey: "b" }],
    at,
  );

  it.each([
    { name: "before the server answers", server: sent, expected: ["b", "a"] },
    {
      name: "once the server has the key",
      server: [entry("a", "c"), entry("b", "b")],
      expected: ["b", "a"],
    },
    {
      name: "after another client moves it",
      server: [entry("a", "c"), entry("b", "x")],
      expected: ["a", "b"],
    },
    {
      name: "after it is unpinned and pinned again",
      server: [entry("a", "c"), entry("b", null, "2026-11-03T10:00:00.000Z")],
      expected: ["a", "b"],
    },
  ])("$name", ({ server, expected }) => {
    expect(order(server, held)).toEqual(expected);
  });

  it("keeps an earlier move while a second one is in flight", () => {
    const again = holdPinOrder(
      sent,
      held,
      [{ environmentId, id: sent[0]!.task.id, orderKey: "an" }],
      at,
    );
    expect(order(sent, again)).toEqual(["a", "b"]);
    // The first move lands before the second.
    expect(order([entry("a", "c"), entry("b", "b")], again)).toEqual(["a", "b"]);
  });
});

describe("scheduledTaskHiddenThreadKeys", () => {
  it("holds the bound or latest run thread of tasks placed nowhere, kept while unchanged", () => {
    const laptop = EnvironmentId.make("laptop");
    const tasks = [
      placedTask("bound", { placement: "none", threadId: "t1", lastRunThreadId: "t0" }),
      placedTask("fresh", { placement: "none", threadId: null, lastRunThreadId: "t2" }),
      placedTask("unrun", { placement: "none", threadId: null, lastRunThreadId: null }),
      placedTask("chat", { placement: "chat", threadId: "t3" }),
      placedTask("pinned", { placement: "pinned", threadId: "t4" }),
    ];

    const hidden = scheduledTaskHiddenThreadKeys([laptop], () => tasks, new Set());

    expect([...hidden].sort()).toEqual(["laptop:t1", "laptop:t2"]);
    expect(scheduledTaskHiddenThreadKeys([laptop], () => tasks, hidden)).toBe(hidden);
  });
});

describe("scheduledTasksForThread", () => {
  const every = { type: "interval" as const, everyMs: 3_600_000 };
  const once = { type: "once" as const, runAt: "2026-11-03T09:00:00.000Z" };
  it.each([
    {
      name: "a task bound to the thread",
      task: { threadId: "t1", lastRunThreadId: null, schedule: every, nextRunAt: null },
      expected: true,
    },
    {
      name: "a fresh-thread task's latest run",
      task: { threadId: null, lastRunThreadId: "t1", schedule: every, nextRunAt: null },
      expected: true,
    },
    {
      name: "a task rebound elsewhere after running here",
      task: { threadId: "t2", lastRunThreadId: "t1", schedule: every, nextRunAt: null },
      expected: false,
    },
    {
      name: "a one-time task still to run",
      task: { threadId: "t1", schedule: once, nextRunAt: "2026-11-03T09:00:00.000Z" },
      expected: true,
    },
    {
      name: "a one-time task that already ran",
      task: { threadId: null, lastRunThreadId: "t1", schedule: once, nextRunAt: null },
      expected: false,
    },
  ])("$name", ({ task, expected }) => {
    expect(scheduledTasksForThread([task as unknown as ScheduledTask], "t1")).toHaveLength(
      expected ? 1 : 0,
    );
  });
});

describe("failedScheduledTaskCount", () => {
  const task = (id: string, lastRunStatus: ScheduledTask["lastRunStatus"], enabled = true) =>
    ({ id, enabled, lastRunStatus }) as unknown as ScheduledTask;

  it("counts enabled tasks whose latest run failed, a shared task once and look-alikes apart", () => {
    const shared = { ...task("shared", "failed"), shared: {} } as ScheduledTask;
    expect(
      failedScheduledTaskCount([
        {
          environmentId: EnvironmentId.make("laptop"),
          tasks: [
            shared,
            task("recovered", "succeeded"),
            task("paused", "failed", false),
            task("local", "failed"),
          ],
        },
        {
          environmentId: EnvironmentId.make("server"),
          tasks: [shared, task("rerunning", "running"), task("local", "failed")],
        },
      ]),
    ).toBe(3);
  });
});

describe("groupPinnedTasks", () => {
  const laptop = EnvironmentId.make("laptop");
  const server = EnvironmentId.make("server");
  const copy = (
    environmentId: EnvironmentId,
    id: string,
    fields: Partial<Record<"shared" | "pinOrderKey" | "pinOrderedAt" | "pinnedAt", unknown>> = {},
  ): PinnedTaskEntry => ({
    environmentId,
    task: { id, pinnedAt: "2026-11-02T10:00:00.000Z", ...fields } as unknown as ScheduledTask,
  });

  it("gives a shared task one row and keeps same-id local tasks apart", () => {
    const groups = groupPinnedTasks([
      copy(laptop, "shared", { shared: {} }),
      copy(laptop, "local"),
      copy(server, "shared", { shared: {} }),
      copy(server, "local"),
    ]);
    expect(groups.map(({ key, copies }) => [key, copies.length])).toEqual([
      ["laptop:local", 1],
      ["server:local", 1],
      ["shared:shared", 2],
    ]);
  });

  it("sends a row's changes to the copy with the newest shared revision", () => {
    const revision = (at: string, environmentId: EnvironmentId) => ({
      shared: { revision: { at, environmentId } },
    });
    const older = copy(laptop, "a", revision("2026-11-02T09:00:00.000Z", laptop));
    const newer = copy(server, "a", revision("2026-11-02T10:00:00.000Z", laptop));
    expect(pinnedTaskGroupPrimary([older, newer])).toBe(newer);
    expect(pinnedTaskGroupPrimary([newer, older])).toBe(newer);
  });

  it("places a row by its most recently moved copy, so a stale machine does not hold it", () => {
    const groups = groupPinnedTasks([
      copy(laptop, "a", { shared: {}, pinOrderKey: "m", pinOrderedAt: "2026-11-02T12:00:00.000Z" }),
      // The server was offline during the move and kept its old key.
      copy(server, "a", { shared: {}, pinOrderKey: "z", pinOrderedAt: "2026-11-01T12:00:00.000Z" }),
      copy(laptop, "b", { pinOrderKey: "t" }),
    ]);
    expect(groups.map(({ key }) => key)).toEqual(["shared:a", "laptop:b"]);
  });

  it("restamps a copy that already holds the new key, so the newer stale key stops winning", () => {
    const groups = groupPinnedTasks([
      // The laptop kept an old key that happens to be the one the move computes.
      copy(laptop, "a", { shared: {}, pinOrderKey: "j", pinOrderedAt: "2026-11-01T00:00:00.000Z" }),
      copy(server, "a", {
        shared: {},
        pinOrderKey: "zz",
        pinOrderedAt: "2026-11-02T00:00:00.000Z",
      }),
      copy(laptop, "b", { pinOrderKey: "rj" }),
    ]);
    const assignments = planPinnedTaskGroupMove({
      groups,
      visibleOrder: ["shared:a", "laptop:b"],
      movedKey: "shared:a",
    });
    expect(assignments).toEqual([
      { environmentId: laptop, id: "a", orderKey: "j" },
      { environmentId: server, id: "a", orderKey: "j" },
    ]);
  });

  it("writes a move to every copy of the moved row", () => {
    const groups = groupPinnedTasks([
      copy(laptop, "a", { shared: {}, pinOrderKey: "c" }),
      copy(server, "a", { shared: {}, pinOrderKey: "c" }),
      copy(laptop, "b", { pinOrderKey: "m" }),
    ]);
    const assignments = planPinnedTaskGroupMove({
      groups,
      visibleOrder: ["shared:a", "laptop:b"].reverse(),
      movedKey: "laptop:b",
    });
    expect(assignments.map(({ environmentId, id }) => `${environmentId}:${id}`)).toEqual([
      "laptop:b",
    ]);
    const moved = planPinnedTaskGroupMove({
      groups,
      visibleOrder: ["laptop:b", "shared:a"],
      movedKey: "shared:a",
    });
    expect(moved.map(({ environmentId, id }) => `${environmentId}:${id}`)).toEqual([
      "laptop:a",
      "server:a",
    ]);
  });
});

describe("pinnedTaskGroupRowStatus", () => {
  const state = (
    machineLabel: string,
    status: PinnedTaskCopyState["status"],
    fields: Partial<ScheduledTask> = {},
  ): PinnedTaskCopyState => ({
    environmentId: EnvironmentId.make(machineLabel),
    machineLabel,
    status,
    task: {
      enabled: status !== "paused",
      nextRunAt: null,
      lastRunAt: null,
      lastNoWorkSkip: null,
      ...fields,
    } as ScheduledTask,
  });

  it.each([
    { name: "every copy agrees", copies: ["paused", "paused"], text: "Paused" },
    { name: "one machine differs", copies: ["failed", "idle", "idle"], text: "Failed on m0" },
    { name: "several differ", copies: ["failed", "failed", "idle"], text: "Failed 2/3" },
    {
      name: "the most pressing state leads",
      copies: ["working", "approval", "failed"],
      text: "Approval on m1",
    },
    { name: "all healthy shows no state", copies: ["idle", "idle"], text: null },
  ] as const)("$name", ({ copies, text }) => {
    const status = pinnedTaskGroupRowStatus(
      copies.map((value, index) => state(`m${index}`, value)),
    );
    expect(status.run?.text ?? null).toBe(text);
  });

  it("shows the soonest next run and hides a skip another machine's run answered", () => {
    const status = pinnedTaskGroupRowStatus([
      state("mac", "idle", {
        nextRunAt: "2026-11-02T13:00:00.000Z",
        lastNoWorkSkip: { at: "2026-11-02T10:00:00.000Z" } as never,
      }),
      state("vps", "idle", {
        nextRunAt: "2026-11-02T12:00:00.000Z",
        lastRunAt: "2026-11-02T10:01:00.000Z",
      }),
    ]);
    expect([status.timing?.at, status.skipped]).toEqual(["2026-11-02T12:00:00.000Z", null]);
  });

  it("opens the most pressing copy, else the one that ran last", () => {
    expect(pinnedTaskGroupLead([state("mac", "idle"), state("vps", "failed")]).machineLabel).toBe(
      "vps",
    );
    expect(
      pinnedTaskGroupLead([
        state("mac", "idle", { lastRunAt: "2026-11-02T11:00:00.000Z" }),
        state("vps", "paused", { lastRunAt: "2026-11-02T10:00:00.000Z" }),
      ]).machineLabel,
    ).toBe("mac");
  });
});
