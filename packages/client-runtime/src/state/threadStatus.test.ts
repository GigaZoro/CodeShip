import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isThreadWorking } from "./threadInbox.ts";
import { threadRuntimeIsActive } from "./models.ts";
import {
  failedHoldingWorkLabel,
  hasUnseenCompletion,
  heldWorkItemState,
  heldWorkItemStateLabel,
  offlineWorkHeadline,
  isFailedThreadHoldingWork,
  isThreadWaitingOnWork,
  matchesThreadListStatus,
  resolveThreadStatus,
  threadWaitingLabel,
  threadWaitingOnCount,
  THREAD_STATUS_DISPLAY,
  THREAD_STATUS_TONE_SALIENCE,
  type ThreadStatusDisplayKey,
  type ThreadStatusSalience,
} from "./threadStatus.ts";

describe("THREAD_STATUS_TONE_SALIENCE", () => {
  it("colours only what needs the user: amber for its asks, red for failures, grey for the rest", () => {
    const expected: Record<ThreadStatusDisplayKey, ThreadStatusSalience> = {
      approval: "attention",
      input: "attention",
      request: "attention",
      limited: "attention",
      stalled: "attention",
      woke: "attention",
      failed: "alarm",
      settingUp: "calm",
      starting: "calm",
      working: "calm",
      goal: "calm",
      waiting: "calm",
      paused: "calm",
      plan: "calm",
      done: "calm",
    };
    const actual = Object.fromEntries(
      Object.entries(THREAD_STATUS_DISPLAY).map(([key, display]) => [
        key,
        THREAD_STATUS_TONE_SALIENCE[display.tone],
      ]),
    );
    expect(actual).toEqual(expected);
  });
});

describe("resolveThreadStatus", () => {
  const runtime = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
  };

  const idle = {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    runtime: null,
    latestRun: null,
  };

  it("prioritizes awaiting input over a running runtime, below approval", () => {
    expect(
      resolveThreadStatus({
        ...idle,
        hasPendingUserInput: true,
        runtime,
        blockedOnThreadWait: true,
      }),
    ).toBe("input");
    expect(
      resolveThreadStatus({
        ...idle,
        hasPendingApprovals: true,
        hasPendingUserInput: true,
        blockedOnThreadWait: true,
        runtime,
      }),
    ).toBe("approval");
  });

  it("shows a waiting guest message as a Request, below the agent's own requests", () => {
    expect(resolveThreadStatus({ ...idle, pendingGuestMessageCount: 1, runtime })).toBe("request");
    expect(
      resolveThreadStatus({
        ...idle,
        hasPendingUserInput: true,
        pendingGuestMessageCount: 1,
      }),
    ).toBe("input");
  });

  it("keeps usage-limit stops Limited and visible until the thread recovers", () => {
    const limited = {
      ...runtime,
      status: "failed" as const,
      lastError: "Plan limit reached",
      lastErrorClass: "usage_limit" as const,
    };
    expect(resolveThreadStatus({ ...idle, runtime: limited })).toBe("limited");
    expect(resolveThreadStatus({ ...idle, runtime: { ...limited, status: "running" } })).toBe(
      "working",
    );
    expect(resolveThreadStatus({ ...idle, runtime: { ...limited, status: "completed" } })).toBe(
      "ready",
    );
  });

  it("reports failed only while the latest run failed", () => {
    const agentStarted = {
      ...idle,
      createdBy: "agent",
      latestRun: { status: "failed" as const, completedAt: "2026-03-09T10:00:00.000Z" },
      lastVisitedAt: "2026-03-09T09:00:00.000Z",
    };
    expect(resolveThreadStatus(agentStarted)).toBe("failed");
    expect(matchesThreadListStatus(agentStarted, "failed")).toBe(true);
    expect(matchesThreadListStatus(agentStarted, "unread")).toBe(false);
    expect(
      resolveThreadStatus({
        ...idle,
        runtime: { ...runtime, status: "failed" as const, lastError: "boom" },
      }),
    ).toBe("failed");
    expect(
      resolveThreadStatus({
        ...idle,
        runtime: { ...runtime, status: "completed" as const, lastError: "persisted" },
      }),
    ).toBe("ready");
    expect(
      resolveThreadStatus({
        ...idle,
        runtime: { ...runtime, status: "idle" as const, lastError: "persisted" },
      }),
    ).toBe("waiting");
    expect(
      resolveThreadStatus({
        ...idle,
        runtime: { ...runtime, status: "queued" as const, activeRunId: null, lastError: null },
      }),
    ).toBe("waiting");
    const queuedRuntime = {
      ...runtime,
      status: "queued" as const,
      activeRunId: null,
      lastError: null,
    };
    expect(threadRuntimeIsActive(queuedRuntime)).toBe(false);
    expect(
      isThreadWorking({
        ...idle,
        interactionMode: "default",
        hasActionableProposedPlan: false,
        runtime: queuedRuntime,
      }),
    ).toBe(true);
    expect(
      isThreadWaitingOnWork({
        runtime: { status: "idle" },
        undeliveredResults: { count: 2 },
      }),
    ).toBe(true);
    expect(threadWaitingOnCount({ undeliveredResults: { count: 2 } })).toBe(2);
  });
});

