import { taskHealthSummary } from "./scheduledTaskPins.ts";
import { ScheduledTaskRunSkipReason, ScheduledTaskRunOutcome } from "@t3tools/contracts";
import type { ScheduledTask } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isFailingScheduledTask,
  scheduledTaskHealth,
  allScheduledTasksUp,
  orderByMostUrgentTask,
  scheduledTaskAttentionRank,
  sortTasksForAttention,
} from "./scheduledTaskAttention.ts";

type AttentionTask = Pick<
  ScheduledTask,
  | "enabled"
  | "lastRunStatus"
  | "lastOccurrenceSkippedWithError"
  | "lastActualRunFailed"
  | "nextRunAt"
>;
const healthy: AttentionTask = {
  enabled: true,
  lastRunStatus: "succeeded",
  nextRunAt: null,
};
const soon = { ...healthy, nextRunAt: "2026-12-06T09:00:00Z" };
const later = { ...healthy, nextRunAt: "2026-12-06T10:00:00Z" };
const failed = { ...healthy, lastRunStatus: "failed" } as const;

describe("sortTasksForAttention", () => {
  it.each<[string, AttentionTask[], AttentionTask[]]>([
    [
      "failure before an error skip",
      [failed],
      [{ ...healthy, lastOccurrenceSkippedWithError: true }],
    ],
    [
      "an error skip before running",
      [{ ...healthy, lastOccurrenceSkippedWithError: true }],
      [{ ...healthy, lastRunStatus: "running" }],
    ],
    ["running before upcoming", [{ ...healthy, lastRunStatus: "running" }], [soon]],
    ["the next run soonest", [soon], [later]],
    ["actual upcoming work before a routine skip without a next time", [later], [healthy]],
    ["enabled before paused", [healthy], [{ ...soon, enabled: false }]],
    ["failure on any shared copy before a healthy row", [healthy, healthy, failed], [soon]],
  ])("orders %s", (_label, first, second) => {
    const rows = [second, first];
    expect(sortTasksForAttention(rows, (row) => row)).toEqual([first, second]);
    expect(rows).toEqual([second, first]);
  });

  // An error skip writes "failed" onto the row, so only the server knows whether a real run failed.
  it.each<[string, AttentionTask, boolean, number]>([
    [
      "a failed run then an error skip",
      {
        ...healthy,
        lastRunStatus: "failed",
        lastOccurrenceSkippedWithError: true,
        lastActualRunFailed: true,
      },
      true,
      0,
    ],
    [
      "a successful run then an error skip",
      {
        ...healthy,
        lastRunStatus: "failed",
        lastOccurrenceSkippedWithError: true,
        lastActualRunFailed: false,
      },
      false,
      1,
    ],
    ["a failed run from a server without the field", failed, true, 0],
  ])("ranks %s", (_label, task, failing, rank) => {
    expect(isFailingScheduledTask(task)).toBe(failing);
    expect(scheduledTaskAttentionRank(task)).toBe(rank);
  });

  it("keeps input order for equal ranks without a next run", () => {
    const rows = [{ ...healthy }, { ...healthy }];
    expect(sortTasksForAttention(rows, (row) => [row])[0]).toBe(rows[0]);
  });
});

describe("orderByMostUrgentTask", () => {
  const folder = (name: string, ...tasks: AttentionTask[]) => ({ name, tasks });
  const order = (folders: ReturnType<typeof folder>[]) =>
    orderByMostUrgentTask(folders, (entry) => entry.tasks).map((entry) => entry.name);

  it("puts a folder with a failing task first, however many healthy tasks it holds", () => {
    expect(
      order([
        folder("Alpha", soon, soon),
        folder("Beta", later, failed),
        folder("Gamma", failed),
        folder("Delta", { ...healthy, enabled: false }),
      ]),
    ).toEqual(["Beta", "Gamma", "Alpha", "Delta"]);
  });

  it("keeps the folder order among equals, whatever their next runs are", () => {
    expect(order([folder("Alpha", later), folder("Beta", soon), folder("Gamma", soon)])).toEqual([
      "Alpha",
      "Beta",
      "Gamma",
    ]);
  });

  it("puts an empty folder after folders that hold tasks of any rank", () => {
    expect(order([folder("Empty"), folder("Paused", { ...healthy, enabled: false })])).toEqual([
      "Paused",
      "Empty",
    ]);
  });
});

