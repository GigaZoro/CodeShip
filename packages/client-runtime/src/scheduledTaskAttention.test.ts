import type { ScheduledTask } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isFailingScheduledTask,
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