describe("hasUnseenCompletion", () => {
  it.each(["completed", "failed", "interrupted", "cancelled"] as const)(
    "shows a result that arrived after a %s run until the thread is visited",
    (status) => {
      const thread = {
        latestRun: { status, completedAt: "2026-03-09T10:00:00.000Z" },
        lastVisitedAt: "2026-03-09T10:30:00.000Z",
      };
      const withResult = { ...thread, unreadResultAt: "2026-03-09T11:00:00.000Z" };
      expect(hasUnseenCompletion(thread)).toBe(false);
      expect(hasUnseenCompletion(withResult)).toBe(true);
      expect(hasUnseenCompletion({ ...withResult, lastVisitedAt: null })).toBe(true);
      expect(hasUnseenCompletion({ ...withResult, lastVisitedAt: withResult.unreadResultAt })).toBe(
        false,
      );
    },
  );
});

describe("isThreadWaitingOnWork", () => {
  const running = { status: "running" as const };

  it("waits on another thread only while the run is going", () => {
    expect(isThreadWaitingOnWork({ runtime: running, blockedOnThreadWait: true })).toBe(true);
    expect(isThreadWaitingOnWork({ runtime: running, blockedOnThreadWait: false })).toBe(false);
    expect(
      isThreadWaitingOnWork({ runtime: { status: "completed" }, blockedOnThreadWait: true }),
    ).toBe(false);
  });

  it("waits on background work that holds a run that has not failed, not on work left running", () => {
    expect(
      isThreadWaitingOnWork({
        runtime: { status: "idle" },
        pendingBackgroundTasks: [{ kind: "command", awaited: true }],
      }),
    ).toBe(true);
    expect(
      isThreadWaitingOnWork({
        runtime: { status: "idle" },
        pendingBackgroundTasks: [{ kind: "command" }],
      }),
    ).toBe(false);
    expect(
      isThreadWaitingOnWork({
        runtime: { status: "failed" },
        pendingBackgroundTasks: [{ kind: "monitor", awaited: true }],
      }),
    ).toBe(false);
    expect(isThreadWaitingOnWork({ runtime: null })).toBe(false);
  });

  it("does not report waitingOnWork for undelivered results while a parent run is actively executing", () => {
    for (const status of ["preparing", "starting", "running", "waiting"] as const) {
      expect(
        isThreadWaitingOnWork({
          runtime: { status },
          undeliveredResults: { count: 1 },
        }),
      ).toBe(false);
    }
    for (const status of ["idle", "queued", "completed"] as const) {
      expect(
        isThreadWaitingOnWork({
          runtime: { status },
          undeliveredResults: { count: 1 },
        }),
      ).toBe(true);
    }
  });
});

describe("work a parent waits on", () => {
  const runtime = {
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
  };
  const quiet = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    interactionMode: "default" as const,
    latestRun: null,
    lastVisitedAt: "2026-03-09T10:05:00.000Z",
  };
  const child = { kind: "subagent" as const };
  const devServer = { kind: "command" as const };
  const rows = {
    working: {
      ...quiet,
      runtime: { ...runtime, status: "running" as const },
      pendingBackgroundTasks: [],
    },
    waitingOnTwo: {
      ...quiet,
      runtime: { ...runtime, status: "idle" as const },
      pendingBackgroundTasks: [child, { kind: "background_task" as const }, devServer],
    },
    failedHoldingOne: {
      ...quiet,
      runtime: { ...runtime, status: "failed" as const },
      pendingBackgroundTasks: [child, devServer],
    },
    limitedHoldingOne: {
      ...quiet,
      runtime: { ...runtime, status: "failed" as const, lastErrorClass: "usage_limit" as const },
      pendingBackgroundTasks: [child, devServer],
    },
    leftADevServer: {
      ...quiet,
      runtime: { ...runtime, status: "completed" as const },
      pendingBackgroundTasks: [devServer],
    },
  };

  it("counts held work and files a waiting parent under Working wherever lists sort it", () => {
    const actual = Object.fromEntries(
      Object.entries(rows).map(([name, thread]) => [
        name,
        {
          status: resolveThreadStatus(thread),
          workingFilter: matchesThreadListStatus(thread, "working"),
          workingShelf: isThreadWorking(thread),
          waitingOn: threadWaitingOnCount(thread),
          failedHoldingWork: isFailedThreadHoldingWork(thread),
        },
      ]),
    );

    expect(actual).toEqual({
      working: {
        status: "working",
        workingFilter: true,
        workingShelf: true,
        waitingOn: 0,
        failedHoldingWork: false,
      },
      waitingOnTwo: {
        status: "waiting",
        workingFilter: true,
        workingShelf: true,
        waitingOn: 2,
        failedHoldingWork: false,
      },
      failedHoldingOne: {
        status: "failed",
        workingFilter: false,
        workingShelf: false,
        waitingOn: 1,
        failedHoldingWork: true,
      },
      limitedHoldingOne: {
        status: "limited",
        workingFilter: false,
        workingShelf: false,
        waitingOn: 1,
        failedHoldingWork: false,
      },
      leftADevServer: {
        status: "ready",
        workingFilter: false,
        workingShelf: false,
        waitingOn: 0,
        failedHoldingWork: false,
      },
    });
  });

  it("names the count only when there is held work", () => {
    expect([threadWaitingLabel(0), threadWaitingLabel(3)]).toEqual(["Waiting", "Waiting on 3"]);
    expect([failedHoldingWorkLabel(1), failedHoldingWorkLabel(2)]).toEqual([
      "Failed · 1 still running",
      "Failed · 2 still running",
    ]);
  });
});