describe("scheduledTaskHealth", () => {
  const at = "2026-12-01T10:00:00.000Z";
  const now = Date.parse(at);
  const old = "2026-12-01T08:00:00.000Z";
  const task = {
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    createdAt: old,
    lastRunStatus: "failed",
    lastRunAt: old,
  } as const;

  it("announces the most urgent copy and its ten recent outcomes in reading order", () => {
    const summary = taskHealthSummary(
      [
        { ...task, enabled: false },
        {
          ...task,
          lastRunAt: at,
          runSummary: {
            latestAt: at,
            lastSucceededAt: old,
            lastWorkedAt: old,
            outcomes: ["failed", ...Array(9).fill("completed"), "skipped"],
          },
        },
      ],
      now,
    );
    expect(summary.state).toBe("Down");
    expect(summary.outcomes.map((item) => item.symbol).join("")).toBe("✓✓✓✓✓✓✓✓✓×");
    expect(summary.accessibilityLabel).toContain("completed, failed");
    expect(summary.accessibilityLabel).not.toContain("skipped");
  });

  it("does not label a failed turn as worked when a linked server only sent dispatch history", () => {
    const runSummary = { latestAt: at, lastSucceededAt: at, outcomes: ["succeeded"] };
    expect(scheduledTaskHealth({ ...task, lastRunAt: at, runSummary }, now)).toEqual({
      state: "down",
      lastWorkedAt: null,
      outcomes: ["failed"],
    });
  });

  it("keeps a dispatch-only task visible on older machines with or without history", () => {
    const runSummary = { latestAt: at, lastSucceededAt: at, outcomes: ["succeeded"] };
    const dispatched = { ...task, lastRunAt: at, lastRunStatus: "succeeded" as const };
    for (const row of [dispatched, { ...dispatched, runSummary }]) {
      expect(scheduledTaskHealth(row, now)).toEqual({
        state: "unknown",
        lastWorkedAt: null,
        outcomes: ["succeeded"],
      });
      expect(allScheduledTasksUp([row], now)).toBe(false);
    }
  });

  it("shows a recovered occurrence even while an older task record still says failed", () => {
    const runSummary = {
      latestAt: at,
      lastSucceededAt: at,
      lastWorkedAt: at,
      outcomes: ["completed"],
    };
    expect(scheduledTaskHealth({ ...task, lastRunAt: at, runSummary }, now)).toEqual({
      state: "up",
      lastWorkedAt: at,
      outcomes: ["completed"],
    });
  });

  it("keeps unconfirmed work visible without counting it as a failure", () => {
    const runSummary = {
      latestAt: at,
      lastSucceededAt: at,
      lastWorkedAt: old,
      outcomes: ["unknown"],
    };
    expect(scheduledTaskHealth({ ...task, lastRunAt: at, runSummary }, now)).toEqual({
      state: "unknown",
      lastWorkedAt: old,
      outcomes: ["unknown"],
    });
  });

  it.each(ScheduledTaskRunSkipReason.literals)(
    "counts %s as a heartbeat, never a failure or work",
    (reason) => {
      const occurrence = { startedAt: at, outcome: "skipped", skipReason: reason };
      const runSummary = {
        latestAt: occurrence.startedAt,
        lastSucceededAt: old,
        lastWorkedAt: old,
        outcomes: [occurrence.outcome],
      };
      expect(scheduledTaskHealth({ ...task, runSummary }, now)).toEqual({
        state: "up",
        lastWorkedAt: old,
        outcomes: ["skipped"],
      });
    },
  );

  it.each(ScheduledTaskRunOutcome.literals)("reads the latest %s from history", (outcome) => {
    const runSummary = {
      latestAt: at,
      lastSucceededAt: outcome === "succeeded" ? at : null,
      outcomes: [outcome],
    };
    expect(scheduledTaskHealth({ ...task, runSummary }, now)).toEqual({
      state: outcome === "failed" ? "down" : outcome === "succeeded" ? "unknown" : "up",
      lastWorkedAt: null,
      outcomes: [outcome],
    });
  });

  const confirmed = {
    latestAt: old,
    lastSucceededAt: old,
    lastWorkedAt: old,
    outcomes: ["completed"],
  };

  it("keeps empty and mixed groups open and never marks webhooks late", () => {
    const webhook = {
      ...task,
      runSummary: confirmed,
      schedule: { type: "webhook" as const, signature: null },
      lastRunStatus: "succeeded" as const,
    };
    expect(allScheduledTasksUp([], now)).toBe(false);
    expect(allScheduledTasksUp([webhook], now)).toBe(true);
    expect(allScheduledTasksUp([webhook, task], now)).toBe(false);
  });

  it("uses the server's next fixed time, including weekday gaps, with a minute of grace", () => {
    const daily = {
      ...task,
      runSummary: confirmed,
      schedule: { type: "fixed_time" as const, timeOfDay: "10:00", weekdays: [2, 4] },
      nextRunAt: at,
      lastRunStatus: "succeeded" as const,
      lastRunAt: old,
    };
    expect(scheduledTaskHealth(daily, now + 60_000).state).toBe("up");
    expect(scheduledTaskHealth(daily, now + 60_001).state).toBe("late");
    expect(allScheduledTasksUp([daily], now + 60_001)).toBe(false);
    expect(
      scheduledTaskHealth({ ...daily, nextRunAt: "2026-12-03T10:00:00Z" }, now + 86_400_000).state,
    ).toBe("up");
  });

  it.each([
    { runCheckStartedAt: at, lastRunStatus: "succeeded" as const },
    { runCheckStartedAt: null, lastRunStatus: "running" as const },
  ])("does not mark an in-progress occurrence late: %o", (progress) => {
    const active = { ...task, ...progress, nextRunAt: at };
    const fixed = { ...active, schedule: { type: "fixed_time" as const, timeOfDay: "10:00" } };
    expect(scheduledTaskHealth(fixed, now + 240_000).state).toBe("up");
    expect(allScheduledTasksUp([active, fixed], now + 240_000)).toBe(true);
  });

  it("evaluates linked tasks at the last successful snapshot even if refreshes stop", () => {
    const daily = {
      ...task,
      runSummary: confirmed,
      lastRunStatus: "succeeded" as const,
      schedule: { type: "fixed_time" as const, timeOfDay: "10:00" },
      nextRunAt: at,
      snapshotAt: at,
    };
    const interval = {
      ...task,
      runSummary: { ...confirmed, latestAt: at, lastSucceededAt: at, lastWorkedAt: at },
      lastRunStatus: "succeeded" as const,
      lastRunAt: at,
      snapshotAt: at,
    };
    expect(allScheduledTasksUp([daily, interval], now + 240_000)).toBe(true);
    const later = { ...daily, snapshotAt: "2026-12-01T10:02:00.000Z" };
    expect(scheduledTaskHealth(later, now + 240_000).state).toBe("late");
  });

  it("allows two intervals and one minute of grace, including before the first run", () => {
    const fresh = { ...task, createdAt: at, lastRunAt: null, lastRunStatus: "never" as const };
    expect(scheduledTaskHealth(fresh, now + 180_000).state).toBe("up");
    expect(scheduledTaskHealth(fresh, now + 180_001).state).toBe("late");
  });

  it("prioritizes pause over a failing check and the check over lateness", () => {
    const broken = {
      ...task,
      lastRunStatus: "succeeded" as const,
      failingCheck: { at, check: { outcome: "failed", failure: null, exitCode: 1, detail: null } },
    };
    expect(scheduledTaskHealth(broken, now).state).toBe("down");
    expect(scheduledTaskHealth({ ...broken, enabled: false }, now).state).toBe("paused");
  });
});
