import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  awaitsRepoCapLaunch,
  hasConfirmedProviderStart,
  intendedQueuedRun,
  pendingMemoryWait,
  pendingWorkspacePreparation,
  queuedRunsInDeliveryOrder,
  withoutMemoryWait,
  withPendingMemoryWait,
  withPendingWorkspacePreparation,
} from "./QueuedRunOrder.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-01-01T${time}Z`);
const delegatedCompletion = {
  generation: 1,
  parentRunId: "run:parent",
  taskIds: ["task:child"],
};

it("counts a delivered run even when a later restart cut has no confirmed delivery", () => {
  const pending = { startedAt: null };
  const cut = { startedAt: at("10:01:00"), restartDeliveryUnconfirmed: true as const };
  expect(hasConfirmedProviderStart([pending, cut])).toBe(false);
  expect(hasConfirmedProviderStart([{ startedAt: at("10:00:00") }, pending, cut])).toBe(true);
});

describe("queued run delivery order", () => {
  it("delivers completions and queued messages in request order, keeping manual queue order", () => {
    const projection = {
      messages: [
        { id: "message:old" },
        { id: "message:moved" },
        { id: "message:earlier-completion", delegatedCompletion },
        { id: "message:later-completion", delegatedCompletion },
      ],
      runs: [
        {
          id: "run:old",
          ordinal: 3,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:old",
        },
        {
          id: "run:moved",
          ordinal: 4,
          queuePosition: 1,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:moved",
        },
        {
          id: "run:earlier-completion",
          ordinal: 2,
          queuePosition: 3,
          requestedAt: at("09:59:00"),
          status: "queued",
          userMessageId: "message:earlier-completion",
        },
        {
          id: "run:later-completion",
          ordinal: 5,
          queuePosition: 4,
          requestedAt: at("10:03:00"),
          status: "queued",
          userMessageId: "message:later-completion",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:earlier-completion",
      "run:moved",
      "run:old",
      "run:later-completion",
    ]);
  });

  it("picks an explicit run id first, else a deferred person start, else the delivery head", () => {
    const head = { id: "run:head", status: "queued" };
    const picked = { id: "run:picked", status: "queued", repoCapStartedByPerson: true };
    const ordered = [head, picked] as never;

    expect(intendedQueuedRun([head] as never)?.id).toBe("run:head");
    expect(intendedQueuedRun(ordered)?.id).toBe("run:picked");
    expect(intendedQueuedRun(ordered, "run:head" as never)?.id).toBe("run:head");
    expect(intendedQueuedRun(ordered, "run:missing" as never)).toBeUndefined();
  });
});

describe("pending workspace preparation", () => {
  const worktree = { type: "worktree", baseRef: "main" };
  const first = {
    id: "run:first",
    status: "queued",
    startedAt: null,
    workspacePreparation: worktree,
  };
  const next = { id: "run:next", status: "queued", startedAt: null };

  it.each([
    { first: "still waits", status: "queued" },
    { first: "was cancelled", status: "cancelled" },
  ])(
    "passes to a later message of a thread that never started when the first $first",
    ({ status }) => {
      const runs = [{ ...first, status }, next] as never;

      expect(
        withPendingWorkspacePreparation(runs, null, next as never).workspacePreparation,
      ).toEqual(worktree);
    },
  );

  it.each(["interrupted", "failed"])(
    "is not asked for again after a start that ended %s before its provider started",
    (status) => {
      const runs = [{ ...first, status }, next] as never;

      expect(pendingWorkspacePreparation(runs, null)).toBeUndefined();
    },
  );

  it("is not asked for again after a restart cut the launch once its worktree was made", () => {
    const runs = [{ ...first, status: "cancelled" }, next] as never;

    expect(
      withPendingWorkspacePreparation(runs, "/repo/.t3/worktrees/first", next as never)
        .workspacePreparation,
    ).toBeUndefined();
  });

  it("is gone once the thread has started, which made the workspace", () => {
    const runs = [
      { ...next, status: "completed", startedAt: at("10:00:00") },
      { ...first, status: "queued" },
    ] as never;

    expect(pendingWorkspacePreparation(runs, null)).toBeUndefined();
    expect(
      withPendingWorkspacePreparation(runs, null, first as never).workspacePreparation,
    ).toBeUndefined();
  });
});

describe("pending launch", () => {
  const waiting = { waitingSince: at("10:00:00") };
  const launch = {
    id: "run:launch",
    status: "queued",
    startedAt: null,
    repoCapLaunch: "slot_and_memory",
    requestedAt: waiting.waitingSince,
  };
  const next = { id: "run:next", status: "queued", startedAt: null };

  it.each([
    { launch: "is stopped and waits held", status: "queued" },
    { launch: "was cancelled", status: "cancelled" },
    { launch: "was stopped before its provider started", status: "interrupted" },
    { launch: "failed before its provider started", status: "failed" },
  ])(
    "keeps the slot and memory wait for the next message while the launch $launch",
    ({ status }) => {
      const runs = [{ ...launch, status }, next] as never;

      expect({
        awaitsSlot: awaitsRepoCapLaunch(runs),
        memory: withPendingMemoryWait(runs, next as never).memoryAdmission,
      }).toEqual({ awaitsSlot: true, memory: waiting });
    },
  );

  it("ends with the thread's first start", () => {
    const runs = [
      { ...next, status: "completed", startedAt: at("10:01:00") },
      { ...launch, status: "cancelled" },
    ] as never;

    expect({ awaitsSlot: awaitsRepoCapLaunch(runs), memory: pendingMemoryWait(runs) }).toEqual({
      awaitsSlot: false,
      memory: undefined,
    });
  });

  it("keeps repair eligibility on a pending memory wait", () => {
    const runs = [
      { ...launch, memoryAdmission: { ...waiting, repair: true as const } },
      next,
    ] as never;

    expect(pendingMemoryWait(runs)).toEqual({ ...waiting, repair: true });
  });

  it("does not repeat an admission for a start already cleared by the memory queue", () => {
    const runs = [
      { ...launch, memoryAdmission: { ...waiting, admittedAt: at("10:00:30") } },
      next,
    ] as never;

    expect(pendingMemoryWait(runs)).toBeUndefined();
  });

  it.each([
    { end: "Stop interrupted", status: "interrupted" },
    { end: "a failure ended", status: "failed" },
    { end: "a restart cut", status: "cancelled" },
  ])(
    "keeps a memory wait whose admission a start spent when $end it before its provider started",
    ({ status }) => {
      const runs = [
        { ...launch, status, memoryAdmission: { ...waiting, admittedAt: at("10:00:30") } },
        next,
      ] as never;

      expect(pendingMemoryWait(runs)).toEqual(waiting);
    },
  );
});

describe("a person's start", () => {
  const waiting = { waitingSince: at("10:00:00") };
  const run = { id: "run:launch", status: "queued", startedAt: null };

  it("drops a pending memory wait", () => {
    expect(withoutMemoryWait({ ...run, memoryAdmission: waiting } as never)).toEqual(run);
  });

  it("keeps an admission memory already gave", () => {
    const admitted = { ...run, memoryAdmission: { ...waiting, admittedAt: at("10:00:30") } };

    expect(withoutMemoryWait(admitted as never)).toEqual(admitted);
  });
});