describe("what a held child needs", () => {
  const updatedAt = "2026-03-09T10:00:00.000Z";
  const runtime = {
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt,
  };
  const child = {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    runtime: { ...runtime, status: "running" as const },
    latestRun: null,
    updatedAt,
    stalledAfterMs: 5 * 60_000,
  };

  it("names the most blocking need, with an unreachable machine first", () => {
    const cases = {
      reachableAndHealthy: heldWorkItemState({
        remoteOffline: false,
        child,
        stalled: false,
      }),
      noShellKnown: heldWorkItemState({ remoteOffline: false, child: null, stalled: false }),
      offlineMachine: heldWorkItemState({ remoteOffline: true, child: null, stalled: false }),
      offlineBeatsApproval: heldWorkItemState({
        remoteOffline: true,
        child: { ...child, hasPendingApprovals: true },
        stalled: false,
      }),
      approval: heldWorkItemState({
        remoteOffline: false,
        child: { ...child, hasPendingApprovals: true, hasPendingUserInput: true },
        stalled: false,
      }),
      subagentApprovalRequest: heldWorkItemState({
        remoteOffline: false,
        child: { ...child, pendingSubagentRequest: "approval" },
        stalled: false,
      }),
      input: heldWorkItemState({
        remoteOffline: false,
        child: { ...child, hasPendingUserInput: true },
        stalled: false,
      }),
      failed: heldWorkItemState({
        remoteOffline: false,
        child: { ...child, runtime: { ...runtime, status: "failed" as const } },
        stalled: false,
      }),
      stalled: heldWorkItemState({ remoteOffline: false, child, stalled: true }),
      usageLimited: heldWorkItemState({
        remoteOffline: false,
        child: {
          ...child,
          runtime: {
            ...runtime,
            status: "failed" as const,
            lastErrorClass: "usage_limit" as const,
          },
        },
        stalled: false,
      }),
      idleNotStalled: heldWorkItemState({
        remoteOffline: false,
        child: { ...child, runtime: { ...runtime, status: "idle" as const } },
        stalled: false,
      }),
    };
    expect(cases).toEqual({
      reachableAndHealthy: null,
      noShellKnown: null,
      offlineMachine: "offline",
      offlineBeatsApproval: "offline",
      approval: "needs_approval",
      subagentApprovalRequest: "needs_approval",
      input: "needs_input",
      failed: "failed",
      stalled: "stalled",
      usageLimited: null,
      idleNotStalled: null,
    });
  });

  it("says each state in words, naming the offline machine when known", () => {
    expect(heldWorkItemStateLabel("offline", "Mac mini")).toBe("Mac mini offline");
    expect(heldWorkItemStateLabel("offline")).toBe("Machine offline");
    expect(
      (["needs_approval", "needs_input", "failed", "stalled"] as const).map((state) =>
        heldWorkItemStateLabel(state),
      ),
    ).toEqual(["Needs approval", "Needs input", "Failed", "Stalled"]);
  });

  it("headlines one offline machine only when every item runs there", () => {
    const mac = { remote: { environmentId: "env-mac", label: "Mac mini" } };
    const vps = { remote: { environmentId: "env-vps", label: "VPS" } };
    const local = { remote: undefined };
    const macOffline = (id: string) => id === "env-mac";
    expect(offlineWorkHeadline([mac, mac], macOffline)).toBe("Waiting on Mac mini · offline");
    expect(offlineWorkHeadline([mac, vps], macOffline)).toBeNull();
    expect(offlineWorkHeadline([mac, local], macOffline)).toBeNull();
    expect(offlineWorkHeadline([vps], macOffline)).toBeNull();
    expect(offlineWorkHeadline([], macOffline)).toBeNull();
    expect(
      offlineWorkHeadline([{ remote: { environmentId: "env-mac", label: "" } }], macOffline),
    ).toBe("Waiting on a machine · offline");
  });
});
